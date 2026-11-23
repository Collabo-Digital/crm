import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { BillingPlan, InviteStatus, Prisma } from '@prisma/client';

import { NO_ORG_REQUIRED_KEY } from '../auth/decorators/no-org-required.decorator';
import { IS_PUBLIC_KEY } from '../auth/decorators/public.decorator';
import { cleanOverrides, LIMITS, resolveEntitlements } from './entitlements';
import { EntitlementsService } from './entitlements.service';
import { PlanFeatureGuard } from './plan-feature.guard';
import { ReadOnlyWorkspaceGuard } from './read-only-workspace.guard';

describe('resolveEntitlements', () => {
    it('gives a subscribed workspace its plan limits', () => {
        expect(resolveEntitlements(BillingPlan.BASIC, true, null).limits.teamMembers).toBe(LIMITS.teamMembers.max.BASIC);
        expect(resolveEntitlements(BillingPlan.GROWTH, true, null).limits.teamMembers).toBe(LIMITS.teamMembers.max.GROWTH);
        expect(resolveEntitlements(BillingPlan.ADVANCE, true, null).limits.teamMembers).toBeNull();
    });

    it('leaves a workspace that never subscribed without limits', () => {
        expect(resolveEntitlements(BillingPlan.BASIC, false, null).limits.teamMembers).toBeNull();
    });

    it('puts the workspace exceptions on top of the plan, in either direction', () => {
        expect(resolveEntitlements(BillingPlan.BASIC, true, { limits: { teamMembers: 8 } }).limits.teamMembers).toBe(8);
        expect(resolveEntitlements(BillingPlan.ADVANCE, true, { limits: { teamMembers: 2 } }).limits.teamMembers).toBe(2);
        expect(resolveEntitlements(BillingPlan.BASIC, false, { limits: { teamMembers: 3 } }).limits.teamMembers).toBe(3);
    });
});

describe('cleanOverrides', () => {
    it('keeps what the catalogue knows and drops the rest', () => {
        expect(cleanOverrides({ limits: { teamMembers: 8, madeUpLimit: 3 }, features: { madeUpFeature: true }, other: 1 })).toEqual({
            limits: { teamMembers: 8 },
        });
        expect(cleanOverrides({ limits: { teamMembers: null } })).toEqual({ limits: { teamMembers: null } });
    });

    it.each([
        ['nothing', null],
        ['not an object', 'teamMembers=8'],
        ['a negative limit', { limits: { teamMembers: -1 } }],
        ['a fractional limit', { limits: { teamMembers: 2.5 } }],
        ['a limit given as text', { limits: { teamMembers: '8' } }],
        ['a list instead of a map', { limits: [8] }],
    ])('treats %s as no exceptions', (_caseName, input) => {
        expect(cleanOverrides(input)).toBeNull();
    });
});

