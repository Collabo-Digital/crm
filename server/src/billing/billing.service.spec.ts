import { ConfigService } from '@nestjs/config';
import { BillingInterval, BillingPlan, SubscriptionStatus } from '@prisma/client';

import { BillingService } from './billing.service';

describe('BillingService.applyPendingSubscriptionToOrg', () => {
    const service = new BillingService({} as never, {} as never, new ConfigService({}), {} as never);
    const tx = (pending: Record<string, unknown>, freePlanGrant: Record<string, unknown> | null = null) => ({
        user: { findUniqueOrThrow: jest.fn().mockResolvedValue(pending), update: jest.fn() },
        organization: { update: jest.fn() },
        freePlanGrant: { findFirst: jest.fn().mockResolvedValue(freePlanGrant), update: jest.fn() },
    });

    it('gives the new organization the plan, interval and currency that were paid for', async () => {
        const t = tx({
            pendingBillingPlan: 'BASIC',
            pendingBillingInterval: 'MONTHLY',
            pendingBillingCurrency: 'USD',
            pendingExternalCustomerId: 'cust_1',
            pendingExternalSubscriptionId: 'sub_1',
            pendingSubscriptionStatus: SubscriptionStatus.ACTIVE,
            pendingCurrentPeriodEnd: null,
        });
        await service.applyPendingSubscriptionToOrg(t as never, 'u_1', 'org_1');
        expect(t.organization.update).toHaveBeenCalledWith({
            where: { id: 'org_1' },
            data: expect.objectContaining({ billingPlan: 'BASIC', billingInterval: 'MONTHLY', billingCurrency: 'USD', externalSubscriptionId: 'sub_1', subscriptionStatus: 'ACTIVE' }),
        });
        expect(t.user.update.mock.calls[0][0].data).toMatchObject({ pendingBillingPlan: null, pendingBillingCurrency: null, pendingExternalSubscriptionId: null });
    });

    it('puts the free-until date on the organization and marks the free months used', async () => {
        const trialEndsAt = new Date('2027-05-17T00:00:00Z');
        const transaction = tx(
            { email: 'owner@example.com', pendingBillingPlan: 'GROWTH', pendingExternalSubscriptionId: 'sub_1', pendingSubscriptionStatus: SubscriptionStatus.AUTHENTICATED },
            { id: 'grant_1', trialEndsAt },
        );
        await service.applyPendingSubscriptionToOrg(transaction as never, 'u_1', 'org_1');
        const [organizationUpdate] = transaction.organization.update.mock.calls[0] as [{ data: Record<string, unknown> }];
        expect(organizationUpdate.data).toMatchObject({ billingPlan: 'GROWTH', subscriptionStatus: 'AUTHENTICATED', trialEndsAt });
        expect(transaction.freePlanGrant.update).toHaveBeenCalledWith({ where: { id: 'grant_1' }, data: { status: 'USED', usedByOrgId: 'org_1' } });
    });

    it('leaves an organization made without a subscription as it is, while the payment step is off', async () => {
        const t = tx({ pendingSubscriptionStatus: null });
        await service.applyPendingSubscriptionToOrg(t as never, 'u_1', 'org_1');
        expect(t.organization.update).not.toHaveBeenCalled();
    });
});

describe('BillingService.cancelOrganizationSubscription', () => {
    function build(org: Record<string, unknown> | null, remoteStatus = 'active') {
        const prisma = {
            organization: { findUnique: jest.fn().mockResolvedValue(org), update: jest.fn().mockResolvedValue(undefined) },
            planChange: { findMany: jest.fn().mockResolvedValue([]), update: jest.fn() },
        };
        const razorpay = {
            isConfigured: jest.fn().mockReturnValue(true),
            fetchSubscription: jest.fn().mockResolvedValue({ id: 'sub_1', status: remoteStatus }),
            cancelSubscription: jest.fn().mockResolvedValue(undefined),
        };
        const service = new BillingService(prisma as never, razorpay as never, new ConfigService({}), {} as never);
        return { service, prisma, razorpay };
    }

    it('cancels a live subscription and records it', async () => {
        const { service, prisma, razorpay } = build({ externalSubscriptionId: 'sub_1', subscriptionStatus: SubscriptionStatus.ACTIVE });
        await service.cancelOrganizationSubscription('org_1');
        expect(razorpay.cancelSubscription).toHaveBeenCalledWith('sub_1');
        expect(prisma.organization.update).toHaveBeenCalledWith({ where: { id: 'org_1' }, data: { subscriptionStatus: 'CANCELLED' } });
    });

    it('does nothing for a workspace with no subscription or one already ended', async () => {
        for (const org of [{ externalSubscriptionId: null, subscriptionStatus: null }, { externalSubscriptionId: 'sub_1', subscriptionStatus: SubscriptionStatus.CANCELLED }]) {
            const { service, razorpay } = build(org);
            await service.cancelOrganizationSubscription('org_1');
            expect(razorpay.fetchSubscription).not.toHaveBeenCalled();
        }
    });

    it('does not cancel again what Razorpay already ended', async () => {
        const { service, prisma, razorpay } = build({ externalSubscriptionId: 'sub_1', subscriptionStatus: SubscriptionStatus.ACTIVE }, 'cancelled');
        await service.cancelOrganizationSubscription('org_1');
        expect(razorpay.cancelSubscription).not.toHaveBeenCalled();
        expect(prisma.organization.update).toHaveBeenCalled();
    });

    it('stops the deletion when Razorpay cannot be reached', async () => {
        const { service, prisma, razorpay } = build({ externalSubscriptionId: 'sub_1', subscriptionStatus: SubscriptionStatus.ACTIVE });
        razorpay.fetchSubscription.mockRejectedValue(new Error('timeout'));
        await expect(service.cancelOrganizationSubscription('org_1')).rejects.toThrow('could not be cancelled');
        expect(prisma.organization.update).not.toHaveBeenCalled();
    });
});

