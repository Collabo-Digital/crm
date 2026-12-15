import {
    BadRequestException,
    ConflictException,
    Injectable,
    NotFoundException,
    ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { Matches } from 'class-validator';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { RazorpayService, RazorpaySubscription } from './razorpay.service';
import { monthlyPriceOK } from './workspace-checkout.service';

const keyPattern = /^rzp_test_[A-Za-z0-9]{8,48}$/;
const planPattern = /^plan_[A-Za-z0-9]{6,48}$/;
const purpose = 'collabo-team-test-v1';
const unavailable = () => new ServiceUnavailableException('Razorpay test setup or verification unavailable.');
const view = { id: true, plan: true, status: true, paid: true, createdAt: true, nextCheck: true } as const;
type Choice = 'BASIC' | 'GROWTH';
type Sub = RazorpaySubscription & { notes?: { purpose?: string } };

export class TestSetup {
    @Matches(keyPattern) keyId: string;
    @Matches(/^[!-~]{16,100}$/) secret: string;
    @Matches(planPattern) BASIC: string;
    @Matches(planPattern) GROWTH: string;
}

// Deliberately separate from the gateway supplying workspace entitlements and subscription revenue.
// The only permitted writes to Razorpay are short-lived test subscriptions and their cancellation.
@Injectable()
export class TeamSandbox {
    constructor(
        private db: PrismaService,
        private config: ConfigService,
    ) {}

    private cipherKey() {
        const root = this.config.get<string>('encryptionKey');
        if (!root || root.length < 32) throw unavailable();
        return Buffer.from(hkdfSync('sha256', root, 'Collabo', purpose, 32));
    }

    private seal(input: TestSetup) {
        const nonce = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', this.cipherKey(), nonce);
        cipher.setAAD(Buffer.from(purpose));
        const data = Buffer.concat([cipher.update(JSON.stringify(input), 'utf8'), cipher.final()]);
        return Buffer.concat([nonce, cipher.getAuthTag(), data]).toString('base64');
    }

    private open(sealed: string): TestSetup {
        try {
            const data = Buffer.from(sealed, 'base64');
            const decipher = createDecipheriv('aes-256-gcm', this.cipherKey(), data.subarray(0, 12));
            decipher.setAAD(Buffer.from(purpose));
            decipher.setAuthTag(data.subarray(12, 28));
            const raw = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
            return JSON.parse(raw.toString('utf8'));
        } catch {
            throw unavailable();
        }
    }

    private async call<T>(keys: TestSetup, path: string, body?: object): Promise<T> {
        if (!keyPattern.test(keys.keyId)) throw unavailable();
        try {
            const response = await fetch('https://api.razorpay.com/v1/' + path, {
                method: body ? 'POST' : 'GET',
                redirect: 'error',
                signal: AbortSignal.timeout(8000),
                headers: {
                    authorization: 'Basic ' + Buffer.from(keys.keyId + ':' + keys.secret).toString('base64'),
                    'content-type': 'application/json',
                },
                body: body ? JSON.stringify(body) : undefined,
            });
            if (!response.ok) throw unavailable();
            return (await response.json()) as T;
        } catch {
            throw unavailable();
        }
    }

    private async verifyPlan(keys: TestSetup, plan: Choice) {
        const id = keys[plan];
        if (!planPattern.test(id)) throw unavailable();
        const remote = await this.call<Awaited<ReturnType<RazorpayService['fetchMonthlyPlan']>>>(keys, 'plans/' + id);
        if (!monthlyPriceOK(remote, id, plan))
            throw new BadRequestException('Check the monthly INR test plans and GST-inclusive amounts.');
    }

    async configure(operatorId: string, keys: TestSetup) {
        if (!keyPattern.test(keys.keyId) || keys.BASIC === keys.GROWTH)
            throw new BadRequestException('Two distinct test plans required.');
        const sealed = this.seal(keys);
        await Promise.all([this.verifyPlan(keys, 'BASIC'), this.verifyPlan(keys, 'GROWTH')]);
        // First setup only. Rotation requires an operator on the server.
        await this.db.razorpaySandboxConfig.create({ data: { id: purpose, sealed, configuredBy: operatorId } });
        return { configured: true };
    }

    async list(operatorId: string) {
        const [setup, runs] = await Promise.all([
            this.db.razorpaySandboxConfig.findUnique({ where: { id: purpose }, select: { updatedAt: true } }),
            this.db.razorpaySandboxRun.findMany({
                where: { operatorId },
                select: view,
                orderBy: { createdAt: 'desc' },
                take: 8,
            }),
        ]);
        return { configured: !!setup, runs };
    }

    async start(operatorId: string, plan: Choice) {
        if (!['BASIC', 'GROWTH'].includes(plan)) throw new BadRequestException('Unknown plan');
        const row = await this.db.razorpaySandboxConfig.findUnique({ where: { id: purpose } });
        if (!row) throw unavailable();
        const keys = this.open(row.sealed);
        await this.verifyPlan(keys, plan);
        return this.db.$transaction(
            async (tx) => {
                await tx.$queryRaw`SELECT id FROM razorpay_sandbox_config WHERE id = ${purpose} FOR UPDATE`;
                const existing = await tx.razorpaySandboxRun.findFirst({
                    where: { operatorId, plan, nextCheck: { not: null } },
                });
                if (existing) {
                    if (existing.status === 'created' && Date.now() - existing.createdAt.valueOf() < 25 * 60000)
                        return { keyId: keys.keyId, subscriptionId: existing.id, plan };
                    throw new ConflictException('Recheck your last simulation before starting another.');
                }
                if (
                    (await tx.razorpaySandboxRun.count({
                        where: { operatorId, createdAt: { gte: new Date(Date.now() - 3600000) } },
                    })) >= 12
                )
                    throw new ConflictException('Hourly simulation limit reached.');
                const remote = await this.call<Sub>(keys, 'subscriptions', {
                    plan_id: keys[plan],
                    quantity: 1,
                    total_count: 2,
                    customer_notify: false,
                    expire_by: Math.floor(Date.now() / 1000) + 1800,
                    notes: { purpose },
                });
                if (
                    !/^sub_[A-Za-z0-9]+$/.test(remote.id) ||
                    remote.status !== 'created' ||
                    remote.plan_id !== keys[plan] ||
                    remote.quantity !== 1
                )
                    throw unavailable();
                await tx.razorpaySandboxRun.create({
                    data: {
                        id: remote.id,
                        operatorId,
                        plan,
                        planId: keys[plan],
                        status: 'created',
                        nextCheck: new Date(Date.now() + 60000),
                    },
                });
                return { keyId: keys.keyId, subscriptionId: remote.id, plan };
            },
            { timeout: 15000 },
        );
    }

    async check(operatorId: string, id: string) {
        const row = await this.db.razorpaySandboxRun.findFirst({
            where: { operatorId, id },
            select: { ...view, planId: true },
        });
        if (!row || !/^sub_[A-Za-z0-9]+$/.test(id)) throw new NotFoundException('Unknown simulation.');
        if (!row.nextCheck) return { status: row.status, paid: row.paid };
        const cfg = await this.db.razorpaySandboxConfig.findUnique({ where: { id: purpose } });
        if (!cfg) throw unavailable();
        const keys = this.open(cfg.sealed);
        const sub = await this.call<Sub>(keys, 'subscriptions/' + id);
        if (sub.id !== id || sub.plan_id !== row.planId || sub.notes?.purpose !== purpose || sub.quantity !== 1)
            throw unavailable();
        // Never infer payment from a browser callback, authorisation alone, or a dashboard toggle.
        const paid = row.paid || Number(sub.paid_count) > 0;
        const terminal = (status: string) => ['cancelled', 'expired', 'completed'].includes(status);
        let status = sub.status;
        if (
            !terminal(status) &&
            (paid ||
                (['authenticated', 'active', 'pending', 'halted', 'paused'].includes(status) &&
                    Date.now() - row.createdAt.valueOf() > 1800000))
        ) {
            try {
                const end = await this.call<Sub>(keys, 'subscriptions/' + id + '/cancel', {
                    cancel_at_cycle_end: false,
                });
                if (end?.id === id && terminal(end.status)) status = end.status;
            } catch {
                /* A later read retries cleanup or observes a completed cancellation. */
            }
        }
        const result = await this.db.razorpaySandboxRun.updateMany({
            where: { id, operatorId, nextCheck: row.nextCheck, paid: row.paid },
            data: {
                status,
                paid,
                nextCheck: terminal(status) ? null : new Date(Date.now() + 120000),
            },
        });
        if (!result.count) throw new ConflictException('Simulation updated. Refresh the result.');
        return { status, paid };
    }

    @Cron('35 */2 * * * *')
    async cleanup() {
        const due = await this.db.razorpaySandboxRun.findMany({
            where: { nextCheck: { lte: new Date() } },
            orderBy: { nextCheck: 'asc' },
            take: 10,
        });
        for (const row of due) {
            try {
                await this.check(row.operatorId, row.id);
            } catch {
                await this.db.razorpaySandboxRun.updateMany({
                    where: { id: row.id, nextCheck: row.nextCheck },
                    data: { nextCheck: new Date(Date.now() + 15 * 60000) },
                });
            }
        }
    }
}