describe('EntitlementsService', () => {
    function build(
        options: {
            organization?: Record<string, unknown> | null;
            activeMembers?: number;
            openInvitations?: number;
            seatedMembers?: Array<Record<string, unknown>>;
            openInvitationRows?: Array<{ id: string }>;
            isPaywallOn?: boolean;
            workspaceWithADate?: { id: string } | null;
        } = {},
    ) {
        const organization =
            options.organization === undefined
                ? { billingPlan: BillingPlan.BASIC, externalSubscriptionId: 'sub_1', entitlementOverrides: null }
                : options.organization;
        const prisma = {
            organization: {
                findUnique: jest.fn().mockResolvedValue(organization),
                findFirst: jest.fn().mockResolvedValue(options.workspaceWithADate ?? null),
                updateMany: jest.fn().mockResolvedValue({ count: organization ? 1 : 0 }),
            },
            organizationMember: {
                count: jest.fn().mockResolvedValue(options.activeMembers ?? 0),
                findMany: jest.fn().mockResolvedValue(options.seatedMembers ?? []),
                updateMany: jest.fn().mockReturnValue('members-to-viewers'),
            },
            teamInvite: {
                count: jest.fn().mockResolvedValue(options.openInvitations ?? 0),
                findMany: jest.fn().mockResolvedValue(options.openInvitationRows ?? []),
                updateMany: jest.fn().mockReturnValue('invitations-cancelled'),
            },
            automation: { count: jest.fn().mockResolvedValue(0) },
            $transaction: jest.fn().mockResolvedValue(undefined),
        };
        const redis = { deleteSession: jest.fn().mockResolvedValue(undefined) };
        const config = new ConfigService({ billing: { required: options.isPaywallOn ?? true } });
        return { service: new EntitlementsService(prisma as never, redis as never, config), prisma, redis };
    }

    /** Shop B: eight people who each hold a seat, in the order they joined. */
    const seatHolder = (id: string, role: string, dayJoined: number) => ({ id, userId: `user_${id}`, role, joinedAt: new Date(Date.UTC(2026, 0, dayJoined)) });
    const shopB = [
        seatHolder('asha', 'OWNER', 1),
        seatHolder('ravi', 'ADMIN', 2),
        seatHolder('lila', 'MANAGER', 3),
        seatHolder('meena', 'AGENT', 4),
        seatHolder('tom', 'AGENT', 5),
        seatHolder('priya', 'AGENT', 6),
        seatHolder('sam', 'AGENT', 7),
        seatHolder('dev', 'AGENT', 8),
    ];
    const memberIdsMadeViewers = (prisma: { organizationMember: { updateMany: jest.Mock } }) =>
        (prisma.organizationMember.updateMany.mock.calls[0] as [{ where: { id: { in: string[] } } }])[0].where.id.in;

    it('allows a seat while members and open invitations are under the limit', async () => {
        const { service } = build({ activeMembers: 3, openInvitations: 1 });
        await expect(service.assertSeatAvailable('org_1')).resolves.toBeUndefined();
    });

    it('refuses a seat when members and open invitations reach the limit', async () => {
        const { service } = build({ activeMembers: 3, openInvitations: 2 });
        await expect(service.assertSeatAvailable('org_1')).rejects.toThrow('Plan limit reached: your plan allows 5 team members');
    });

    it('counts only working roles, and only invitations that can still be accepted', async () => {
        const { service, prisma } = build();
        await service.assertSeatAvailable('org_1', 'invite_1');

        const workingRoles = { in: ['OWNER', 'ADMIN', 'MANAGER', 'AGENT'] };
        expect(prisma.organizationMember.count).toHaveBeenCalledWith({ where: { organizationId: 'org_1', isActive: true, role: workingRoles } });
        const [invitationCount] = prisma.teamInvite.count.mock.calls[0] as [{ where: Record<string, unknown> }];
        expect(invitationCount.where).toMatchObject({
            organizationId: 'org_1',
            status: InviteStatus.PENDING,
            role: workingRoles,
            id: { not: 'invite_1' },
            expiresAt: { gt: expect.any(Date) as Date },
        });
    });

    it('never refuses a workspace without a limit, and counts nothing for it', async () => {
        const unlimited = build({ organization: { billingPlan: BillingPlan.ADVANCE, externalSubscriptionId: 'sub_1', entitlementOverrides: null }, activeMembers: 500 });
        await expect(unlimited.service.assertSeatAvailable('org_1')).resolves.toBeUndefined();
        expect(unlimited.prisma.organizationMember.count).not.toHaveBeenCalled();

        const neverSubscribed = build({ organization: { billingPlan: BillingPlan.BASIC, externalSubscriptionId: null, entitlementOverrides: null }, activeMembers: 50 });
        await expect(neverSubscribed.service.assertSeatAvailable('org_1')).resolves.toBeUndefined();
    });

    it('uses the workspace exception in place of the plan limit', async () => {
        const { service } = build({
            organization: { billingPlan: BillingPlan.BASIC, externalSubscriptionId: 'sub_1', entitlementOverrides: { limits: { teamMembers: 8 } } },
            activeMembers: 6,
        });
        await expect(service.assertSeatAvailable('org_1')).resolves.toBeUndefined();
    });

    it('reports the rules together with what is in use', async () => {
        const { service, prisma } = build({ activeMembers: 3, openInvitations: 1 });
        prisma.automation.count.mockResolvedValue(2);
        await expect(service.summary('org_1')).resolves.toEqual({
            plan: 'BASIC',
            features: { broadcasts: false, segments: false, whatsappCalling: false, whatsappGroups: false },
            limits: { teamMembers: 5, activeAutomations: 3 },
            used: { teamMembers: 4, activeAutomations: 2 },
            isReadOnly: false,
            subscribeBy: null,
        });
    });

    it('stores cleaned exceptions, and clears them when given none', async () => {
        const { service, prisma } = build();
        await service.setOverrides('org_1', { limits: { teamMembers: 8, madeUpLimit: 1 } });
        expect(prisma.organization.updateMany).toHaveBeenLastCalledWith({ where: { id: 'org_1' }, data: { entitlementOverrides: { limits: { teamMembers: 8 } } } });

        await service.setOverrides('org_1', null);
        expect(prisma.organization.updateMany).toHaveBeenLastCalledWith({ where: { id: 'org_1' }, data: { entitlementOverrides: Prisma.DbNull } });
    });

    it('makes viewers of the members the owner did not choose, and cancels invitations that no longer fit', async () => {
        const { service, prisma, redis } = build({ seatedMembers: shopB, openInvitationRows: [{ id: 'invite_1' }] });
        await service.fitTeamToPlan('org_1', BillingPlan.BASIC, ['ravi', 'meena', 'tom', 'priya']);

        expect(memberIdsMadeViewers(prisma)).toEqual(['lila', 'sam', 'dev']);
        expect(prisma.organizationMember.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['lila', 'sam', 'dev'] } }, data: { role: 'VIEWER' } });
        expect(prisma.teamInvite.updateMany).toHaveBeenCalledWith({
            where: { id: { in: ['invite_1'] } },
            data: { status: InviteStatus.REVOKED, revokedAt: expect.any(Date) as Date },
        });
        expect(redis.deleteSession.mock.calls.map(([userId]: [string]) => userId)).toEqual(['user_lila', 'user_sam', 'user_dev']);
    });

    it('without a choice, keeps seats by role and then by who joined first', async () => {
        const { service, prisma } = build({ seatedMembers: shopB });
        await service.fitTeamToPlan('org_1', BillingPlan.BASIC);

        // Owner, admin, manager, then the two agents who joined first.
        expect(memberIdsMadeViewers(prisma)).toEqual(['priya', 'sam', 'dev']);
    });

    it('never moves the owner, whatever was chosen', async () => {
        const { service, prisma } = build({ seatedMembers: shopB });
        await service.fitTeamToPlan('org_1', BillingPlan.BASIC, ['ravi', 'lila', 'meena', 'tom', 'priya']);

        // Five were chosen beside the owner: the last of them gives way.
        expect(memberIdsMadeViewers(prisma)).toEqual(['priya', 'sam', 'dev']);
    });

    it('keeps open invitations while seats are left for them, oldest first', async () => {
        const { service, prisma } = build({ seatedMembers: shopB.slice(0, 3), openInvitationRows: [{ id: 'invite_1' }, { id: 'invite_2' }, { id: 'invite_3' }] });
        await service.fitTeamToPlan('org_1', BillingPlan.BASIC);

        expect(memberIdsMadeViewers(prisma)).toEqual([]);
        expect(prisma.teamInvite.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['invite_3'] } } }));
    });

    it('changes nothing for a team that fits, or a plan without a limit', async () => {
        const teamThatFits = build({ seatedMembers: shopB.slice(0, 5) });
        await teamThatFits.service.fitTeamToPlan('org_1', BillingPlan.BASIC);
        expect(teamThatFits.prisma.$transaction).not.toHaveBeenCalled();

        const planWithoutLimit = build({ seatedMembers: shopB });
        await planWithoutLimit.service.fitTeamToPlan('org_1', BillingPlan.ADVANCE);
        expect(planWithoutLimit.prisma.organizationMember.findMany).not.toHaveBeenCalled();
    });

    it('uses the workspace exception as the team size of the new plan', async () => {
        const { service, prisma } = build({
            organization: { billingPlan: BillingPlan.GROWTH, externalSubscriptionId: 'sub_1', entitlementOverrides: { limits: { teamMembers: 7 } } },
            seatedMembers: shopB,
            activeMembers: 8,
        });
        await expect(service.seatsOnPlan('org_1', BillingPlan.BASIC)).resolves.toEqual({ max: 7, used: 8 });
        await service.fitTeamToPlan('org_1', BillingPlan.BASIC);
        expect(memberIdsMadeViewers(prisma)).toEqual(['dev']);
    });

    it.each([
        ['cancelled', 'CANCELLED'],
        ['completed', 'COMPLETED'],
        ['expired', 'EXPIRED'],
        ['halted after failed charges', 'HALTED'],
    ])('makes a workspace read-only once its subscription is %s', async (_caseName, subscriptionStatus) => {
        const { service } = build({ organization: { billingPlan: BillingPlan.BASIC, externalSubscriptionId: 'sub_1', subscriptionStatus, entitlementOverrides: null } });
        await expect(service.isReadOnly('org_1')).resolves.toBe(true);
    });

    it.each([
        ['is active', { externalSubscriptionId: 'sub_1', subscriptionStatus: 'ACTIVE' }],
        ['is in its free months', { externalSubscriptionId: 'sub_1', subscriptionStatus: 'AUTHENTICATED' }],
        ['is paused', { externalSubscriptionId: 'sub_1', subscriptionStatus: 'PAUSED' }],
        ['never subscribed', { externalSubscriptionId: null, subscriptionStatus: null }],
    ])('leaves a workspace open when it %s', async (_caseName, subscription) => {
        const { service } = build({ organization: { billingPlan: BillingPlan.BASIC, entitlementOverrides: null, ...subscription } });
        await expect(service.isReadOnly('org_1')).resolves.toBe(false);
    });

    it('locks nothing while the paywall is off, and asks the database nothing', async () => {
        const { service, prisma } = build({
            organization: { billingPlan: BillingPlan.BASIC, externalSubscriptionId: 'sub_1', subscriptionStatus: 'CANCELLED', entitlementOverrides: null },
            isPaywallOn: false,
        });
        await expect(service.isReadOnly('org_1')).resolves.toBe(false);
        expect(prisma.organization.findUnique).not.toHaveBeenCalled();
    });

    describe('a workspace that has never subscribed', () => {
        const DAY_MS = 24 * 60 * 60 * 1000;
        const neverSubscribed = (subscribeBy: Date | null) => ({
            billingPlan: BillingPlan.BASIC,
            externalSubscriptionId: null,
            subscriptionStatus: null,
            entitlementOverrides: null,
            subscribeBy,
        });

        it('stays open until its subscribe-by date, and is told the date', async () => {
            const nextWeek = new Date(Date.now() + 7 * DAY_MS);
            const { service } = build({ organization: neverSubscribed(nextWeek) });

            await expect(service.isReadOnly('org_1')).resolves.toBe(false);
            await expect(service.summary('org_1')).resolves.toMatchObject({ isReadOnly: false, subscribeBy: nextWeek });
        });

        it('is read-only once the date has passed', async () => {
            const yesterday = new Date(Date.now() - DAY_MS);
            const { service } = build({ organization: neverSubscribed(yesterday) });

            await expect(service.isReadOnly('org_1')).resolves.toBe(true);
            await expect(service.summary('org_1')).resolves.toMatchObject({ isReadOnly: true, subscribeBy: yesterday });
        });

        it('has no deadline when it has no date', async () => {
            const { service } = build({ organization: neverSubscribed(null) });
            await expect(service.summary('org_1')).resolves.toMatchObject({ isReadOnly: false, subscribeBy: null });
        });

        it('is not held to the date while the paywall is off', async () => {
            const { service } = build({ organization: neverSubscribed(new Date(Date.now() - DAY_MS)), isPaywallOn: false });
            await expect(service.summary('org_1')).resolves.toMatchObject({ isReadOnly: false, subscribeBy: null });
        });

        it('follows its subscription, not an old date, once it has subscribed', async () => {
            const { service } = build({
                organization: { ...neverSubscribed(new Date(Date.now() - DAY_MS)), externalSubscriptionId: 'sub_1', subscriptionStatus: 'ACTIVE' },
            });
            await expect(service.summary('org_1')).resolves.toMatchObject({ isReadOnly: false, subscribeBy: null });
        });
    });

    describe('the subscribe-by countdown', () => {
        const DAY_MS = 24 * 60 * 60 * 1000;

        it('gives every workspace that never subscribed 30 days from now', async () => {
            const { service, prisma } = build();
            prisma.organization.updateMany.mockResolvedValue({ count: 12 });
            const startedAt = Date.now();

            const countdown = await service.startSubscribeByCountdown();

            expect(countdown.workspacesGivenADate).toBe(12);
            expect(countdown.subscribeBy.getTime()).toBeGreaterThanOrEqual(startedAt + 30 * DAY_MS);
            expect(countdown.subscribeBy.getTime()).toBeLessThan(startedAt + 30 * DAY_MS + 5_000);
            expect(prisma.organization.updateMany).toHaveBeenCalledWith({
                where: { externalSubscriptionId: null, subscribeBy: null, deletedAt: null },
                data: { subscribeBy: countdown.subscribeBy, subscribeByReminderDays: null },
            });
        });

        it('cannot be started twice, so a workspace kept free is not given a deadline again', async () => {
            const { service, prisma } = build({ workspaceWithADate: { id: 'org_2' } });

            await expect(service.startSubscribeByCountdown()).rejects.toThrow('already been started');
            expect(prisma.organization.updateMany).not.toHaveBeenCalled();
        });

        it('moves one workspace\u2019s date, or clears it', async () => {
            const { service, prisma } = build();
            const newDate = new Date('2027-01-31T00:00:00.000Z');

            await expect(service.setSubscribeBy('org_1', newDate)).resolves.toEqual({ subscribeBy: newDate });
            expect(prisma.organization.updateMany).toHaveBeenLastCalledWith({ where: { id: 'org_1' }, data: { subscribeBy: newDate, subscribeByReminderDays: null } });
            await expect(service.setSubscribeBy('org_1', null)).resolves.toEqual({ subscribeBy: null });
            expect(prisma.organization.updateMany).toHaveBeenLastCalledWith({ where: { id: 'org_1' }, data: { subscribeBy: null, subscribeByReminderDays: null } });
        });

        it('says so when the workspace to change does not exist', async () => {
            const { service } = build({ organization: null });
            await expect(service.setSubscribeBy('org_missing', null)).rejects.toThrow('Workspace not found');
        });
    });

    describe('the active automation limit', () => {
        const withActiveAutomations = (count: number, organization?: Record<string, unknown>) => {
            const built = build(organization ? { organization } : {});
            built.prisma.automation.count.mockResolvedValue(count);
            return built;
        };

        it('lets a Basic workspace turn on a third automation, and refuses the fourth', async () => {
            await expect(withActiveAutomations(2).service.assertCanActivateAutomation('org_1')).resolves.toBeUndefined();
            await expect(withActiveAutomations(3).service.assertCanActivateAutomation('org_1')).rejects.toThrow('Plan limit reached: your plan allows 3 active automations');
        });

        it('counts only live automations the customer built', async () => {
            const { service, prisma } = withActiveAutomations(1);
            await service.assertCanActivateAutomation('org_1');
            expect(prisma.automation.count).toHaveBeenCalledWith({
                where: { organizationId: 'org_1', status: 'ACTIVE', packKey: null },
            });
        });

        it('has no limit on Growth, nor for a workspace that never subscribed', async () => {
            const growth = withActiveAutomations(50, { billingPlan: BillingPlan.GROWTH, externalSubscriptionId: 'sub_1', entitlementOverrides: null });
            await expect(growth.service.assertCanActivateAutomation('org_1')).resolves.toBeUndefined();
            const neverSubscribed = withActiveAutomations(50, { billingPlan: BillingPlan.BASIC, externalSubscriptionId: null, entitlementOverrides: null });
            await expect(neverSubscribed.service.assertCanActivateAutomation('org_1')).resolves.toBeUndefined();
        });
    });

    it('says so when the workspace does not exist', async () => {
        const { service } = build({ organization: null });
        await expect(service.forOrg('org_missing')).rejects.toThrow('Workspace not found');
        await expect(service.setOverrides('org_missing', null)).rejects.toThrow('Workspace not found');
    });
});