describe('BillingService free months', () => {
    const SIX_MONTHS_MS = 6 * 30 * 24 * 60 * 60 * 1000;

    function build(options: {
        user?: Record<string, unknown>;
        freePlanGrant?: Record<string, unknown> | null;
        subscribedCustomerCount?: number;
    }) {
        const prisma = {
            user: {
                findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'u_1', email: 'owner@example.com', ...options.user }),
                update: jest.fn(),
                count: jest.fn().mockResolvedValue(options.subscribedCustomerCount ?? 0),
            },
            freePlanGrant: { findFirst: jest.fn().mockResolvedValue(options.freePlanGrant ?? null), update: jest.fn() },
            $transaction: jest.fn().mockResolvedValue(undefined),
        };
        const razorpay = {
            fetchSubscription: jest.fn().mockResolvedValue({ id: 'sub_old', status: 'created' }),
            createSubscription: jest.fn().mockResolvedValue({ id: 'sub_new' }),
            cancelSubscription: jest.fn().mockResolvedValue(undefined),
            getKeyId: jest.fn().mockReturnValue('rzp_test_1'),
        };
        const config = new ConfigService({ billing: { plans: { BASIC: { INR: 'plan_basic' }, GROWTH: { INR: 'plan_growth' } } } });
        const service = new BillingService(prisma as never, razorpay as never, config, {} as never);
        return { service, prisma, razorpay };
    }

    const startCheckout = (service: BillingService) =>
        service.startOnboardingCheckout('u_1', BillingPlan.BASIC, BillingInterval.MONTHLY, 'INR');

    it('subscribes to the granted plan, whatever was picked, with the first charge after the free months', async () => {
        const { service, prisma, razorpay } = build({ freePlanGrant: { id: 'grant_1', plan: BillingPlan.GROWTH, freeMonths: 6, trialEndsAt: null } });
        await startCheckout(service);

        const [createdSubscription] = razorpay.createSubscription.mock.calls[0] as [{ planId: string; startAt: Date }];
        expect(createdSubscription.planId).toBe('plan_growth');
        const monthsAhead = (createdSubscription.startAt.getTime() - Date.now()) / SIX_MONTHS_MS;
        expect(monthsAhead).toBeGreaterThan(0.95);
        expect(monthsAhead).toBeLessThan(1.05);
        expect(prisma.freePlanGrant.update).toHaveBeenCalledWith({ where: { id: 'grant_1' }, data: { trialEndsAt: createdSubscription.startAt } });
    });

    it('charges straight away without a grant', async () => {
        const { service, razorpay } = build({});
        await startCheckout(service);

        const [createdSubscription] = razorpay.createSubscription.mock.calls[0] as [{ planId: string; startAt?: Date }];
        expect(createdSubscription.planId).toBe('plan_basic');
        expect(createdSubscription.startAt).toBeUndefined();
    });

    it('replaces a checkout opened before the free months were granted', async () => {
        const { service, razorpay } = build({
            user: { pendingExternalSubscriptionId: 'sub_old', pendingBillingPlan: BillingPlan.GROWTH, pendingBillingCurrency: 'INR' },
            freePlanGrant: { id: 'grant_1', plan: BillingPlan.GROWTH, freeMonths: 6, trialEndsAt: null },
        });
        const checkout = await startCheckout(service);

        expect(razorpay.cancelSubscription).toHaveBeenCalledWith('sub_old');
        expect(checkout.subscriptionId).toBe('sub_new');
    });

    it('reuses an unpaid checkout that already carries the free months', async () => {
        const { service, razorpay } = build({
            user: { pendingExternalSubscriptionId: 'sub_old', pendingBillingPlan: BillingPlan.GROWTH, pendingBillingCurrency: 'INR' },
            freePlanGrant: { id: 'grant_1', plan: BillingPlan.GROWTH, freeMonths: 6, trialEndsAt: new Date('2027-05-17T00:00:00Z') },
        });
        const checkout = await startCheckout(service);

        expect(checkout.subscriptionId).toBe('sub_old');
        expect(razorpay.createSubscription).not.toHaveBeenCalled();
    });

    it('does not revoke free months the customer has already subscribed with', async () => {
        const { service, prisma } = build({ freePlanGrant: { id: 'grant_1', email: 'owner@example.com' }, subscribedCustomerCount: 1 });

        await expect(service.revokeFreePlanGrant('grant_1')).rejects.toThrow('already subscribed');
        expect(prisma.freePlanGrant.update).not.toHaveBeenCalled();
    });

    it('revokes free months nobody has subscribed with', async () => {
        const { service, prisma } = build({ freePlanGrant: { id: 'grant_1', email: 'owner@example.com' } });

        await expect(service.revokeFreePlanGrant('grant_1')).resolves.toEqual({ revoked: true });
        expect(prisma.freePlanGrant.update).toHaveBeenCalledWith({ where: { id: 'grant_1' }, data: { status: 'REVOKED' } });
    });
});

