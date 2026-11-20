import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InviteStatus, Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { cleanOverrides, Entitlements, LIMITS, PLAN_LIMIT_PREFIX, resolveEntitlements } from './entitlements';
import { BILLED_ROLES } from './usage.service';

@Injectable()
export class EntitlementsService {
    constructor(private readonly prisma: PrismaService) { }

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

    /** For the client: the rules, and how much of each limit is used. */
    async summary(organizationId: string) {
        const [entitlements, teamMembers] = await Promise.all([this.forOrg(organizationId), this.seatsTaken(organizationId)]);
        return { ...entitlements, used: { teamMembers } };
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