describe('PlanFeatureGuard', () => {
    const contextFor = (user: unknown) =>
        ({
            getHandler: () => undefined,
            getClass: () => undefined,
            switchToHttp: () => ({ getRequest: () => ({ user }) }),
        }) as unknown as ExecutionContext;

    function build(requiredFeature: string | undefined, features: Record<string, boolean>) {
        const reflector = { getAllAndOverride: jest.fn().mockReturnValue(requiredFeature) };
        const entitlements = { forOrg: jest.fn().mockResolvedValue({ features }) };
        return { guard: new PlanFeatureGuard(reflector as unknown as Reflector, entitlements as never), entitlements };
    }

    it('lets a route without a required feature through, without a query', async () => {
        const { guard, entitlements } = build(undefined, {});
        await expect(guard.canActivate(contextFor({ orgId: 'org_1' }))).resolves.toBe(true);
        expect(entitlements.forOrg).not.toHaveBeenCalled();
    });

    it('lets the request through when the plan has the feature', async () => {
        const { guard } = build('someFeature', { someFeature: true });
        await expect(guard.canActivate(contextFor({ orgId: 'org_1' }))).resolves.toBe(true);
    });

    it('leaves a request without a workspace to the workspace guard', async () => {
        const { guard, entitlements } = build('someFeature', {});
        await expect(guard.canActivate(contextFor({}))).resolves.toBe(true);
        expect(entitlements.forOrg).not.toHaveBeenCalled();
    });

    it('refuses a feature the plan lacks, naming it for the upgrade prompt', async () => {
        const { guard } = build('broadcasts', { broadcasts: false });
        await expect(guard.canActivate(contextFor({ orgId: 'org_1' }))).rejects.toThrow('Plan upgrade required: Broadcasts');
    });

    it.each([
        ['a super admin', { orgId: 'org_1', isSuperAdmin: true }],
        ['a super admin logged in as the customer', { orgId: 'org_1', impersonatedBy: 'admin_1' }],
    ])('does not hold %s to the plan, and asks nothing', async (_caseName, user) => {
        const { guard, entitlements } = build('broadcasts', { broadcasts: false });
        await expect(guard.canActivate(contextFor(user))).resolves.toBe(true);
        expect(entitlements.forOrg).not.toHaveBeenCalled();
    });
});