describe('BillingService.cancelSubscriptionAsAdmin', () => {
    function build(organization: Record<string, unknown> | null, options: { isRazorpayConfigured?: boolean } = {}) {
        const prisma = {
            organization: { findUnique: jest.fn().mockResolvedValue(organization), update: jest.fn().mockResolvedValue(undefined) },
            planChange: { findMany: jest.fn().mockResolvedValue([]), update: jest.fn() },
        };
        const razorpay = {
            isConfigured: jest.fn().mockReturnValue(options.isRazorpayConfigured ?? true),
            fetchSubscription: jest.fn().mockResolvedValue({ id: 'sub_1', status: 'active' }),
            cancelSubscription: jest.fn().mockResolvedValue(undefined),
        };
        const service = new BillingService(prisma as never, razorpay as never, new ConfigService({}), {} as never);
        return { service, prisma, razorpay };
    }
    const organizationWithLiveSubscription = { externalSubscriptionId: 'sub_1', subscriptionStatus: SubscriptionStatus.ACTIVE };

    it('cancels a live subscription at Razorpay and marks the workspace cancelled', async () => {
        const { service, prisma, razorpay } = build(organizationWithLiveSubscription);

        await expect(service.cancelSubscriptionAsAdmin('org_1', 'admin_1')).resolves.toEqual({ cancelled: true });
        expect(razorpay.cancelSubscription).toHaveBeenCalledWith('sub_1');
        expect(prisma.organization.update).toHaveBeenCalledWith({ where: { id: 'org_1' }, data: { subscriptionStatus: 'CANCELLED' } });
    });

    it.each([
        ['a workspace that never subscribed', { externalSubscriptionId: null, subscriptionStatus: null }],
        ['a subscription that has already ended', { externalSubscriptionId: 'sub_1', subscriptionStatus: SubscriptionStatus.CANCELLED }],
    ])('refuses %s', async (_caseName, organization) => {
        const { service, razorpay } = build(organization);

        await expect(service.cancelSubscriptionAsAdmin('org_1', 'admin_1')).rejects.toThrow('no live subscription');
        expect(razorpay.cancelSubscription).not.toHaveBeenCalled();
    });

    it('says so when the workspace does not exist', async () => {
        const { service } = build(null);
        await expect(service.cancelSubscriptionAsAdmin('org_missing', 'admin_1')).rejects.toThrow('Workspace not found');
    });

    it('does not report a cancellation it could not make', async () => {
        const withRazorpayUnconfigured = build(organizationWithLiveSubscription, { isRazorpayConfigured: false });
        await expect(withRazorpayUnconfigured.service.cancelSubscriptionAsAdmin('org_1', 'admin_1')).rejects.toThrow('not configured');
        expect(withRazorpayUnconfigured.prisma.organization.update).not.toHaveBeenCalled();

        const withRazorpayUnreachable = build(organizationWithLiveSubscription);
        withRazorpayUnreachable.razorpay.fetchSubscription.mockRejectedValue(new Error('timeout'));
        await expect(withRazorpayUnreachable.service.cancelSubscriptionAsAdmin('org_1', 'admin_1')).rejects.toThrow('could not be cancelled with Razorpay');
        expect(withRazorpayUnreachable.prisma.organization.update).not.toHaveBeenCalled();
    });

    it('succeeds when another request cancelled the subscription in the same moment', async () => {
        const { service, prisma, razorpay } = build(organizationWithLiveSubscription);
        razorpay.cancelSubscription.mockRejectedValue(new Error('subscription is not cancellable in cancelled status'));
        razorpay.fetchSubscription
            .mockResolvedValueOnce({ id: 'sub_1', status: 'active' })
            .mockResolvedValueOnce({ id: 'sub_1', status: 'cancelled' });

        await expect(service.cancelSubscriptionAsAdmin('org_1', 'admin_1')).resolves.toEqual({ cancelled: true });
        expect(prisma.organization.update).toHaveBeenCalledWith({ where: { id: 'org_1' }, data: { subscriptionStatus: 'CANCELLED' } });
    });

    it('still fails when the cancel was refused and the subscription is still live', async () => {
        const { service, prisma, razorpay } = build(organizationWithLiveSubscription);
        razorpay.cancelSubscription.mockRejectedValue(new Error('bad gateway'));

        await expect(service.cancelSubscriptionAsAdmin('org_1', 'admin_1')).rejects.toThrow('could not be cancelled with Razorpay');
        expect(prisma.organization.update).not.toHaveBeenCalled();
    });
});

