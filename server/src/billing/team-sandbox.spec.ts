import { ConfigService } from '@nestjs/config';
import { TeamSandbox } from './team-sandbox';
import { checkoutReadiness } from './workspace-checkout.service';
import { AdminCollectionsController } from './collections.controller';

const keys = {
    keyId: 'rzp_test_fixturekey',
    secret: 'test-only-local-fixture',
    BASIC: 'plan_basic01',
    GROWTH: 'plan_growth01',
};
const price = (id: string) => ({
    id,
    period: 'monthly',
    interval: 1,
    item: { currency: 'INR', amount: id === keys.BASIC ? 590000 : 1770000 },
});
const live = {
    NODE_ENV: 'production',
    RAZORPAY_APPROVED_HOST: 'app.collabo.store',
    SUBSCRIPTION_CHECKOUT: 'auto',
    RAZORPAY_KEY_ID: 'rzp_live_fixturekey',
    RAZORPAY_KEY_SECRET: 'mock',
    RAZORPAY_WEBHOOK_SECRET: 'mock-webhook',
    billing: {
        razorpayApiBase: 'https://api.razorpay.com',
        plans: { BASIC: { INR: keys.BASIC }, GROWTH: { INR: keys.GROWTH } },
    },
};
describe('Live checkout preflight', () => {
    it.each([
        { SUBSCRIPTION_CHECKOUT: 'off' },
        { RAZORPAY_APPROVED_HOST: '' },
        { RAZORPAY_KEY_ID: keys.keyId },
        { RAZORPAY_WEBHOOK_SECRET: '' },
        { NODE_ENV: 'test' },
        { RAZORPAY_KEY_SECRET: '' },
        { SUBSCRIPTION_CHECKOUT: 'test' },
    ])('stays closed with %j', async (patch) => {
        const gateway = { isConfigured: () => true, fetchMonthlyPlan: jest.fn() };
        const state = await checkoutReadiness(new ConfigService({ ...live, ...patch }), gateway as never);
        expect(state.mode).toBeNull();
        expect(gateway.fetchMonthlyPlan).not.toHaveBeenCalled();
    });
    it('deduplicates live price checks, closes on errors and recovers when Razorpay is ready', async () => {
        jest.useFakeTimers();
        try {
            const gateway = { isConfigured: () => true, fetchMonthlyPlan: jest.fn(async (id: string) => price(id)) };
            const check = () => checkoutReadiness(new ConfigService(live), gateway as never);
            const batch = await Promise.all(Array.from({ length: 50 }, check));
            expect(batch.every((x) => x.mode === 'live')).toBe(true);
            expect(gateway.fetchMonthlyPlan).toHaveBeenCalledTimes(2);
            jest.advanceTimersByTime(61000);
            gateway.fetchMonthlyPlan.mockRejectedValueOnce(new Error('fixture'));
            expect((await check()).mode).toBeNull();
            jest.advanceTimersByTime(61000);
            gateway.fetchMonthlyPlan.mockResolvedValueOnce({ ...price(keys.BASIC), interval: 2 });
            expect((await check()).mode).toBeNull();
            jest.advanceTimersByTime(61000);
            expect((await check()).mode).toBe('live');
        } finally {
            jest.useRealTimers();
        }
    });
});
describe('Internal test checkout', () => {
    const config = new ConfigService({ encryptionKey: 'z'.repeat(32), superAdminEmails: ['team@example.invalid'] });
    afterEach(() => jest.restoreAllMocks());
    it('rejects a live key or duplicate plans before making a request', async () => {
        const call = jest.spyOn(global, 'fetch').mockRejectedValue(new Error());
        const service = new TeamSandbox({} as never, config);
        await expect(service.configure('a', { ...keys, keyId: live.RAZORPAY_KEY_ID })).rejects.toThrow();
        await expect(service.configure('a', { ...keys, GROWTH: keys.BASIC })).rejects.toThrow();
        expect(call).not.toHaveBeenCalled();
    });
    it('does not permit impersonation, unverified operators or tenants', async () => {
        const service = new AdminCollectionsController({} as never, config);
        for (const patch of [
            { impersonatedBy: 'owner' },
            { emailVerified: false },
            { isSuperAdmin: false },
            { email: 'staff@example.invalid' },
        ]) {
            const who = {
                sub: 'a',
                emailVerified: true,
                isSuperAdmin: true,
                email: 'team@example.invalid',
                ...patch,
            } as never;
            await expect(service.testHistory(who)).rejects.toThrow('admin required');
            await expect(service.setup(who, keys)).rejects.toThrow('admin required');
            await expect(service.simulate(who, { plan: 'GROWTH' })).rejects.toThrow('admin required');
            await expect(service.checkTest(who, 'sub_unknown')).rejects.toThrow('admin required');
        }
    });
    it('encrypts test material, rejects tampering and never returns the saved secret', async () => {
        let sealed = '';
        const store = {
            create: jest.fn(({ data }) => {
                sealed = data.sealed;
            }),
            findUnique: async () => ({ sealed }),
        };
        const service = new TeamSandbox({ razorpaySandboxConfig: store } as never, config);
        const call = jest
            .spyOn(global, 'fetch')
            .mockImplementation(async (url) => Response.json(price(String(url).split('/').pop()!)));
        expect(await service.configure('team', keys)).toEqual({ configured: true });
        expect(sealed).toBeTruthy();
        expect(sealed).not.toContain(keys.secret);
        sealed = (sealed[0] === 'x' ? 'y' : 'x') + sealed.slice(1);
        await expect(service.start('team', 'GROWTH')).rejects.toThrow('unavailable');
        expect(call).toHaveBeenCalledTimes(2);
    });
    it('only cancels its own paid test after reading the exact provider subscription', async () => {
        let sealed = '';
        let paid = 0;
        let operator = 'test';
        const db = {
            razorpaySandboxConfig: {
                create: jest.fn(({ data }) => {
                    sealed = data.sealed;
                }),
                findUnique: async () => ({ sealed }),
            },
            razorpaySandboxRun: {
                findFirst: async () => ({
                    id: 'sub_test',
                    nextCheck: new Date(),
                    createdAt: new Date(),
                    planId: keys.BASIC,
                    paid: false,
                }),
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            },
        };
        const service = new TeamSandbox(db as never, config);
        const call = jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
            const uri = String(url);
            if (uri.includes('/plans/')) return Response.json(price(uri.split('/').pop()!));
            return Response.json({
                id: 'sub_test',
                quantity: 1,
                plan_id: keys.BASIC,
                notes: { purpose: operator },
                paid_count: paid,
                status: uri.endsWith('/cancel') ? 'cancelled' : 'active',
            });
        });
        await service.configure('team', keys);
        await expect(service.check('team', 'sub_test')).rejects.toThrow();
        operator = 'collabo-team-test-v1';
        expect((await service.check('team', 'sub_test')).paid).toBe(false);
        paid = 1;
        expect(await service.check('team', 'sub_test')).toEqual({ paid: true, status: 'cancelled' });
        expect(call.mock.calls.filter(([url]) => String(url).endsWith('/cancel'))).toHaveLength(1);
    });
});
