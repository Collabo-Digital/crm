import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AutomationStatus, BillingPlan, InviteStatus, Prisma, UserRole } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import {
    cleanOverrides,
    Entitlements,
    LIMITS,
    PLAN_LIMIT_PREFIX,
    resolveEntitlements,
    SUBSCRIBE_BY_DAYS,
    UNPAID_SUBSCRIPTION_STATUSES,
} from './entitlements';
import { BILLED_ROLES } from './usage.service';

const DAY_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class EntitlementsService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly redis: RedisService,
        private readonly config: ConfigService,
    ) { }

    /** The one place that decides what a workspace may do. */
    async forOrg(organizationId: string): Promise<Entitlements> {
        const organization = await this.prisma.organization.findUnique({
            where: { id: organizationId },
            select: { billingPlan: true, externalSubscriptionId: true, entitlementOverrides: true },
        });
        if (!organization) throw new NotFoundException('Workspace not found.');
        return resolveEntitlements(
            organization.billingPlan,
            !!organization.externalSubscriptionId,
            cleanOverrides(organization.entitlementOverrides),
        );
    }

    /** For the client: the rules, how much of each limit is used, and whether the workspace is read-only. */
    async summary(organizationId: string) {
        const [entitlements, teamMembers, activeAutomations, paymentState] = await Promise.all([
            this.forOrg(organizationId),
            this.seatsTaken(organizationId),
            this.activeAutomations(organizationId),
            this.paymentState(organizationId),
        ]);
        return { ...entitlements, used: { teamMembers, activeAutomations }, ...paymentState };
    }

    /**
     * True when nothing in the workspace may be changed or sent until its owner
     * subscribes: its subscription no longer pays for it, or it never subscribed
     * and its subscribe-by date has passed. Never while the paywall is off.
     */
    async isReadOnly(organizationId: string): Promise<boolean> {
        return (await this.paymentState(organizationId)).isReadOnly;
    }

    /**
     * Collabo team only, once, on the day the paywall goes live: every workspace
     * that has never subscribed gets `SUBSCRIBE_BY_DAYS` to choose a plan.
     * Refused once any workspace has a date, so a second press cannot put a
     * deadline back on a workspace whose date was cleared to keep it free.
     */
    async startSubscribeByCountdown(): Promise<{ subscribeBy: Date; workspacesGivenADate: number }> {
        const workspaceWithADate = await this.prisma.organization.findFirst({
            where: { subscribeBy: { not: null }, deletedAt: null },
            select: { id: true },
        });
        if (workspaceWithADate) {
            throw new ConflictException('The countdown has already been started. Change the date of one workspace at a time instead.');
        }
        const subscribeBy = new Date(Date.now() + SUBSCRIBE_BY_DAYS * DAY_MS);
        const { count: workspacesGivenADate } = await this.prisma.organization.updateMany({
            where: { externalSubscriptionId: null, subscribeBy: null, deletedAt: null },
            data: { subscribeBy, subscribeByReminderDays: null },
        });
        return { subscribeBy, workspacesGivenADate };
    }

    /** Collabo team only: move one workspace's subscribe-by date, or clear it (null) so the workspace has no deadline. */
    async setSubscribeBy(organizationId: string, subscribeBy: Date | null): Promise<{ subscribeBy: Date | null }> {
        const { count: workspacesUpdated } = await this.prisma.organization.updateMany({
            where: { id: organizationId },
            // The reminders start again for the new date.
            data: { subscribeBy, subscribeByReminderDays: null },
        });
        if (workspacesUpdated === 0) throw new NotFoundException('Workspace not found.');
        return { subscribeBy };
    }

    /**
     * Whether the workspace is read-only, and the date a workspace that has
     * never subscribed must choose a plan by (null: no deadline, or subscribed).
     */
    private async paymentState(organizationId: string): Promise<{ isReadOnly: boolean; subscribeBy: Date | null }> {
        if (this.config.get<boolean>('billing.required') !== true) return { isReadOnly: false, subscribeBy: null };
        const organization = await this.prisma.organization.findUnique({
            where: { id: organizationId },
            select: { externalSubscriptionId: true, subscriptionStatus: true, subscribeBy: true },
        });
        if (!organization) return { isReadOnly: false, subscribeBy: null };

        if (!organization.externalSubscriptionId) {
            // Never subscribed: open until its subscribe-by date, if it has one.
            const subscribeBy = organization.subscribeBy;
            return { isReadOnly: !!subscribeBy && subscribeBy <= new Date(), subscribeBy };
        }
        const isSubscriptionUnpaid =
            !!organization.subscriptionStatus && UNPAID_SUBSCRIPTION_STATUSES.includes(organization.subscriptionStatus);
        return { isReadOnly: isSubscriptionUnpaid, subscribeBy: null };
    }

    /**
     * Refuses when the workspace has no free seat. Call it before anything that
     * takes one: a new invitation, a lapsed one made live again, a role change
     * from a free role. `exceptInviteId` leaves out the invitation being re-sent.
     */
    async assertSeatAvailable(organizationId: string, exceptInviteId?: string): Promise<void> {
        const { limits } = await this.forOrg(organizationId);
        const maxTeamMembers = limits.teamMembers;
        if (maxTeamMembers === null) return;
        const seatsTaken = await this.seatsTaken(organizationId, exceptInviteId);
        if (seatsTaken >= maxTeamMembers) {
            throw new ForbiddenException(
                `${PLAN_LIMIT_PREFIX} your plan allows ${maxTeamMembers} ${LIMITS.teamMembers.name}, counting open invitations. Upgrade your plan, or remove a member or invitation first.`,
            );
        }
    }

    /** For a plan the workspace is not on yet: its team size there, and the seats in use now. */
    async seatsOnPlan(organizationId: string, plan: BillingPlan): Promise<{ max: number | null; used: number }> {
        const [maxTeamMembers, seatsInUse] = await Promise.all([this.maxTeamMembersOn(organizationId, plan), this.seatsTaken(organizationId)]);
        return { max: maxTeamMembers, used: seatsInUse };
    }

    /**
     * Brings the team down to what `plan` allows. Members over the limit become
     * viewers, who hold no seat, and open invitations that no longer fit are
     * cancelled. Nobody is removed and nobody is billed. Safe to run again.
     * `keepMemberIds` is the owner's choice of who keeps a seat; the rest are
     * ordered by role, then by who joined first.
     */
    async fitTeamToPlan(organizationId: string, plan: BillingPlan, keepMemberIds: string[] = []): Promise<void> {
        const maxTeamMembers = await this.maxTeamMembersOn(organizationId, plan);
        if (maxTeamMembers === null) return;

        const [seatedMembers, openInvitations] = await Promise.all([
            this.prisma.organizationMember.findMany({
                where: { organizationId, isActive: true, role: { in: BILLED_ROLES } },
                select: { id: true, userId: true, role: true, joinedAt: true },
            }),
            this.prisma.teamInvite.findMany({
                where: { organizationId, status: InviteStatus.PENDING, expiresAt: { gt: new Date() }, role: { in: BILLED_ROLES } },
                select: { id: true },
                orderBy: { createdAt: 'asc' },
            }),
        ]);

        const chosenToKeep = new Set(keepMemberIds);
        const isKept = (member: { id: string; role: UserRole }) => member.role === UserRole.OWNER || chosenToKeep.has(member.id);
        const inSeatOrder = [...seatedMembers].sort(
            (member, otherMember) =>
                Number(isKept(otherMember)) - Number(isKept(member)) ||
                BILLED_ROLES.indexOf(member.role) - BILLED_ROLES.indexOf(otherMember.role) ||
                member.joinedAt.getTime() - otherMember.joinedAt.getTime(),
        );
        // The owner is never moved, whatever the limit says.
        const membersLosingSeat = inSeatOrder.slice(maxTeamMembers).filter((member) => member.role !== UserRole.OWNER);
        const seatsLeftForInvitations = Math.max(0, maxTeamMembers - seatedMembers.length);
        const invitationsToCancel = openInvitations.slice(seatsLeftForInvitations);
        if (membersLosingSeat.length === 0 && invitationsToCancel.length === 0) return;

        await this.prisma.$transaction([
            this.prisma.organizationMember.updateMany({
                where: { id: { in: membersLosingSeat.map((member) => member.id) } },
                data: { role: UserRole.VIEWER },
            }),
            this.prisma.teamInvite.updateMany({
                where: { id: { in: invitationsToCancel.map((invitation) => invitation.id) } },
                data: { status: InviteStatus.REVOKED, revokedAt: new Date() },
            }),
        ]);
        // Their next request reads the new role.
        await Promise.all(membersLosingSeat.map((member) => this.redis.deleteSession(member.userId)));
    }

    /**
     * Refuses when the workspace already runs as many automations as its plan
     * allows. Call it before one goes live: a publish, or a resume.
     */
    async assertCanActivateAutomation(organizationId: string): Promise<void> {
        const { limits } = await this.forOrg(organizationId);
        const maxActiveAutomations = limits.activeAutomations;
        if (maxActiveAutomations === null) return;
        const activeAutomations = await this.activeAutomations(organizationId);
        if (activeAutomations >= maxActiveAutomations) {
            throw new ForbiddenException(
                `${PLAN_LIMIT_PREFIX} your plan allows ${maxActiveAutomations} ${LIMITS.activeAutomations.name}. Upgrade your plan, or pause one first.`,
            );
        }
    }

    /** Collabo team only. Null, or nothing the catalogue knows, clears the workspace's exceptions. */
    async setOverrides(organizationId: string, overrides: unknown): Promise<Entitlements> {
        const cleanedOverrides = cleanOverrides(overrides);
        const { count: workspacesUpdated } = await this.prisma.organization.updateMany({
            where: { id: organizationId },
            data: { entitlementOverrides: cleanedOverrides ? (cleanedOverrides as Prisma.InputJsonValue) : Prisma.DbNull },
        });
        if (workspacesUpdated === 0) throw new NotFoundException('Workspace not found.');
        return this.forOrg(organizationId);
    }

    /** The plan's team size for this workspace, with its own exception on top. */
    private async maxTeamMembersOn(organizationId: string, plan: BillingPlan): Promise<number | null> {
        const organization = await this.prisma.organization.findUnique({
            where: { id: organizationId },
            select: { entitlementOverrides: true },
        });
        if (!organization) throw new NotFoundException('Workspace not found.');
        return resolveEntitlements(plan, true, cleanOverrides(organization.entitlementOverrides)).limits.teamMembers;
    }

    /** Live automations the customer built. Built-in ones (they carry a pack key) are not counted. */
    private activeAutomations(organizationId: string): Promise<number> {
        return this.prisma.automation.count({
            where: { organizationId, status: AutomationStatus.ACTIVE, packKey: null },
        });
    }

    /** Members who work in Collabo, plus invitations to such roles that can still be accepted. */
    private async seatsTaken(organizationId: string, exceptInviteId?: string): Promise<number> {
        const [activeMembers, openInvitations] = await Promise.all([
            this.prisma.organizationMember.count({ where: { organizationId, isActive: true, role: { in: BILLED_ROLES } } }),
            this.prisma.teamInvite.count({
                where: {
                    organizationId,
                    status: InviteStatus.PENDING,
                    expiresAt: { gt: new Date() },
                    role: { in: BILLED_ROLES },
                    ...(exceptInviteId ? { id: { not: exceptInviteId } } : {}),
                },
            }),
        ]);
        return activeMembers + openInvitations;
    }
}
