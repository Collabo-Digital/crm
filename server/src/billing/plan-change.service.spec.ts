import { ConfigService } from '@nestjs/config';
import { BillingPlan, PlanChangeKind, PlanChangeStatus, SubscriptionStatus } from '@prisma/client';

import { PlanChangeService } from './plan-change.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-02T06:00:00Z').getTime();
/** Half of a 30-day month is left. */
const PERIOD_START = Math.floor((NOW - 15 * DAY_MS) / 1000);
const PERIOD_END = Math.floor((NOW + 15 * DAY_MS) / 1000);
const BASIC_AMOUNT = 590_000;
const GROWTH_AMOUNT = 1_770_000;

describe('PlanChangeService', () => {
    function build(options: {
        organization?: Record<string, unknown>;
        scheduledChange?: Record<string, unknown> | null;
        pendingChange?: Record<string, unknown> | null;
        openChanges?: Array<Record<string, unknown>>;
        subscriptions?: Record<string, Record<string, unknown>>;
    } = {}) {
        const prisma = {
            organization: {
                findUniqueOrThrow: jest.fn().mockResolvedValue({
                    billingPlan: BillingPlan.BASIC,
                    billingCurrency: 'INR',
                    externalSubscriptionId: 'sub_current',
                    subscriptionStatus: SubscriptionStatus.ACTIVE,
                    trialEndsAt: null,
                    ...options.organization,
                }),
                update: jest.fn().mockReturnValue('organization-update'),
            },
            user: { findUniqueOrThrow: jest.fn().mockResolvedValue({ email: 'owner@example.com' }) },
            planChange: {
                // preview() and apply() look up the waiting change; verify() looks up the one in checkout.
                findFirst: jest.fn().mockImplementation(({ where }: { where: { status?: unknown } }) =>
                    Promise.resolve(where.status === PlanChangeStatus.SCHEDULED ? (options.scheduledChange ?? null) : (options.pendingChange ?? null)),
                ),
                findMany: jest.fn().mockResolvedValue(options.openChanges ?? []),
                create: jest.fn().mockResolvedValue(undefined),
                update: jest.fn().mockReturnValue('plan-change-update'),
                updateMany: jest.fn().mockReturnValue('plan-change-update-many'),
            },
            $transaction: jest.fn().mockResolvedValue(undefined),
        };
        const subscriptions: Record<string, Record<string, unknown>> = {
            sub_current: { id: 'sub_current', status: 'active', plan_id: 'plan_basic', current_start: PERIOD_START, current_end: PERIOD_END },
            sub_replacement: { id: 'sub_replacement', status: 'authenticated', plan_id: 'plan_growth', current_start: null, current_end: null },
            ...options.subscriptions,
        };
        const razorpay = {
            isConfigured: jest.fn().mockReturnValue(true),
            fetchSubscription: jest.fn().mockImplementation((id: string) => Promise.resolve(subscriptions[id])),
            fetchPlanAmount: jest.fn().mockImplementation((planId: string) => Promise.resolve(planId === 'plan_growth' ? GROWTH_AMOUNT : BASIC_AMOUNT)),
            createSubscription: jest.fn().mockResolvedValue({ id: 'sub_replacement' }),
            cancelSubscription: jest.fn().mockResolvedValue(undefined),
            verifyCheckoutSignature: jest.fn().mockReturnValue(true),
            getKeyId: jest.fn().mockReturnValue('rzp_test_1'),
        };
        const usage = { usage: jest.fn().mockResolvedValue({ conversations: 0, callingMinutes: 0, members: 8, instagramAccounts: 0 }) };
        const config = new ConfigService({ billing: { plans: { BASIC: { INR: 'plan_basic' }, GROWTH: { INR: 'plan_growth' } } } });
        const entitlements = {
            seatsOnPlan: jest.fn().mockResolvedValue({ max: 5, used: 8 }),
            fitTeamToPlan: jest.fn().mockResolvedValue(undefined),
        };
        const service = new PlanChangeService(prisma as never, razorpay as never, config, usage as never, entitlements as never);
        return { service, prisma, razorpay, entitlements };
    }

    const checkoutResult = { razorpay_payment_id: 'pay_1', razorpay_subscription_id: 'sub_replacement', razorpay_signature: 'a'.repeat(64) };
    const change = (extra: Record<string, unknown>) => ({
        id: 'change_1',
        organizationId: 'org_1',
        kind: PlanChangeKind.UPGRADE,
        status: PlanChangeStatus.PENDING,
        fromPlan: BillingPlan.BASIC,
        toPlan: BillingPlan.GROWTH,
        subscriptionId: 'sub_replacement',
        previousSubscriptionId: 'sub_current',
        effectiveAt: new Date(PERIOD_END * 1000),
        createdAt: new Date(NOW),
        ...extra,
    });

    beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(NOW));
    afterEach(() => jest.restoreAllMocks());

    describe('preview', () => {
        it('charges an upgrade the difference for the days left, starting at the end of the paid month', async () => {
            const { service } = build();
            const quote = await service.preview('org_1', BillingPlan.GROWTH);

            expect(quote.kind).toBe(PlanChangeKind.UPGRADE);
            expect(quote.amountDue).toBe((GROWTH_AMOUNT - BASIC_AMOUNT) / 2);
            expect(quote.effectiveAt).toEqual(new Date(PERIOD_END * 1000));
        });

        it('charges nothing for a downgrade, and says when the team is larger than the smaller plan', async () => {
            const { service } = build({ organization: { billingPlan: BillingPlan.GROWTH } });
            const quote = await service.preview('org_1', BillingPlan.BASIC);

            expect(quote.kind).toBe(PlanChangeKind.DOWNGRADE);
            expect(quote.amountDue).toBe(0);
            // 8 members on Basic, which allows 5: nobody is billed for the 3, the owner chooses who keeps a seat.
            expect(quote.overageOnNewPlan?.lines).toEqual([]);
            expect(quote.seatsOnNewPlan).toEqual({ max: 5, used: 8 });
        });

        it('does not look at the team for an upgrade', async () => {
            const { service, entitlements } = build();
            expect((await service.preview('org_1', BillingPlan.GROWTH)).seatsOnNewPlan).toBeNull();
            expect(entitlements.seatsOnPlan).not.toHaveBeenCalled();
        });

        it('lets a waiting downgrade be undone by keeping the current plan', async () => {
            const { service } = build({
                organization: { billingPlan: BillingPlan.GROWTH },
                scheduledChange: { kind: PlanChangeKind.DOWNGRADE, toPlan: BillingPlan.BASIC },
            });
            expect((await service.preview('org_1', BillingPlan.GROWTH)).kind).toBe(PlanChangeKind.KEEP);
        });

        it.each([
            ['the plan the workspace is already on', {}, BillingPlan.BASIC, 'already on this plan'],
            ['a workspace without an active subscription', { organization: { subscriptionStatus: SubscriptionStatus.HALTED } }, BillingPlan.GROWTH, 'once your subscription is active'],
            ['a workspace in its free months', { organization: { trialEndsAt: new Date(NOW + 30 * DAY_MS) } }, BillingPlan.GROWTH, 'free months'],
            ['a second change after a paid upgrade', { scheduledChange: { kind: PlanChangeKind.UPGRADE, toPlan: BillingPlan.GROWTH } }, BillingPlan.BASIC, 'after your next renewal'],
            ['a change that is already waiting', { organization: { billingPlan: BillingPlan.GROWTH }, scheduledChange: { kind: PlanChangeKind.DOWNGRADE, toPlan: BillingPlan.BASIC } }, BillingPlan.BASIC, 'already scheduled'],
            ['a change in the last day before the renewal', { subscriptions: { sub_current: { id: 'sub_current', status: 'active', plan_id: 'plan_basic', current_start: PERIOD_START, current_end: Math.floor((NOW + DAY_MS / 2) / 1000) } } }, BillingPlan.GROWTH, 'renews soon'],
        ])('refuses %s', async (_case, options, toPlan, message) => {
            const { service, razorpay } = build(options);
            await expect(service.preview('org_1', toPlan)).rejects.toThrow(message);
            expect(razorpay.createSubscription).not.toHaveBeenCalled();
        });
    });

    describe('start', () => {
        it('creates a replacement that starts when the paid month ends, with the difference as a one-time charge', async () => {
            const { service, prisma, razorpay } = build();
            const checkout = await service.start('org_1', 'u_1', BillingPlan.GROWTH);

            const [replacementRequest] = razorpay.createSubscription.mock.calls[0] as [{ planId: string; startAt: Date; addons: Array<{ amount: number }> }];
            expect(replacementRequest.planId).toBe('plan_growth');
            expect(replacementRequest.startAt).toEqual(new Date(PERIOD_END * 1000));
            expect(replacementRequest.addons[0].amount).toBe(590_000);
            expect(prisma.planChange.create).toHaveBeenCalledWith({
                data: expect.objectContaining({ subscriptionId: 'sub_replacement', previousSubscriptionId: 'sub_current', kind: 'UPGRADE', amountCharged: 590_000 }) as unknown,
            });
            expect(checkout.subscriptionId).toBe('sub_replacement');
        });

        it('stores who keeps a seat with a downgrade', async () => {
            const { service, prisma } = build({ organization: { billingPlan: BillingPlan.GROWTH } });
            await service.start('org_1', 'u_1', BillingPlan.BASIC, ['member_1', 'member_2']);

            expect(prisma.planChange.create).toHaveBeenCalledWith({
                data: expect.objectContaining({ kind: 'DOWNGRADE', keepMemberIds: ['member_1', 'member_2'] }) as unknown,
            });
        });

        it('refuses a choice of more people than the smaller plan allows', async () => {
            const { service, razorpay } = build({ organization: { billingPlan: BillingPlan.GROWTH } });
            const sixMemberIds = ['member_1', 'member_2', 'member_3', 'member_4', 'member_5', 'member_6'];

            await expect(service.start('org_1', 'u_1', BillingPlan.BASIC, sixMemberIds)).rejects.toThrow('The Basic plan allows 5 team members');
            expect(razorpay.createSubscription).not.toHaveBeenCalled();
        });
    });

    describe('verify', () => {
        it('refuses a payment that is not for a change of this workspace', async () => {
            const { service, razorpay } = build({ pendingChange: null });
            await expect(service.verify('org_1', checkoutResult)).rejects.toThrow('does not belong');
            expect(razorpay.cancelSubscription).not.toHaveBeenCalled();
        });

        it('refuses a result Razorpay did not sign', async () => {
            const { service, razorpay } = build({ pendingChange: change({}) });
            razorpay.verifyCheckoutSignature.mockReturnValue(false);
            await expect(service.verify('org_1', checkoutResult)).rejects.toThrow('could not be verified');
            expect(razorpay.cancelSubscription).not.toHaveBeenCalled();
        });

        it('on an upgrade, ends the old subscription at the end of its month and moves the workspace up at once', async () => {
            const { service, prisma, razorpay } = build({ pendingChange: change({}) });
            await service.verify('org_1', checkoutResult);

            expect(razorpay.cancelSubscription).toHaveBeenCalledWith('sub_current', true);
            expect(prisma.organization.update).toHaveBeenCalledWith({ where: { id: 'org_1' }, data: { billingPlan: 'GROWTH' } });
            expect(prisma.planChange.updateMany).toHaveBeenCalledWith({ where: { id: 'change_1', status: 'PENDING' }, data: { status: 'SCHEDULED' } });
        });

        it('on a downgrade, leaves the workspace on its plan until the renewal', async () => {
            const { service, prisma, razorpay } = build({
                pendingChange: change({ kind: PlanChangeKind.DOWNGRADE, fromPlan: BillingPlan.GROWTH, toPlan: BillingPlan.BASIC }),
            });
            await service.verify('org_1', checkoutResult);

            expect(razorpay.cancelSubscription).toHaveBeenCalledWith('sub_current', true);
            expect(prisma.organization.update).not.toHaveBeenCalled();
        });

        it('changes nothing while the replacement is not authorised yet', async () => {
            const { service, prisma, razorpay } = build({
                pendingChange: change({}),
                subscriptions: { sub_replacement: { id: 'sub_replacement', status: 'created' } },
            });
            await expect(service.verify('org_1', checkoutResult)).rejects.toThrow('still being confirmed');
            expect(razorpay.cancelSubscription).not.toHaveBeenCalled();
            expect(prisma.$transaction).not.toHaveBeenCalled();
        });
    });

    describe('the timed check', () => {
        const scheduled = (extra: Record<string, unknown> = {}) =>
            change({ status: PlanChangeStatus.SCHEDULED, effectiveAt: new Date(NOW - 60_000), ...extra });

        it('on the renewal date, makes the replacement the subscription of the workspace', async () => {
            const { service, prisma, razorpay } = build({
                openChanges: [scheduled()],
                subscriptions: {
                    sub_current: { id: 'sub_current', status: 'cancelled' },
                    sub_replacement: { id: 'sub_replacement', status: 'active', current_end: PERIOD_END + 30 * 86_400 },
                },
            });
            await service.advanceOpenChanges();

            expect(razorpay.cancelSubscription).not.toHaveBeenCalled();
            expect(prisma.organization.update).toHaveBeenCalledWith({
                where: { id: 'org_1' },
                data: { externalSubscriptionId: 'sub_replacement', billingPlan: 'GROWTH', subscriptionStatus: 'ACTIVE', currentPeriodEnd: new Date((PERIOD_END + 30 * 86_400) * 1000) },
            });
            expect(prisma.planChange.update).toHaveBeenCalledWith({ where: { id: 'change_1' }, data: { status: 'APPLIED' } });
        });

        it('on the renewal date of a downgrade, makes viewers of the members over the smaller plan before the plan switches', async () => {
            const scheduledDowngrade = scheduled({ kind: PlanChangeKind.DOWNGRADE, fromPlan: BillingPlan.GROWTH, toPlan: BillingPlan.BASIC, keepMemberIds: ['member_1'] });
            const { service, prisma, entitlements } = build({
                openChanges: [scheduledDowngrade],
                subscriptions: { sub_current: { id: 'sub_current', status: 'cancelled' }, sub_replacement: { id: 'sub_replacement', status: 'active', current_end: null } },
            });
            await service.advanceOpenChanges();

            expect(entitlements.fitTeamToPlan).toHaveBeenCalledWith('org_1', 'BASIC', ['member_1']);
            expect(entitlements.fitTeamToPlan.mock.invocationCallOrder[0]).toBeLessThan(prisma.$transaction.mock.invocationCallOrder[0]);
        });

        it('leaves the change waiting when the team could not be brought down, so the next check tries again', async () => {
            const scheduledDowngrade = scheduled({ kind: PlanChangeKind.DOWNGRADE, fromPlan: BillingPlan.GROWTH, toPlan: BillingPlan.BASIC, keepMemberIds: [] });
            const { service, prisma, entitlements } = build({
                openChanges: [scheduledDowngrade],
                subscriptions: { sub_current: { id: 'sub_current', status: 'cancelled' }, sub_replacement: { id: 'sub_replacement', status: 'active', current_end: null } },
            });
            entitlements.fitTeamToPlan.mockRejectedValue(new Error('database unavailable'));
            await service.advanceOpenChanges();

            expect(prisma.$transaction).not.toHaveBeenCalled();
        });

        it('leaves the team alone when an upgrade takes over', async () => {
            const { service, entitlements } = build({
                openChanges: [scheduled()],
                subscriptions: { sub_current: { id: 'sub_current', status: 'cancelled' }, sub_replacement: { id: 'sub_replacement', status: 'active', current_end: null } },
            });
            await service.advanceOpenChanges();

            expect(entitlements.fitTeamToPlan).not.toHaveBeenCalled();
        });

        it('stops an old subscription that is still running on the renewal date, so the customer is not charged twice', async () => {
            const { service, razorpay } = build({
                openChanges: [scheduled()],
                subscriptions: { sub_replacement: { id: 'sub_replacement', status: 'active', current_end: null } },
            });
            await service.advanceOpenChanges();

            expect(razorpay.cancelSubscription).toHaveBeenCalledWith('sub_current');
        });

        it('leaves a change alone before its renewal date', async () => {
            const { service, prisma, razorpay } = build({ openChanges: [scheduled({ effectiveAt: new Date(NOW + DAY_MS) })] });
            await service.advanceOpenChanges();

            expect(razorpay.fetchSubscription).not.toHaveBeenCalled();
            expect(prisma.$transaction).not.toHaveBeenCalled();
        });

        it('finishes a change whose payment went through after the browser was closed', async () => {
            const { service, prisma, razorpay } = build({ openChanges: [change({})] });
            await service.advanceOpenChanges();

            expect(razorpay.cancelSubscription).toHaveBeenCalledWith('sub_current', true);
            expect(prisma.planChange.updateMany).toHaveBeenCalledWith({ where: { id: 'change_1', status: 'PENDING' }, data: { status: 'SCHEDULED' } });
        });
    });
});
