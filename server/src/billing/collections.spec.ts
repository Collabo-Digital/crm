import { ConfigService } from '@nestjs/config';
import { ForbiddenException } from '@nestjs/common';
import { AdminCollectionsController, OwnerCollectionsController } from './collections.controller';
import { verifiedReceipt, SubscriptionLedger } from './subscription-ledger';
import { checkoutMode } from './workspace-checkout.service';
import { BillingService } from './billing.service';

const invoice = {
    id: 'inv_A',
    subscription_id: 'sub_A',
    payment_id: 'pay_A',
    order_id: 'order_A',
    status: 'paid',
    currency: 'INR',
    amount: 590000,
    amount_paid: 590000,
    paid_at: 1800000000,
};
const payment = {
    id: 'pay_A',
    invoice_id: 'inv_A',
    order_id: 'order_A',
    amount: 590000,
    captured: true,
    currency: 'INR',
    status: 'captured',
    amount_refunded: 0,
};

describe('Workspace collections', () => {
    it('keeps amounts in paise and preserves the actual invoice date', () => {
        expect(verifiedReceipt('sub_A', invoice, payment)).toEqual({
            id: 'pay_A',
            invoiceId: 'inv_A',
            contractId: 'sub_A',
            amount: 590000,
            refunded: 0,
            paidAt: new Date(invoice.paid_at * 1000),
        });
        expect(
            verifiedReceipt('sub_A', invoice, { ...payment, status: 'refunded', amount_refunded: 590000 }).refunded,
        ).toBe(590000);
    });
    it.each([
        { id: 'pay_B' },
        { order_id: 'order_B' },
        { invoice_id: 'inv_B' },
        { currency: 'USD' },
        { amount: 1 },
        { captured: false },
        { status: 'authorized' },
        { amount_refunded: -1 },
        { amount_refunded: 590001 },
    ])('rejects a mismatched payment %j', (diff) => {
        expect(() => verifiedReceipt('sub_A', invoice, { ...payment, ...diff })).toThrow();
    });
    it.each([
        { subscription_id: 'sub_B' },
        { currency: 'USD' },
        { status: 'issued' },
        { amount_paid: 5900 },
        { paid_at: 0 },
    ])('rejects an invalid invoice %j', (diff) => {
        expect(() => verifiedReceipt('sub_A', { ...invoice, ...diff }, payment)).toThrow();
    });
    it('does not count a second callback twice or allow an old read to erase a refund', async () => {
        const saved = {
            ...verifiedReceipt('sub_A', invoice, payment),
            updatedAt: new Date(),
            contract: { mode: 'live' },
        };
        const db = {
            subscriptionPayment: {
                findMany: jest.fn().mockResolvedValue([saved]),
                findUnique: jest.fn().mockResolvedValue(saved),
                upsert: jest.fn(),
                updateMany: jest.fn().mockImplementation(({ data }) => {
                    saved.refunded = data.refunded;
                }),
            },
        };
        const gateway = {
            isConfigured: () => true,
            getKeyId: () => 'rzp_live_fixture',
            subscriptionInvoices: async () => ({ items: [invoice] }),
            subscriptionPayment: jest
                .fn()
                .mockResolvedValueOnce({ ...payment, amount_refunded: 4200 })
                .mockResolvedValueOnce(payment),
        };
        const ledger = new SubscriptionLedger(
            db as never,
            gateway as never,
            new ConfigService({ billing: { razorpayApiBase: 'https://api.razorpay.com' } }),
        );
        await ledger.sync({ mode: 'live', id: 'sub_A', paidCycles: 1 } as never);
        await ledger.refund(payment.id);
        await ledger.refund(payment.id);
        expect(db.subscriptionPayment.upsert).not.toHaveBeenCalled();
        expect(db.subscriptionPayment.updateMany).toHaveBeenCalledTimes(1);
        expect(saved.refunded).toBe(4200);
        await expect(ledger.sync({ mode: 'test' } as never)).rejects.toThrow('environment');
    });
    it('does not expose test checkout on production or allow an unauthenticated live webhook setup', () => {
        const config = {
            SUBSCRIPTION_CHECKOUT: 'test',
            RAZORPAY_KEY_ID: 'rzp_test_fixture',
            RAZORPAY_KEY_SECRET: 'fixture',
            RAZORPAY_WEBHOOK_SECRET: 'fixture',
        };
        expect(checkoutMode(new ConfigService({ ...config, NODE_ENV: 'production' }))).toBeNull();
        expect(checkoutMode(new ConfigService({ ...config, NODE_ENV: 'development' }))).toBe('test');
        expect(
            checkoutMode(
                new ConfigService({
                    ...config,
                    SUBSCRIPTION_CHECKOUT: 'live',
                    RAZORPAY_KEY_ID: 'rzp_live_fixture',
                    RAZORPAY_WEBHOOK_SECRET: '',
                }),
            ),
        ).toBeNull();
    });
    it('requires a fresh admin grant as well as the allowlist and a verified current owner', async () => {
        const db = {
            user: { findFirst: jest.fn().mockResolvedValue(null) },
            organizationMember: { findFirst: jest.fn().mockResolvedValue(null) },
        };
        const account = {
            sub: 'user',
            email: 'owner@example.invalid',
            orgId: 'org',
            role: 'OWNER',
            emailVerified: true,
            isSuperAdmin: true,
        };
        const admin = new AdminCollectionsController(
            db as never,
            new ConfigService({ superAdminEmails: [account.email] }),
        );
        const owner = new OwnerCollectionsController(db as never, {} as never);
        for (const patch of [{ emailVerified: false }, { impersonatedBy: 'other' }, {}]) {
            const u = { ...account, ...patch } as never;
            await expect(admin.report(u, {} as never)).rejects.toThrow(ForbiddenException);
            await expect(owner.list(u)).rejects.toThrow(ForbiddenException);
        }
        await expect(
            admin.report({ ...account, email: 'other@example.invalid' } as never, {} as never),
        ).rejects.toThrow(ForbiddenException);
        expect(db.user.findFirst).toHaveBeenCalledTimes(1);
        expect(db.organizationMember.findFirst).toHaveBeenCalledTimes(1);
    });
    it('stops workspace deletion when an active subscription cannot be cancelled', async () => {
        const db = {
            organization: {
                findUnique: async () => ({ externalSubscriptionId: 'sub_A', subscriptionStatus: 'ACTIVE' }),
            },
        };
        const billing = new BillingService(
            db as never,
            { isConfigured: () => false } as never,
            new ConfigService(),
            {} as never,
        );
        await expect(billing.cancelOrganizationSubscription('org')).rejects.toThrow('unavailable');
    });
});
