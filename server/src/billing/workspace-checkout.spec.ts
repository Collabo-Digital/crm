import { createHmac } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { WorkspaceCheckoutController } from './workspace-checkout.controller';
import { checkoutMode, currentStatus, WorkspaceCheckoutService } from './workspace-checkout.service';
import { RazorpayService, RazorpaySubscription } from './razorpay.service';
import { RazorpayWebhookController } from './webhooks/razorpay-webhook.controller';
import { BillingService } from './billing.service';

const values = {
    SUBSCRIPTION_CHECKOUT: 'test',
    RAZORPAY_KEY_ID: 'rzp_test_fixture',
    RAZORPAY_KEY_SECRET: 'fixture-key',
    RAZORPAY_WEBHOOK_SECRET: 'fixture-webhook',
    billing: { plans: { BASIC: { INR: 'plan_fixture' } } },
};
const cfg = new ConfigService(values);
const gateway = new RazorpayService(cfg);
const owner = { role: 'OWNER', emailVerified: true, orgId: 'team' };
const sub = {
    status: 'active',
    id: 'sub_example',
    paid_count: 1,
    plan_id: 'plan_fixture',
    quantity: 1,
    current_end: null,
    current_start: null,
};

describe('workspace subscriptions', () => {
    it.each([
        { SUBSCRIPTION_CHECKOUT: 'off' },
        { SUBSCRIPTION_CHECKOUT: 'live' },
        { RAZORPAY_WEBHOOK_SECRET: '' },
        { RAZORPAY_KEY_SECRET: '' },
    ])('disables misconfigured checkout %o', (override) => {
        expect(checkoutMode(new ConfigService({ ...values, ...override }))).toBeNull();
    });
    it('accepts live configuration only for the production gateway', () => {
        const live = { ...values, SUBSCRIPTION_CHECKOUT: 'live', RAZORPAY_KEY_ID: 'rzp_live_fixture' };
        expect(checkoutMode(new ConfigService(live))).toBeNull();
        expect(
            checkoutMode(new ConfigService({ ...live, billing: { razorpayApiBase: 'https://api.razorpay.com' } })),
        ).toBe('live');
    });
    it.each([{ role: 'ADMIN' }, { emailVerified: false }, { orgId: null }, { impersonatedBy: 'staff' }])(
        'requires a verified owner %o',
        (override) => {
            const start = jest.fn();
            const controller = new WorkspaceCheckoutController({ start } as never);
            expect(() => controller.start({ ...owner, ...override } as never, { plan: 'BASIC' })).toThrow(
                'verified workspace owner',
            );
            expect(start).not.toHaveBeenCalled();
        },
    );
    it('routes the checkout to the owner workspace', () => {
        const start = jest.fn();
        new WorkspaceCheckoutController({ start } as never).start(owner as never, { plan: 'GROWTH' });
        expect(start).toHaveBeenCalledWith('team', 'GROWTH');
    });
    it('binds the checkout confirmation to both provider identifiers', () => {
        const mac = createHmac('sha256', values.RAZORPAY_KEY_SECRET).update('pay_1|sub_1').digest('hex');
        expect(gateway.validCheckout('pay_1', 'sub_1', mac)).toBe(true);
        expect(gateway.validCheckout('pay_2', 'sub_1', mac)).toBe(false);
        expect(gateway.validCheckout('pay_1', 'sub_2', mac)).toBe(false);
        expect(gateway.validCheckout('pay_1', 'sub_1', '')).toBe(false);
    });
    it.each([
        [0, 'AUTHENTICATED'],
        [undefined, 'AUTHENTICATED'],
        [1, 'ACTIVE'],
    ])('checks paid cycles %s', (count, expected) => {
        expect(currentStatus({ ...sub, paid_count: count } as RazorpaySubscription)).toBe(expected);
    });
    it.each(['created', 'authenticated', 'paused', 'pending', 'halted', 'cancelled', 'expired', 'completed'])(
        'preserves %s',
        (status) => {
            expect(currentStatus({ ...sub, status })).toBe(status.toUpperCase());
        },
    );
    it.each([
        { period: 'yearly' },
        { interval: 2 },
        { item: { currency: 'USD', amount: 590000 } },
        { item: { currency: 'INR', amount: 500000 } },
    ])('checks the monthly price before creation %o', async (override) => {
        const create = jest.fn();
        const provider = {
            isConfigured: () => true,
            fetchMonthlyPlan: async () => ({
                id: 'plan_fixture',
                period: 'monthly',
                interval: 1,
                item: { currency: 'INR', amount: 590000 },
                ...override,
            }),
            createWorkspaceSubscription: create,
        };
        const service = new WorkspaceCheckoutService({} as never, provider as never, cfg);
        await expect(service.start('team', 'BASIC')).rejects.toThrow('price differ');
        expect(create).not.toHaveBeenCalled();
    });
    it('does not attach a legacy mandate without a paid cycle', async () => {
        const service = new BillingService({} as never, gateway, cfg, {} as never);
        const tx = {
            user: { findUniqueOrThrow: async () => ({ pendingSubscriptionStatus: 'AUTHENTICATED' }) },
            organization: { update: jest.fn() },
        };
        await expect(service.applyPendingSubscriptionToOrg(tx as never, 'u', 'o')).rejects.toThrow();
        expect(tx.organization.update).not.toHaveBeenCalled();
    });
});

describe('Razorpay notifications', () => {
    const receive = jest.fn();
    const legacy = jest.fn();
    const controller = new RazorpayWebhookController(
        gateway,
        { handleWebhookEvent: legacy } as never,
        { receive } as never,
    );
    const dispatch = (body: unknown, valid = true) => {
        const rawBody = Buffer.from(JSON.stringify(body));
        const signature = createHmac('sha256', values.RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest('hex');
        return controller.handleWebhook({ rawBody } as never, valid ? signature : '');
    };
    beforeAll(() => gateway.onModuleInit());
    beforeEach(() => jest.clearAllMocks());
    it('does not apply unsigned or malformed events', async () => {
        await expect(dispatch({}, false)).rejects.toThrow('signature');
        await expect(dispatch({})).rejects.toThrow('Malformed');
        expect(legacy).not.toHaveBeenCalled();
        expect(receive).not.toHaveBeenCalled();
    });
    it('confirms subscription invoices using the provider', async () => {
        receive.mockResolvedValueOnce(true);
        await dispatch({ event: 'invoice.paid', payload: { invoice: { entity: { subscription_id: sub.id } } } });
        expect(receive).toHaveBeenCalledWith(sub.id);
        expect(legacy).not.toHaveBeenCalled();
    });
    it('asks for a retry if confirmation fails', async () => {
        receive.mockRejectedValueOnce(new Error('offline'));
        await expect(
            dispatch({ event: 'subscription.activated', payload: { subscription: { entity: sub } } }),
        ).rejects.toThrow('Retry');
        expect(legacy).not.toHaveBeenCalled();
    });
    it('keeps usage payment links on the existing handler', async () => {
        await dispatch({ event: 'payment_link.paid', payload: {} });
        expect(legacy).toHaveBeenCalledWith('payment_link.paid', {});
    });
});
