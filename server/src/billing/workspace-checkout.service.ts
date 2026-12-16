import { requiresActivation, parseOnboardingData } from '../organization/onboarding-data';
import {
    BadRequestException,
    ConflictException,
    ForbiddenException,
    Injectable,
    Logger,
    ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { BillingPlan, SubscriptionStatus as Status, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { GST_PERCENT, pricingPlan } from './pricing';
import { razorpayPlanId } from './razorpay-plans';
import { RazorpayService, RazorpaySubscription } from './razorpay.service';

const terminal = new Set<Status>([Status.CANCELLED, Status.EXPIRED, Status.COMPLETED]);

// Hosted authorisation is a separate production route. It never attests that
// the app origin was approved or returns the embedded Checkout credentials.
function usesHostedCheckout(config: ConfigService) {
    return config.get('NODE_ENV') === 'production' &&
        config.get('SUBSCRIPTION_CHECKOUT') === 'auto' &&
        config.get('RAZORPAY_HOSTED_CHECKOUT') === 'true';
}

export function hostedSubscriptionUrl(value: unknown) {
    if (typeof value !== 'string' || !/^https:\/\/rzp\.io\/(?:rzp|i|l)\/[A-Za-z0-9_-]{3,128}$/.test(value)) {
        throw new ServiceUnavailableException('No valid Razorpay subscription link. Check the existing subscription before trying again.');
    }
    return value;
}

export function checkoutMode(config: ConfigService) {
    const flag = config.get<string>('SUBSCRIPTION_CHECKOUT');
    const production = config.get('NODE_ENV') === 'production';
    const approved = config.get('RAZORPAY_APPROVED_HOST') === 'app.collabo.store';
    // The host is an operator attestation after merchant review. Dashboard mode is not an activation signal.
    const hosted = usesHostedCheckout(config);
    const mode = hosted || ((!flag || flag === 'auto') && production && approved) ? 'live' : flag;
    if (mode === 'live' && production && !approved && !hosted) return null;
    if (mode === 'test' && config.get('NODE_ENV') === 'production') return null;
    if (mode !== 'live' && mode !== 'test') return null;
    if (
        !config.get<string>('RAZORPAY_KEY_ID')?.startsWith('rzp_' + mode + '_') ||
        !config.get('RAZORPAY_KEY_SECRET') ||
        !config.get('RAZORPAY_WEBHOOK_SECRET')
    )
        return null;
    if (mode === 'live' && config.get('billing.razorpayApiBase') !== 'https://api.razorpay.com') return null;
    return mode;
}

export function monthlyPriceOK(remote: Awaited<ReturnType<RazorpayService['fetchMonthlyPlan']>>, id: string, plan: BillingPlan) {
    const price = pricingPlan(plan).price?.INR;
    return !!price && remote?.id === id && remote.period === 'monthly' && remote.interval === 1 &&
        remote.item?.currency === 'INR' && remote.item.amount === Math.round(price * (100 + GST_PERCENT));
}

// Coalesce concurrent customer requests. On gateway errors show requests and retry on the next interval.
const checks = new WeakMap<RazorpayService, { until: number; basic: string; growth: string; valid: Promise<boolean> }>();
export async function checkoutReadiness(config: ConfigService, gateway?: RazorpayService) {
    const mode = checkoutMode(config);
    const basic = razorpayPlanId(config, 'BASIC', 'INR');
    const growth = razorpayPlanId(config, 'GROWTH', 'INR');
    const flags = {
        hosted: usesHostedCheckout(config),
        host: config.get('RAZORPAY_APPROVED_HOST') === 'app.collabo.store',
        credentials: !!config.get<string>('RAZORPAY_KEY_ID')?.startsWith('rzp_live_') &&
            !!config.get('RAZORPAY_KEY_SECRET') && config.get('billing.razorpayApiBase') === 'https://api.razorpay.com',
        webhook: !!config.get('RAZORPAY_WEBHOOK_SECRET'),
        planIds: !!basic && !!growth && basic !== growth,
        paused: ['off','test'].includes(config.get<string>('SUBSCRIPTION_CHECKOUT') ?? ''),
        prices: false,
    };
    if (mode === 'test' && (basic || growth)) return { mode, flags } as const;
    if (mode !== 'live' || !gateway?.isConfigured() || !basic || !growth || !flags.planIds) return { mode: null, flags };
    let current = checks.get(gateway);
    if (!current || current.until <= Date.now() || current.basic !== basic || current.growth !== growth) {
        const valid = Promise.all([gateway.fetchMonthlyPlan(basic), gateway.fetchMonthlyPlan(growth)])
            .then(([a,b]) => monthlyPriceOK(a,basic,'BASIC') && monthlyPriceOK(b,growth,'GROWTH'))
            .catch(() => false);
        current = { until: Date.now() + 60000, basic, growth, valid };
        checks.set(gateway, current);
    }
    flags.prices = await current.valid;
    return { mode: flags.prices ? mode : null, flags } as const;
}

export function currentStatus(sub: RazorpaySubscription): Status {
    const status = Status[sub.status.toUpperCase() as keyof typeof Status];
    if (!status) throw new ServiceUnavailableException('Unknown subscription status. Please check again.');
    // Authorising a mandate is not the first successful billing cycle.
    if (status === Status.ACTIVE && !(Number(sub.paid_count) > 0)) return Status.AUTHENTICATED;
    return status;
}

type Confirmation = { paymentId: string; signature: string; subscriptionId: string };
const select = {
    onboardingData: true,
    billingPlan: true,
    billingProvider: true,
    billingCurrency: true,
    subscriptionStatus: true,
    externalSubscriptionId: true,
    subscriptionCheckAt: true,
    deletedAt: true,
} as const;

@Injectable()
export class WorkspaceCheckoutService {
    private readonly logger = new Logger(WorkspaceCheckoutService.name);
    constructor(
        private readonly db: PrismaService,
        private readonly gateway: RazorpayService,
        private readonly config: ConfigService,
    ) {}

    private async locked<T>(
        orgId: string,
        fn: (tx: Prisma.TransactionClient, org: Prisma.OrganizationGetPayload<{ select: typeof select }>) => Promise<T>,
    ) {
        // Serialize owner clicks, callbacks, notification retries and scheduled refreshes per workspace.
        return this.db.$transaction(
            async (tx) => {
                await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${orgId} FOR UPDATE`;
                const org = await tx.organization.findUniqueOrThrow({ where: { id: orgId }, select });
                if (org.deletedAt) throw new ForbiddenException('Workspace is closed.');
                return fn(tx, org);
            },
            { timeout: 35000, maxWait: 5000 },
        );
    }

    // The binding is written under the same workspace lock as the subscription.
    // Never reassign a payment to another workspace or between gateway modes.
    private async track(tx: Prisma.TransactionClient, orgId: string, plan: BillingPlan,
        sub: RazorpaySubscription, status: Status) {
        const key = this.gateway.getKeyId();
        const mode = key?.startsWith('rzp_live_') ? 'live' : key?.startsWith('rzp_test_') ? 'test' : null;
        if (!mode || (mode === 'test' && this.config.get('NODE_ENV') === 'production')) {
            throw new ServiceUnavailableException('Invalid billing environment');
        }
        const data = {
            status, paidCycles: sub.paid_count ?? 0,
            nextCharge: !terminal.has(status) && sub.charge_at ? new Date(sub.charge_at * 1000) : null,
            syncAt: new Date(),
        };
        const row = await tx.billingContract.upsert({
            where: { id: sub.id },
            create: { ...data, id: sub.id, planId: sub.plan_id, organizationId: orgId, plan, mode },
            update: data,
        });
        if (row.mode !== mode || row.organizationId !== orgId || row.planId !== sub.plan_id || row.plan !== plan) {
            throw new ConflictException('Subscription binding changed.');
        }
        if (mode === 'live' && status === Status.ACTIVE) {
            await tx.subscriptionRequest.updateMany({
                where: { organizationId: orgId, status: { in: ['NEW','CONTACTED'] } },
                data: { status: 'CONVERTED', revision: { increment: 1 } },
            });
        }
    }

    async start(orgId: string, plan: BillingPlan) {
        const { mode, flags } = await checkoutReadiness(this.config, this.gateway);
        const planId = razorpayPlanId(this.config, plan, 'INR');
        const price = pricingPlan(plan).price?.INR;
        if (!['BASIC', 'GROWTH'].includes(plan) || !mode || !planId || !price || !this.gateway.isConfigured()) {
            throw new ServiceUnavailableException('This subscription is not available yet.');
        }
        const remote = await this.gateway.fetchMonthlyPlan(planId);
        const amount = Math.round(price * (100 + GST_PERCENT));
        if (!monthlyPriceOK(remote, planId, plan)) {
            throw new ConflictException('The billing plan and the checkout price differ. Please contact support.');
        }
        const result = await this.locked(orgId, async (tx, org) => {
            if (requiresActivation(org.onboardingData)) {
                const { completedSteps } = parseOnboardingData(org.onboardingData);
                if (!completedSteps.includes('organization') || !completedSteps.includes('business')) {
                    throw new ConflictException('Save your store and business profile before checkout.');
                }
            }
            if (
                org.billingProvider === 'MANUAL' ||
                org.billingPlan === 'ADVANCE' ||
                (org.billingCurrency && org.billingCurrency !== 'INR') ||
                (!org.externalSubscriptionId && org.subscriptionStatus && !terminal.has(org.subscriptionStatus))
            ) {
                throw new ConflictException('Contact your account manager about this plan.');
            }
            if (org.externalSubscriptionId && (!org.subscriptionStatus || !terminal.has(org.subscriptionStatus))) {
                if (!org.subscriptionCheckAt || org.billingPlan !== plan || org.billingCurrency !== 'INR') {
                    throw new ConflictException('This workspace already has a subscription or an unfinished checkout.');
                }
                return this.check(tx, orgId, org.externalSubscriptionId, org.billingPlan);
            }
            const sub = await this.gateway.createWorkspaceSubscription(planId, orgId);
            if (!sub.id || sub.plan_id !== planId || sub.status !== 'created' || sub.quantity !== 1) {
                throw new ServiceUnavailableException('Subscription could not be confirmed.');
            }
            await tx.organization.update({
                where: { id: orgId },
                data: {
                    billingProvider: 'RAZORPAY',
                    billingPlan: plan,
                    billingInterval: 'MONTHLY',
                    billingCurrency: 'INR',
                    externalSubscriptionId: sub.id,
                    externalCustomerId: null,
                    subscriptionStatus: Status.CREATED,
                    currentPeriodEnd: null,
                    subscriptionPaidAt: null,
                    subscriptionCheckAt: new Date(Date.now() + 300000),
                },
            });
            await this.track(tx, orgId, plan, sub, Status.CREATED);
            return { subscriptionId: sub.id, status: Status.CREATED, shortUrl: sub.short_url };
        });
        // Commit the workspace binding even if Razorpay temporarily omits the
        // link. A retry must resume the same subscription, never create another.
        const { subscriptionId, status } = result;
        if (flags.hosted) {
            const hostedUrl = status === Status.CREATED ? hostedSubscriptionUrl(result.shortUrl) : null;
            return { subscriptionId, status, mode, amount, hostedUrl, razorpayKeyId: null };
        }
        return { subscriptionId, status, mode, amount, razorpayKeyId: this.gateway.getKeyId() };
    }

    private async check(tx: Prisma.TransactionClient, orgId: string, id: string, plan: BillingPlan) {
        const sub = await this.gateway.fetchSubscription(id);
        if (sub.id !== id || sub.plan_id !== razorpayPlanId(this.config, plan, 'INR') || sub.quantity !== 1) {
            throw new ConflictException('Subscription details do not match this workspace.');
        }
        const status = currentStatus(sub);
        await this.track(tx, orgId, plan, sub, status);
        // Monthly counters have no day-level breakdown. Start charging extras
        // only for full months after the first confirmed payment.
        if (status === Status.ACTIVE) {
            await tx.organization.updateMany({
                where: { id: orgId, subscriptionPaidAt: null },
                data: { subscriptionPaidAt: new Date() },
            });
        }
        const nextDelay = status === Status.ACTIVE ? 12 * 3600000 : 5 * 60000;
        await tx.organization.update({
            where: { id: orgId },
            data: {
                subscriptionStatus: status,
                subscriptionCheckAt: terminal.has(status) ? null : new Date(Date.now() + nextDelay),
                ...(sub.customer_id ? { externalCustomerId: sub.customer_id } : {}),
                currentPeriodEnd: sub.current_end ? new Date(sub.current_end * 1000) : null,
            },
        });
        return { subscriptionId: id, status, shortUrl: sub.short_url };
    }

    async refresh(orgId: string, confirmation?: Confirmation, expectedId?: string) {
        return this.locked(orgId, async (tx, org) => {
            const id = org.externalSubscriptionId;
            if (!id && confirmation) throw new BadRequestException('No checkout to confirm.');
            if (!id || (expectedId && expectedId !== id)) return null;
            if (
                confirmation &&
                (confirmation.subscriptionId !== id ||
                    !this.gateway.validCheckout(confirmation.paymentId, id, confirmation.signature))
            ) {
                throw new BadRequestException('Payment confirmation could not be verified.');
            }
            if (!org.subscriptionCheckAt || (org.subscriptionStatus && terminal.has(org.subscriptionStatus)))
                return org.subscriptionStatus;
            return (await this.check(tx, orgId, id, org.billingPlan)).status;
        });
    }

    // A webhook is a wake-up signal. Read today's state under the same lock even for delayed notifications.
    async receive(id: string): Promise<boolean> {
        const org = await this.db.organization.findUnique({
            where: { externalSubscriptionId: id },
            select: { id: true, subscriptionCheckAt: true, subscriptionStatus: true, deletedAt: true },
        });
        if (!org) return false;
        if (org.deletedAt || (org.subscriptionStatus && terminal.has(org.subscriptionStatus))) {
            await this.db.billingContract.updateMany({ where: { id }, data: { syncAt: new Date() } });
            return true;
        }
        if (!org.subscriptionCheckAt) return false;
        await this.refresh(org.id, undefined, id);
        return true;
    }

    @Cron('0 * * * * *')
    async reconcile() {
        if (!this.gateway.isConfigured()) return;
        const now = new Date();
        const due = await this.db.organization.findMany({
            where: {
                subscriptionCheckAt: { lte: now },
                deletedAt: null,
                externalSubscriptionId: { not: null },
                subscriptionStatus: { notIn: [...terminal] },
            },
            orderBy: [{ subscriptionCheckAt: 'asc' }, { id: 'asc' }],
            take: 100,
            select: { id: true, subscriptionCheckAt: true, externalSubscriptionId: true },
        });
        for (let i = 0; i < due.length; i += 4) {
            await Promise.all(
                due.slice(i, i + 4).map(async (org) => {
                    if (!org.externalSubscriptionId) return;
                    try {
                        const claim = await this.db.organization.updateMany({
                            where: {
                                id: org.id,
                                subscriptionCheckAt: org.subscriptionCheckAt,
                                externalSubscriptionId: org.externalSubscriptionId,
                            },
                            data: { subscriptionCheckAt: new Date(Date.now() + 3 * 60000) },
                        });
                        if (!claim.count) return;
                        await this.refresh(org.id, undefined, org.externalSubscriptionId);
                    } catch {
                        this.logger.warn('Subscription check deferred for workspace ' + org.id);
                    }
                }),
            );
        }
    }
}