describe('BillingService.subscribeWorkspace', () => {
    const paidCheckout = {
        email: 'owner@example.com',
        isSuperAdmin: false,
        pendingBillingPlan: BillingPlan.GROWTH,
        pendingBillingInterval: 'MONTHLY',
        pendingBillingCurrency: 'INR',
        pendingExternalCustomerId: 'cust_1',
        pendingExternalSubscriptionId: 'sub_new',
        pendingSubscriptionStatus: SubscriptionStatus.ACTIVE,
        pendingCurrentPeriodEnd: null,
    };

    function build(options: { organization?: Record<string, unknown> | null; owner?: Record<string, unknown> } = {}) {
        const owner = { ...paidCheckout, ...options.owner };
        const organization = options.organization === undefined ? { externalSubscriptionId: null, subscriptionStatus: null } : options.organization;
        const transaction = {
            user: { findUniqueOrThrow: jest.fn().mockResolvedValue(owner), update: jest.fn().mockResolvedValue(undefined) },
            freePlanGrant: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn() },
            organization: {
                update: jest.fn().mockResolvedValue(undefined),
                findUniqueOrThrow: jest.fn().mockResolvedValue({ billingPlan: owner.pendingBillingPlan }),
            },
        };
        const prisma = {
            user: { findUniqueOrThrow: jest.fn().mockResolvedValue(owner) },
            organization: { findUnique: jest.fn().mockResolvedValue(organization), update: jest.fn().mockResolvedValue(undefined) },
            planChange: { findMany: jest.fn().mockResolvedValue([]) },
            $transaction: jest.fn().mockImplementation((runInTransaction: (tx: typeof transaction) => unknown) => runInTransaction(transaction)),
        };
        const razorpay = {
            isConfigured: jest.fn().mockReturnValue(true),
            fetchSubscription: jest.fn().mockResolvedValue({ id: 'sub_old', status: 'halted' }),
            cancelSubscription: jest.fn().mockResolvedValue(undefined),
        };
        const service = new BillingService(prisma as never, razorpay as never, new ConfigService({}), {} as never);
        return { service, prisma, transaction, razorpay };
    }

    it('puts the subscription the owner paid for on a workspace that never had one', async () => {
        const { service, transaction } = build();

        await expect(service.subscribeWorkspace('user_1', 'org_1')).resolves.toEqual({ plan: 'GROWTH' });
        expect(transaction.organization.update).toHaveBeenCalledWith({
            where: { id: 'org_1' },
            data: expect.objectContaining({ billingPlan: 'GROWTH', externalSubscriptionId: 'sub_new', subscriptionStatus: 'ACTIVE' }) as unknown,
        });
        // The paid checkout is spent: it cannot be put on a second workspace.
        expect(transaction.user.update).toHaveBeenCalledWith({
            where: { id: 'user_1' },
            data: expect.objectContaining({ pendingExternalSubscriptionId: null, pendingSubscriptionStatus: null }) as unknown,
        });
    });

    it('lets a workspace whose subscription ended subscribe again', async () => {
        const { service, transaction } = build({ organization: { externalSubscriptionId: 'sub_old', subscriptionStatus: SubscriptionStatus.CANCELLED } });

        await expect(service.subscribeWorkspace('user_1', 'org_1')).resolves.toEqual({ plan: 'GROWTH' });
        expect(transaction.organization.update).toHaveBeenCalled();
    });

    it('closes a subscription Razorpay gave up charging before putting the new one on the workspace', async () => {
        const { service, transaction, razorpay } = build({ organization: { externalSubscriptionId: 'sub_old', subscriptionStatus: SubscriptionStatus.HALTED } });

        await expect(service.subscribeWorkspace('user_1', 'org_1')).resolves.toEqual({ plan: 'GROWTH' });
        expect(razorpay.cancelSubscription).toHaveBeenCalledWith('sub_old');
        expect(razorpay.cancelSubscription.mock.invocationCallOrder[0]).toBeLessThan(transaction.organization.update.mock.invocationCallOrder[0]);
    });

    it('does not put the new subscription on while the old one could still charge', async () => {
        const { service, prisma, razorpay } = build({ organization: { externalSubscriptionId: 'sub_old', subscriptionStatus: SubscriptionStatus.HALTED } });
        razorpay.fetchSubscription.mockRejectedValue(new Error('timeout'));

        await expect(service.subscribeWorkspace('user_1', 'org_1')).rejects.toThrow('could not be closed with Razorpay');
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('refuses a workspace that already has a live subscription', async () => {
        const { service, prisma } = build({ organization: { externalSubscriptionId: 'sub_old', subscriptionStatus: SubscriptionStatus.ACTIVE } });

        await expect(service.subscribeWorkspace('user_1', 'org_1')).rejects.toThrow('already has a subscription');
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it.each([
        ['has not paid yet', { pendingSubscriptionStatus: SubscriptionStatus.CREATED }],
        ['never opened a checkout', { pendingSubscriptionStatus: null, pendingExternalSubscriptionId: null }],
    ])('changes nothing when the owner %s', async (_caseName, owner) => {
        const { service, prisma } = build({ owner });

        await expect(service.subscribeWorkspace('user_1', 'org_1')).rejects.toThrow('still being confirmed');
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('says so when the workspace does not exist', async () => {
        const { service } = build({ organization: null });
        await expect(service.subscribeWorkspace('user_1', 'org_missing')).rejects.toThrow('Workspace not found');
    });
});

describe('BillingService.handleWebhookEvent, subscription status', () => {
    function build() {
        const prisma = {
            user: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
            organization: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        };
        const service = new BillingService(prisma as never, {} as never, new ConfigService({}), {} as never);
        return { service, prisma };
    }
    const organizationFilterOf = (prisma: ReturnType<typeof build>['prisma']) =>
        (prisma.organization.updateMany.mock.calls[0] as [{ where: Record<string, unknown> }])[0].where;

    it('does not let a late payment event bring an ended subscription back to life', async () => {
        const { service, prisma } = build();
        await service.handleWebhookEvent('invoice.paid', { invoice: { entity: { subscription_id: 'sub_1', line_items: [] } } } as never);

        expect(organizationFilterOf(prisma)).toEqual({
            externalSubscriptionId: 'sub_1',
            OR: [{ subscriptionStatus: null }, { subscriptionStatus: { notIn: ['CANCELLED', 'COMPLETED', 'EXPIRED'] } }],
        });
    });

    it('lets a cancellation through whatever the current status is', async () => {
        const { service, prisma } = build();
        await service.handleWebhookEvent('subscription.cancelled', { subscription: { entity: { id: 'sub_1', status: 'cancelled', current_end: null } } } as never);

        expect(organizationFilterOf(prisma)).toEqual({ externalSubscriptionId: 'sub_1' });
    });
});

describe('BillingService.plans', () => {
    it('says what each plan includes, from the catalogue the server enforces', () => {
        const service = new BillingService({} as never, {} as never, new ConfigService({}), {} as never);
        const plansById = Object.fromEntries(service.plans().plans.map((plan) => [plan.id, plan]));

        expect(plansById.BASIC.features).toEqual({ broadcasts: false, segments: false, whatsappCalling: false, whatsappGroups: false });
        expect(plansById.BASIC.limits).toEqual({ teamMembers: 5, activeAutomations: 3 });
        expect(plansById.GROWTH.features.broadcasts).toBe(true);
        expect(plansById.GROWTH.limits).toEqual({ teamMembers: 10, activeAutomations: null });
        expect(plansById.ADVANCE.limits).toEqual({ teamMembers: null, activeAutomations: null });
    });
});
