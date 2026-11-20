import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { BillingPlan, InviteStatus, Prisma } from '@prisma/client';

import { cleanOverrides, LIMITS, resolveEntitlements } from './entitlements';
import { EntitlementsService } from './entitlements.service';
import { PlanFeatureGuard } from './plan-feature.guard';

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
    function build(options: { organization?: Record<string, unknown> | null; activeMembers?: number; openInvitations?: number } = {}) {
        const organization =
            options.organization === undefined
                ? { billingPlan: BillingPlan.BASIC, externalSubscriptionId: 'sub_1', entitlementOverrides: null }
                : options.organization;
        const prisma = {
            organization: {
                findUnique: jest.fn().mockResolvedValue(organization),
                updateMany: jest.fn().mockResolvedValue({ count: organization ? 1 : 0 }),
            },
            organizationMember: { count: jest.fn().mockResolvedValue(options.activeMembers ?? 0) },
            teamInvite: { count: jest.fn().mockResolvedValue(options.openInvitations ?? 0) },
        };
        return { service: new EntitlementsService(prisma as never), prisma };
    }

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

    it('reports the rules together with the seats in use', async () => {
        const { service } = build({ activeMembers: 3, openInvitations: 1 });
        await expect(service.summary('org_1')).resolves.toEqual({ plan: 'BASIC', features: {}, limits: { teamMembers: 5 }, used: { teamMembers: 4 } });
    });

    it('stores cleaned exceptions, and clears them when given none', async () => {
        const { service, prisma } = build();
        await service.setOverrides('org_1', { limits: { teamMembers: 8, madeUpLimit: 1 } });
        expect(prisma.organization.updateMany).toHaveBeenLastCalledWith({ where: { id: 'org_1' }, data: { entitlementOverrides: { limits: { teamMembers: 8 } } } });

        await service.setOverrides('org_1', null);
        expect(prisma.organization.updateMany).toHaveBeenLastCalledWith({ where: { id: 'org_1' }, data: { entitlementOverrides: Prisma.DbNull } });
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
});
