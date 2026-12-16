import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import type { BillingContract, SubscriptionPayment } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RazorpayService, type CapturedPayment, type SubscriptionInvoice } from './razorpay.service';

export function verifiedReceipt(sub: string, invoice: SubscriptionInvoice, payment: CapturedPayment) {
    if (
        invoice.subscription_id !== sub ||
        invoice.status !== 'paid' ||
        !/^inv_[a-zA-Z0-9]+$/.test(invoice.id) ||
        !invoice.order_id ||
        invoice.order_id !== payment.order_id ||
        (payment.invoice_id && payment.invoice_id !== invoice.id) ||
        !/^pay_[A-Za-z0-9]+$/.test(payment.id) ||
        payment.id !== invoice.payment_id ||
        payment.captured !== true ||
        !['captured', 'refunded'].includes(payment.status) ||
        payment.currency !== 'INR' ||
        invoice.currency !== 'INR' ||
        !Number.isSafeInteger(payment.amount) ||
        payment.amount <= 0 ||
        invoice.amount_paid !== payment.amount ||
        invoice.amount !== payment.amount ||
        !Number.isSafeInteger(invoice.paid_at) ||
        invoice.paid_at <= 0 ||
        !Number.isSafeInteger(payment.amount_refunded) ||
        payment.amount_refunded < 0 ||
        payment.amount_refunded > payment.amount
    )
        throw new Error('Inconsistent billing records');
    return {
        id: payment.id,
        invoiceId: invoice.id,
        contractId: sub,
        amount: payment.amount,
        refunded: payment.amount_refunded,
        paidAt: new Date(invoice.paid_at * 1000),
    };
}

@Injectable()
export class SubscriptionLedger {
    private readonly log = new Logger(SubscriptionLedger.name);
    constructor(
        private db: PrismaService,
        private gateway: RazorpayService,
        private config: ConfigService,
    ) {}

    mode() {
        const id = this.gateway.getKeyId();
        if (!this.gateway.isConfigured()) return null;
        if (id?.startsWith('rzp_live_') && this.config.get('billing.razorpayApiBase') === 'https://api.razorpay.com')
            return 'live';
        return id?.startsWith('rzp_test_') && this.config.get('NODE_ENV') !== 'production' ? 'test' : null;
    }

    // Only a verified gateway read can write money. A webhook merely wakes the worker.
    async refund(paymentId: string) {
        const row = await this.db.subscriptionPayment.findUnique({
            where: { id: paymentId },
            include: { contract: true },
        });
        if (!row || row.contract.mode !== this.mode()) return;
        const paid = await this.gateway.subscriptionPayment(paymentId);
        if (
            paid.id !== row.id ||
            paid.amount !== row.amount ||
            paid.currency !== 'INR' ||
            (paid.invoice_id && paid.invoice_id !== row.invoiceId) ||
            !Number.isSafeInteger(paid.amount_refunded) ||
            paid.amount_refunded < 0 ||
            paid.amount_refunded > row.amount
        )
            throw new Error('Inconsistent refund');
        await this.advanceRefund(row, paid.amount_refunded);
    }

    private async advanceRefund(row: SubscriptionPayment, amount: number) {
        // Delayed reads cannot undo a refund already observed.
        if (amount > row.refunded)
            await this.db.subscriptionPayment.updateMany({
                where: {
                    id: row.id,
                    contractId: row.contractId,
                    refunded: { lt: amount },
                },
                data: { refunded: amount },
            });
    }

    async sync(row: BillingContract) {
        if (row.mode !== this.mode()) throw new Error('Payment environment changed');
        const known = await this.db.subscriptionPayment.findMany({
            where: { contractId: row.id },
        });
        const seen = new Map(known.map((p) => [p.id, p]));
        // Monthly plans run up to 120 cycles. Include failed and reissued invoices in pagination.
        for (let skip = 0; skip < 500; skip += 100) {
            const { items } = await this.gateway.subscriptionInvoices(row.id, skip);
            if (!Array.isArray(items)) throw new Error('Missing invoice page');
            for (const inv of items) {
                if (inv.subscription_id !== row.id) throw new Error('Unrelated invoice');
                if (inv.status !== 'paid') continue;
                if (!inv.payment_id || !/^pay_[a-zA-Z0-9]+$/.test(inv.payment_id)) throw new Error('Missing capture');
                const prior = seen.get(inv.payment_id);
                if (
                    prior &&
                    prior.invoiceId === inv.id &&
                    prior.amount === inv.amount_paid &&
                    Date.now() - prior.updatedAt.valueOf() < 7 * 86400000
                )
                    continue;
                const data = verifiedReceipt(row.id, inv, await this.gateway.subscriptionPayment(inv.payment_id));
                const saved = await this.db.subscriptionPayment.upsert({
                    where: { id: data.id },
                    create: data,
                    update: {},
                });
                if (saved.contractId !== row.id || saved.invoiceId !== inv.id || saved.amount !== data.amount)
                    throw new Error('Payment already assigned');
                await this.advanceRefund(saved, data.refunded);
                // Refresh the check timestamp even when the amount is unchanged.
                if (prior)
                    await this.db.subscriptionPayment.update({
                        where: { id: saved.id },
                        data: { updatedAt: new Date() },
                    });
                seen.set(data.id, saved);
            }
            if (items.length < 100) {
                if (seen.size < row.paidCycles) throw new Error('Waiting for a paid invoice');
                return;
            }
        }
        throw new Error('Invoice pagination limit');
    }

    // Network I/O stays outside the row lock and the customer checkout path.
    // Reclaim expired leases after a crash. New notifications supersede in-flight reads.
    private collecting = false;

    @Cron('15 * * * * *')
    async collect() {
        if (this.collecting) return;
        this.collecting = true;
        try {
            await this.batch();
        } finally {
            this.collecting = false;
        }
    }

    private async batch() {
        const mode = this.mode();
        if (!mode) return;
        const rows = await this.db.billingContract.findMany({
            where: { mode, syncAt: { lte: new Date() } },
            take: 40,
            orderBy: [{ syncAt: 'asc' }, { id: 'asc' }],
        });
        for (let i = 0; i < rows.length; i += 3) {
            await Promise.all(
                rows.slice(i, i + 3).map(async (row) => {
                    const lease = new Date(Date.now() + 600000);
                    const claimed = await this.db.billingContract.updateMany({
                        where: {
                            id: row.id,
                            syncAt: row.syncAt,
                            updatedAt: row.updatedAt,
                        },
                        data: { syncAt: lease },
                    });
                    if (!claimed.count) return;
                    const where = { id: row.id, syncAt: lease };
                    try {
                        await this.sync(row);
                        await this.db.billingContract.updateMany({
                            where,
                            data: {
                                failures: 0,
                                syncedAt: new Date(),
                                syncAt: null,
                            },
                        });
                    } catch {
                        this.log.warn('Subscription receipt sync deferred.');
                        const delay = Math.min(360, 2 ** Math.min(row.failures, 9));
                        await this.db.billingContract.updateMany({
                            where,
                            data: {
                                failures: { increment: 1 },
                                syncAt: new Date(Date.now() + delay * 60000),
                            },
                        });
                    }
                }),
            );
        }
    }
}