describe('the plan features', () => {
    it.each(['broadcasts', 'segments', 'whatsappCalling', 'whatsappGroups'] as const)('puts %s on Growth and Enterprise, not Basic', (feature) => {
        expect(resolveEntitlements(BillingPlan.BASIC, true, null).features[feature]).toBe(false);
        expect(resolveEntitlements(BillingPlan.GROWTH, true, null).features[feature]).toBe(true);
        expect(resolveEntitlements(BillingPlan.ADVANCE, true, null).features[feature]).toBe(true);
    });

    it('keeps every feature open for a workspace that never subscribed', () => {
        expect(Object.values(resolveEntitlements(BillingPlan.BASIC, false, null).features).every(Boolean)).toBe(true);
    });

    it('lets one workspace have a feature its plan lacks', () => {
        expect(resolveEntitlements(BillingPlan.BASIC, true, { features: { broadcasts: true } }).features.broadcasts).toBe(true);
    });
});

describe('ReadOnlyWorkspaceGuard', () => {
    const member = { sub: 'user_1', email: 'agent@example.com', orgId: 'org_1' };

    function build(options: { isReadOnly?: boolean; routeMarks?: string[] } = {}) {
        const reflector = { getAllAndOverride: jest.fn().mockImplementation((key: string) => (options.routeMarks ?? []).includes(key)) };
        const entitlements = { isReadOnly: jest.fn().mockResolvedValue(options.isReadOnly ?? true) };
        return { guard: new ReadOnlyWorkspaceGuard(reflector as unknown as Reflector, entitlements as never), entitlements };
    }
    const requestOf = (method: string, user: unknown, contextType = 'http', params: Record<string, string> = {}) =>
        ({
            getType: () => contextType,
            getHandler: () => undefined,
            getClass: () => undefined,
            switchToHttp: () => ({ getRequest: () => ({ method, user, params }) }),
        }) as unknown as ExecutionContext;

    it('asks about the workspace the person is signed in to', async () => {
        const { guard, entitlements } = build();
        await expect(guard.canActivate(requestOf('POST', member))).rejects.toThrow('Workspace is read-only:');
        expect(entitlements.isReadOnly).toHaveBeenCalledWith('org_1');
    });

    it('asks about the workspace named in the URL when a team route names one', async () => {
        // Signed in to a paid workspace, changing the team of another one they belong to.
        const { guard, entitlements } = build();
        await expect(guard.canActivate(requestOf('POST', member, 'http', { orgId: 'org_locked' }))).rejects.toThrow('Workspace is read-only:');
        expect(entitlements.isReadOnly).toHaveBeenCalledWith('org_locked');
    });

    it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('refuses a %s in a read-only workspace', async (method) => {
        const { guard } = build();
        await expect(guard.canActivate(requestOf(method, member))).rejects.toThrow('Workspace is read-only:');
    });

    it('lets reading through without asking whether the workspace is read-only', async () => {
        const { guard, entitlements } = build();
        await expect(guard.canActivate(requestOf('GET', member))).resolves.toBe(true);
        expect(entitlements.isReadOnly).not.toHaveBeenCalled();
    });

    it('lets changes through in a workspace that is paid for', async () => {
        const { guard } = build({ isReadOnly: false });
        await expect(guard.canActivate(requestOf('POST', member))).resolves.toBe(true);
    });

    it.each([
        ['a route outside workspace data, such as billing or sign-in', { routeMarks: [NO_ORG_REQUIRED_KEY] }, member],
        ['a public route, such as a webhook', { routeMarks: [IS_PUBLIC_KEY] }, member],
        ['a super admin', {}, { ...member, isSuperAdmin: true }],
        ['a super admin logged in as the customer', {}, { ...member, impersonatedBy: 'admin_1' }],
        ['a request without a workspace', {}, { sub: 'user_1', email: 'new@example.com' }],
    ])('does not refuse %s', async (_caseName, options, user) => {
        const { guard, entitlements } = build(options);
        await expect(guard.canActivate(requestOf('POST', user))).resolves.toBe(true);
        expect(entitlements.isReadOnly).not.toHaveBeenCalled();
    });

    it('leaves anything that is not an HTTP request alone', async () => {
        const { guard } = build();
        await expect(guard.canActivate(requestOf('POST', member, 'ws'))).resolves.toBe(true);
    });
});
