import {
    BadRequestException,
    ConflictException,
    ForbiddenException,
    Injectable,
    Logger,
    NotFoundException,
    ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
    BillingInterval,
    BillingPlan,
    FreePlanGrantStatus,
    PlanChangeStatus,
    Prisma,
    SubscriptionStatus,
} from '@prisma/client';

import { normalizeEmail } from '../common/utils/email.util';
import { PrismaService } from '../prisma/prisma.service';
import { CreateFreePlanGrantDto } from './dto/create-free-plan-grant.dto';
import { resolveEntitlements, UNPAID_SUBSCRIPTION_STATUSES } from './entitlements';
import { BILLING_CURRENCIES, BillingCurrency, GST_PERCENT, PLANS, pricingPlan } from './pricing';
import { RazorpayService } from './razorpay.service';
import { razorpayPlanId } from './razorpay-plans';
import { UsageBillingService } from './usage-billing.service';
import { VerifyOnboardingCheckoutDto } from './dto/verify-onboarding-checkout.dto';

/**
 * Razorpay event payload subset we care about. The actual Razorpay payload has
 * many more fields; we only narrow what we read.
 */
interface RazorpayWebhookPayload {
    subscription?: {
        entity?: {
            id: string;
            status: string;
            current_end: number | null;
            customer_id?: string | null;
        };
    };
    /**
     * `invoice.paid` event — fired when a subscription period is paid. This is
     * the most reliable signal that a subscription is ACTIVE for the current
     * period. The invoice entity references both the subscription_id and the
     * customer_id Razorpay assigned during checkout.
     */
    invoice?: {
        entity?: {
            id: string;
            subscription_id?: string | null;
            customer_id?: string | null;
            status: string;
            // Razorpay sets these on subscription invoices:
            line_items?: Array<{
                period_end?: number | null;
            }>;
        };
    };
    payment?: {
        entity?: {
            id: string;
            error_description?: string;
        };
    };
    /** `payment_link.paid`: a usage bill sent as a payment link was paid. */
    payment_link?: {
        entity?: {
            id: string;
            status: string;
        };
    };
}

/** Subscriptions Razorpay will not charge again. */
const ENDED_SUBSCRIPTION: SubscriptionStatus[] = [
    SubscriptionStatus.CANCELLED,
    SubscriptionStatus.COMPLETED,
    SubscriptionStatus.EXPIRED,
];

/** Paid for: charged, or the mandate is authorised. */
const PAID_SUBSCRIPTION_STATUSES: SubscriptionStatus[] = [
    SubscriptionStatus.ACTIVE,
    SubscriptionStatus.AUTHENTICATED,
];

/** The plans with what each includes, from the same catalogue the server enforces. Built once: both are fixed per deploy. */
const PLANS_WITH_ENTITLEMENTS = PLANS.map((planPricing) => {
    const { features, limits } = resolveEntitlements(planPricing.id, true, null);
    return { ...planPricing, features, limits };
});

/** The same day `months` later, or the last day of that month when it is shorter (31 Aug + 6 → 28 Feb). */
function addMonths(startDate: Date, monthCount: number): Date {
    const shiftedDate = new Date(startDate);
    shiftedDate.setMonth(shiftedDate.getMonth() + monthCount);
    // The day rolled into the next month (31 → 3): step back to the last day of the intended month.
    const dayOverflowed = shiftedDate.getDate() !== startDate.getDate();
    if (dayOverflowed) shiftedDate.setDate(0);
    return shiftedDate;
}

/**
 * Orchestrates the onboarding payment flow.
 *
 *   1. Client calls POST /billing/onboarding-checkout
 *      → we create a Razorpay Subscription (no pre-created Customer; the
 *        customer is captured automatically when the user pays in the modal)
 *      → store pending state on User
 *      → return { subscriptionId } so the client can mount Checkout.js
 *
 *   2. User completes payment in the modal
 *      → Razorpay webhook fires `subscription.activated`
 *      → handleWebhookEvent flips pendingSubscriptionStatus = ACTIVE and
 *        captures the customer_id Razorpay assigned during checkout
 *
 *   3. Client polls GET /billing/pending-status, sees ACTIVE, advances to
 *      account-type → POST /organizations(/personal)
 *
 *   4. Inside the org-create $transaction, applyPendingSubscriptionToOrg copies
 *      User.pending_* → Organization.* and clears the pending fields. If status
 *      is not ACTIVE/AUTHENTICATED, throws 403.
 */
@Injectable()
export class BillingService {
    private readonly logger = new Logger(BillingService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly razorpay: RazorpayService,
        private readonly config: ConfigService,
        private readonly usageBilling: UsageBillingService,
    ) { }

    /** The price list, and which plans can be bought in which currency. */
    plans() {
        return {
            plans: PLANS_WITH_ENTITLEMENTS,
            gstPercent: GST_PERCENT,
            checkout: Object.fromEntries(
                PLANS.filter((p) => p.selfServe).map((p) => [p.id, BILLING_CURRENCIES.filter((c) => razorpayPlanId(this.config, p.id, c))]),
            ),
            salesEmail: this.config.get<string>('billing.salesEmail') ?? null,
        };
    }


    /** Whether a workspace needs a paid subscription (BILLING_REQUIRED). */
    isSubscriptionRequired(): boolean {
        return this.config.get<boolean>('billing.required') === true;
    }

    /**
     * Razorpay errors are plain objects (not Error instances), so without this
     * helper they get logged as `[object Object]`. Pulls the human-readable
     * description out of the SDK error and re-throws as a 400 with the real
     * message, while logging the full payload server-side for debugging.
     */
    private rethrowRazorpay(operation: string, err: unknown): never {
        const detail = this.extractRazorpayError(err);
        this.logger.error(
            `Razorpay ${operation} failed: ${JSON.stringify(err, null, 2)}`,
        );
        throw new BadRequestException(
            detail ?? `Razorpay ${operation} failed. Check server logs.`,
        );
    }

    private extractRazorpayError(err: unknown): string | null {
        if (!err || typeof err !== 'object') return null;
        const e = err as Record<string, unknown>;
        // Shape 1: { statusCode, error: { description, code, ... } }
        if (e.error && typeof e.error === 'object') {
            const inner = e.error as Record<string, unknown>;
            if (typeof inner.description === 'string') return inner.description;
        }
        // Shape 2: { message: '...' } (HttpException already)
        if (typeof e.message === 'string') return e.message;
        return null;
    }

    /**
     * Creates a Razorpay Subscription and persists pending state on the User.
     *
     * Note: we do NOT pre-create a Razorpay Customer. The Razorpay Subscriptions
     * API doesn't accept `customer_id` in the standard checkout flow — the
     * customer is captured automatically when the user pays in the modal. We
     * pass the user's email via `notify_info` to pre-fill the modal.
     *
     * `pendingExternalCustomerId` is populated later from the
     * `subscription.activated` webhook (Razorpay tells us the customer_id once
     * the customer pays).
     */
    async startOnboardingCheckout(
        userId: string,
        plan: BillingPlan,
        interval: BillingInterval,
        currency: BillingCurrency,
    ) {
        const user = await this.prisma.user.findUniqueOrThrow({
            where: { id: userId },
        });

        // Free months: the grant decides the plan, whatever the browser sent.
        const freePlanGrant = await this.findPendingFreePlanGrant(user.email);
        if (freePlanGrant) plan = freePlanGrant.plan;

        const pricing = pricingPlan(plan);
        if (!pricing.selfServe) {
            throw new BadRequestException(`${pricing.name} is set up with the Collabo team. Talk to us to start it.`);
        }
        if (interval !== BillingInterval.MONTHLY) {
            throw new BadRequestException('Plans are billed monthly.');
        }
        const planId = razorpayPlanId(this.config, plan, currency);
        if (!planId) {
            throw new BadRequestException(`The ${pricing.name} plan cannot be bought in ${currency} yet.`);
        }

        // One checkout at a time, so nobody ends up on two subscriptions.
        const pendingSubscriptionId = user.pendingExternalSubscriptionId;
        if (pendingSubscriptionId) {
            // Read from Razorpay: a payment made a moment ago may not be recorded here yet.
            let liveStatus: SubscriptionStatus;
            try {
                const pendingSubscription = await this.razorpay.fetchSubscription(pendingSubscriptionId);
                liveStatus = this.mapRazorpayStatus(pendingSubscription.status);
            } catch (err) {
                this.rethrowRazorpay('subscription lookup', err);
            }
            if (PAID_SUBSCRIPTION_STATUSES.includes(liveStatus)) {
                await this.prisma.user.update({ where: { id: userId }, data: { pendingSubscriptionStatus: liveStatus } });
                throw new ConflictException('You have already subscribed. Continue setting up your workspace.');
            }
            if (liveStatus === SubscriptionStatus.CREATED) {
                // With free months, only a checkout that was started with them is reused:
                // one opened before the grant existed would charge straight away.
                const isSameCheckout =
                    user.pendingBillingPlan === plan &&
                    user.pendingBillingCurrency === currency &&
                    (!freePlanGrant || freePlanGrant.trialEndsAt !== null);
                if (isSameCheckout) {
                    return { subscriptionId: pendingSubscriptionId, razorpayKeyId: this.razorpay.getKeyId(), currency };
                }
                // A different plan was picked: drop the unpaid one. It can never
                // charge, so a failed cancel is logged and does not stop the user.
                await this.razorpay.cancelSubscription(pendingSubscriptionId).catch((err) =>
                    this.logger.warn(`Unpaid subscription ${pendingSubscriptionId} not cancelled: ${this.extractRazorpayError(err) ?? err}`),
                );
            }
        }

        this.logger.log(
            `Creating subscription: planId=${planId} userEmail=${user.email} currency=${currency}`,
        );

        // Free months: Razorpay makes the first charge on this date, not today.
        const trialEndsAt = freePlanGrant ? addMonths(new Date(), freePlanGrant.freeMonths) : null;

        let subscription: Awaited<
            ReturnType<typeof this.razorpay.createSubscription>
        >;
        try {
            subscription = await this.razorpay.createSubscription({
                planId,
                ...(trialEndsAt ? { startAt: trialEndsAt } : {}),
                notifyEmail: user.email,
                notes: { userId, plan, interval, currency },
            });
        } catch (err) {
            this.rethrowRazorpay('subscription creation', err);
        }

        // One transaction, so the pending subscription and the grant's start date cannot disagree.
        await this.prisma.$transaction([
            this.prisma.user.update({
                where: { id: userId },
                data: {
                    pendingBillingPlan: plan,
                    pendingBillingInterval: interval,
                    pendingBillingCurrency: currency,
                    pendingExternalSubscriptionId: subscription.id,
                    pendingSubscriptionStatus: SubscriptionStatus.CREATED,
                    pendingCurrentPeriodEnd: null,
                    // pendingExternalCustomerId will be populated from the webhook
                    // payload (subscription.activated.entity.customer_id).
                },
            }),
            ...(freePlanGrant
                ? [this.prisma.freePlanGrant.update({ where: { id: freePlanGrant.id }, data: { trialEndsAt } })]
                : []),
        ]);

        return {
            subscriptionId: subscription.id,
            razorpayKeyId: this.razorpay.getKeyId(),
            currency,
        };
    }

    /** Polled by the client after the Razorpay modal closes. */
    async getPendingStatus(userId: string) {
        const user = await this.prisma.user.findUniqueOrThrow({
            where: { id: userId },
            select: {
                pendingSubscriptionStatus: true,
                pendingBillingPlan: true,
                pendingBillingInterval: true,
                pendingExternalSubscriptionId: true,
            },
        });

        return {
            status: user.pendingSubscriptionStatus,
            plan: user.pendingBillingPlan,
            interval: user.pendingBillingInterval,
            subscriptionId: user.pendingExternalSubscriptionId,
        };
    }

    private findPendingFreePlanGrant(customerEmail: string) {
        return this.prisma.freePlanGrant.findFirst({
            where: { email: normalizeEmail(customerEmail), status: FreePlanGrantStatus.PENDING },
        });
    }

    /** What the Plan step offers this user: their free months, if any were granted. */
    async getOnboardingPlan(userId: string) {
        const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
        const freePlanGrant = await this.findPendingFreePlanGrant(user.email);
        if (!freePlanGrant) return { freePlan: null };
        return {
            freePlan: {
                plan: freePlanGrant.plan,
                freeMonths: freePlanGrant.freeMonths,
                firstChargeAt: freePlanGrant.trialEndsAt ?? addMonths(new Date(), freePlanGrant.freeMonths),
            },
        };
    }

    listFreePlanGrants() {
        return this.prisma.freePlanGrant.findMany({ orderBy: { createdAt: 'desc' }, take: 200 });
    }

    async createFreePlanGrant(adminUserId: string, dto: CreateFreePlanGrantDto) {
        const customerEmail = normalizeEmail(dto.email);
        const existingPendingGrant = await this.findPendingFreePlanGrant(customerEmail);
        if (existingPendingGrant) {
            throw new ConflictException('This email already has free months waiting. Revoke that grant first.');
        }
        return this.prisma.freePlanGrant.create({
            data: { email: customerEmail, plan: dto.plan, freeMonths: dto.freeMonths, note: dto.note, createdById: adminUserId },
        });
    }

    async revokeFreePlanGrant(grantId: string) {
        const freePlanGrant = await this.prisma.freePlanGrant.findFirst({
            where: { id: grantId, status: FreePlanGrantStatus.PENDING },
        });
        if (!freePlanGrant) throw new BadRequestException('There is no open grant with that id.');

        // Once the customer has authorised a subscription on these terms, Razorpay
        // holds the start date: taking the grant back would not change the charge.
        const subscribedCustomerCount = await this.prisma.user.count({
            where: { email: freePlanGrant.email, pendingSubscriptionStatus: { in: PAID_SUBSCRIPTION_STATUSES } },
        });
        if (subscribedCustomerCount > 0) {
            throw new ConflictException('The customer has already subscribed with these free months.');
        }

        await this.prisma.freePlanGrant.update({
            where: { id: grantId },
            data: { status: FreePlanGrantStatus.REVOKED },
        });
        return { revoked: true };
    }

    /**
     * Confirms a checkout as soon as the browser reports it, without waiting for
     * the webhook (which cannot reach localhost). The signature proves the result
     * is Razorpay's; the status is then read from Razorpay, never from the browser.
     */
    async verifyOnboardingCheckout(userId: string, dto: VerifyOnboardingCheckoutDto) {
        const user = await this.prisma.user.findUniqueOrThrow({
            where: { id: userId },
            select: { pendingExternalSubscriptionId: true },
        });
        if (user.pendingExternalSubscriptionId !== dto.razorpay_subscription_id) {
            throw new BadRequestException('This payment does not belong to your current checkout.');
        }
        if (!this.razorpay.verifyCheckoutSignature(dto.razorpay_payment_id, dto.razorpay_subscription_id, dto.razorpay_signature)) {
            throw new BadRequestException('The payment could not be verified.');
        }

        let subscription: Awaited<ReturnType<typeof this.razorpay.fetchSubscription>>;
        try {
            subscription = await this.razorpay.fetchSubscription(dto.razorpay_subscription_id);
        } catch (err) {
            this.rethrowRazorpay('subscription lookup', err);
        }
        await this.upsertSubscriptionStatus(
            subscription.id,
            this.mapRazorpayStatus(subscription.status),
            subscription.current_end,
            subscription.customer_id ?? null,
        );

        return this.getPendingStatus(userId);
    }

    /**
     * Atomic helper called from inside OrganizationService.create() and
     * createPersonal()'s `$transaction`. Copies User.pending_* → Organization
     * billing fields, clears the pending fields. Throws if no ACTIVE/AUTHENTICATED
     * subscription — this is the server-side hard gate that prevents an org from
     * being created without payment. The plan is the one paid for, whatever
     * the create request said.
     */
    async applyPendingSubscriptionToOrg(
        tx: Prisma.TransactionClient,
        userId: string,
        orgId: string,
    ): Promise<void> {
        const user = await tx.user.findUniqueOrThrow({
            where: { id: userId },
            select: {
                email: true,
                isSuperAdmin: true,
                pendingBillingPlan: true,
                pendingBillingInterval: true,
                pendingBillingCurrency: true,
                pendingExternalCustomerId: true,
                pendingExternalSubscriptionId: true,
                pendingSubscriptionStatus: true,
                pendingCurrentPeriodEnd: true,
            },
        });

        const status = user.pendingSubscriptionStatus;

        if (!status || !PAID_SUBSCRIPTION_STATUSES.includes(status)) {
            if (this.isSubscriptionRequired() && !user.isSuperAdmin) {
                throw new ForbiddenException('Choose a plan and subscribe before creating a workspace.');
            }
            // Billing is off, or a super admin: created without a subscription.
            return;
        }

        // Free months the customer subscribed with are spent on this workspace.
        const freePlanGrant = await tx.freePlanGrant.findFirst({
            where: { email: user.email, status: FreePlanGrantStatus.PENDING, trialEndsAt: { not: null } },
        });

        await tx.organization.update({
            where: { id: orgId },
            data: {
                ...(user.pendingBillingPlan ? { billingPlan: user.pendingBillingPlan } : {}),
                ...(user.pendingBillingInterval ? { billingInterval: user.pendingBillingInterval } : {}),
                billingCurrency: user.pendingBillingCurrency,
                externalCustomerId: user.pendingExternalCustomerId,
                externalSubscriptionId: user.pendingExternalSubscriptionId,
                billingProvider: 'RAZORPAY',
                subscriptionStatus: status,
                currentPeriodEnd: user.pendingCurrentPeriodEnd,
                trialEndsAt: freePlanGrant?.trialEndsAt ?? null,
            },
        });

        await tx.user.update({
            where: { id: userId },
            data: {
                pendingBillingPlan: null,
                pendingBillingInterval: null,
                pendingBillingCurrency: null,
                pendingExternalCustomerId: null,
                pendingExternalSubscriptionId: null,
                pendingSubscriptionStatus: null,
                pendingCurrentPeriodEnd: null,
            },
        });

        if (freePlanGrant) {
            await tx.freePlanGrant.update({
                where: { id: freePlanGrant.id },
                data: { status: FreePlanGrantStatus.USED, usedByOrgId: orgId },
            });
        }
    }

    /**
     * Settings → Billing, for a workspace that has no subscription (made before
     * the paywall, or its subscription ended): puts the subscription its owner
     * just paid for on it. The checkout is the onboarding one, so the paid
     * subscription is waiting on the user until this call.
     */
    async subscribeWorkspace(userId: string, organizationId: string): Promise<{ plan: BillingPlan }> {
        const [owner, organization] = await Promise.all([
            this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { pendingSubscriptionStatus: true } }),
            this.prisma.organization.findUnique({
                where: { id: organizationId },
                select: { externalSubscriptionId: true, subscriptionStatus: true },
            }),
        ]);
        if (!organization) throw new NotFoundException('Workspace not found.');

        const currentSubscriptionStatus = organization.subscriptionStatus;
        const isCurrentSubscriptionUnpaid = !!currentSubscriptionStatus && UNPAID_SUBSCRIPTION_STATUSES.includes(currentSubscriptionStatus);
        if (organization.externalSubscriptionId && !isCurrentSubscriptionUnpaid) {
            throw new ConflictException('This workspace already has a subscription.');
        }
        const checkoutStatus = owner.pendingSubscriptionStatus;
        if (!checkoutStatus || !PAID_SUBSCRIPTION_STATUSES.includes(checkoutStatus)) {
            throw new ConflictException('Your payment is still being confirmed. This page will update shortly.');
        }

        // Razorpay gave up charging the old subscription but has not ended it:
        // end it, so it can never charge beside the new one.
        if (currentSubscriptionStatus === SubscriptionStatus.HALTED) {
            try {
                await this.cancelOrganizationSubscription(organizationId);
            } catch {
                throw new ServiceUnavailableException(
                    'Your old subscription could not be closed with Razorpay just now. Press Subscribe again in a few minutes: you will not be charged twice.',
                );
            }
        }

        const subscribedWorkspace = await this.prisma.$transaction(async (tx) => {
            await this.applyPendingSubscriptionToOrg(tx, userId, organizationId);
            return tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { billingPlan: true } });
        });
        this.logger.log(`Org ${organizationId} subscribed to ${subscribedWorkspace.billingPlan} by its owner ${userId}`);
        return { plan: subscribedWorkspace.billingPlan };
    }

    /**
     * End the Razorpay subscription of a workspace that is being deleted, so it
     * is not charged again. Throws when Razorpay cannot be asked, so the
     * deletion stops instead of leaving a deleted workspace on a live
     * subscription; the owner can try again.
     */
    async cancelOrganizationSubscription(orgId: string): Promise<void> {
        // A plan change in progress has a replacement subscription waiting to
        // start: it must not outlive the workspace. It has never charged.
        const openPlanChanges = await this.prisma.planChange.findMany({
            where: { organizationId: orgId, status: { in: [PlanChangeStatus.PENDING, PlanChangeStatus.SCHEDULED] } },
        });
        for (const planChange of openPlanChanges) {
            await this.razorpay.cancelSubscription(planChange.subscriptionId).catch((err) =>
                this.logger.warn(`Replacement ${planChange.subscriptionId} of org ${orgId} not cancelled: ${this.extractRazorpayError(err) ?? err}`),
            );
            await this.prisma.planChange.update({ where: { id: planChange.id }, data: { status: PlanChangeStatus.CANCELLED } });
        }

        const org = await this.prisma.organization.findUnique({
            where: { id: orgId },
            select: { externalSubscriptionId: true, subscriptionStatus: true },
        });
        const subscriptionId = org?.externalSubscriptionId;
        if (!subscriptionId || (org.subscriptionStatus && ENDED_SUBSCRIPTION.includes(org.subscriptionStatus))) return;
        if (!this.razorpay.isConfigured()) {
            this.logger.error(`Org ${orgId} is being deleted with subscription ${subscriptionId}, but Razorpay is not configured to cancel it`);
            return;
        }
        try {
            const sub = await this.razorpay.fetchSubscription(subscriptionId);
            if (!ENDED_SUBSCRIPTION.includes(this.mapRazorpayStatus(sub.status))) {
                await this.razorpay.cancelSubscription(subscriptionId).catch(async (cancelError) => {
                    // Another request may have cancelled it in the same moment: fail only if it is still live.
                    const latestSubscription = await this.razorpay.fetchSubscription(subscriptionId);
                    if (!ENDED_SUBSCRIPTION.includes(this.mapRazorpayStatus(latestSubscription.status))) throw cancelError;
                });
            }
        } catch (err) {
            this.logger.error(`Cancelling subscription ${subscriptionId} of org ${orgId} failed: ${this.extractRazorpayError(err) ?? JSON.stringify(err)}`);
            throw new ServiceUnavailableException(
                'Your Collabo subscription could not be cancelled with Razorpay just now, so the workspace was not deleted. Try again in a few minutes.',
            );
        }
        await this.prisma.organization.update({
            where: { id: orgId },
            data: { subscriptionStatus: SubscriptionStatus.CANCELLED },
        });
    }

    /**
     * Collabo team only: ends a workspace's subscription now, so it is not
     * charged again. No refund is made for the days left. The workspace keeps
     * working: nothing gates access on payment yet.
     */
    async cancelSubscriptionAsAdmin(organizationId: string, adminUserId: string): Promise<{ cancelled: true }> {
        const organization = await this.prisma.organization.findUnique({
            where: { id: organizationId },
            select: { externalSubscriptionId: true, subscriptionStatus: true },
        });
        if (!organization) throw new NotFoundException('Workspace not found.');

        const subscriptionHasEnded = !!organization.subscriptionStatus && ENDED_SUBSCRIPTION.includes(organization.subscriptionStatus);
        if (!organization.externalSubscriptionId || subscriptionHasEnded) {
            throw new ConflictException('This workspace has no live subscription to cancel.');
        }
        // Without this check the shared cancel below would return quietly, having cancelled nothing.
        if (!this.razorpay.isConfigured()) {
            throw new ServiceUnavailableException('Razorpay is not configured on this server, so nothing was cancelled.');
        }

        try {
            await this.cancelOrganizationSubscription(organizationId);
        } catch {
            // The shared cancel words its error for a workspace being deleted.
            throw new ServiceUnavailableException('The subscription could not be cancelled with Razorpay just now. Try again in a few minutes.');
        }

        this.logger.log(`Subscription ${organization.externalSubscriptionId} of org ${organizationId} cancelled by super admin ${adminUserId}`);
        return { cancelled: true };
    }

    /** Idempotent webhook event handler. Safe to call with duplicate events. */
    async handleWebhookEvent(
        event: string,
        payload: RazorpayWebhookPayload,
    ): Promise<void> {
        this.logger.log(`Webhook: ${event}`);

        switch (event) {
            case 'subscription.activated':
            case 'subscription.authenticated':
            case 'subscription.charged':
            case 'subscription.halted':
            case 'subscription.cancelled':
            case 'subscription.completed':
            case 'subscription.pending': {
                const sub = payload.subscription?.entity;
                if (!sub) return;
                await this.upsertSubscriptionStatus(
                    sub.id,
                    this.mapRazorpayStatus(sub.status),
                    sub.current_end,
                    sub.customer_id ?? null,
                );
                break;
            }
            // `invoice.paid` is the most reliable "subscription is paid" signal
            // in Razorpay test mode (subscription.* events sometimes don't fire
            // for UPI test payments). The invoice carries subscription_id +
            // customer_id, so we can mark the subscription ACTIVE the same way.
            case 'invoice.paid': {
                const invoice = payload.invoice?.entity;
                const subId = invoice?.subscription_id;
                if (!invoice || !subId) {
                    this.logger.warn(
                        'invoice.paid received without subscription_id — ignoring (one-time invoice)',
                    );
                    return;
                }
                const periodEndUnix =
                    invoice.line_items?.[0]?.period_end ?? null;
                await this.upsertSubscriptionStatus(
                    subId,
                    SubscriptionStatus.ACTIVE,
                    periodEndUnix,
                    invoice.customer_id ?? null,
                );
                break;
            }
            case 'payment_link.paid': {
                const link = payload.payment_link?.entity;
                if (link) await this.usageBilling.onLinkPaid(link.id);
                break;
            }
            case 'payment.failed':
                this.logger.warn(
                    `Payment failed: ${payload.payment?.entity?.id} reason=${payload.payment?.entity?.error_description}`,
                );
                break;
            default:
                this.logger.debug(`Unhandled webhook event: ${event}`);
        }
    }

    private mapRazorpayStatus(raw: string): SubscriptionStatus {
        const map: Record<string, SubscriptionStatus> = {
            created: SubscriptionStatus.CREATED,
            authenticated: SubscriptionStatus.AUTHENTICATED,
            active: SubscriptionStatus.ACTIVE,
            paused: SubscriptionStatus.PAUSED,
            halted: SubscriptionStatus.HALTED,
            cancelled: SubscriptionStatus.CANCELLED,
            completed: SubscriptionStatus.COMPLETED,
            expired: SubscriptionStatus.EXPIRED,
        };
        return map[raw] ?? SubscriptionStatus.CREATED;
    }

    private async upsertSubscriptionStatus(
        razorpaySubId: string,
        status: SubscriptionStatus,
        currentEndUnix: number | null,
        customerId: string | null,
    ): Promise<void> {
        const periodEnd = currentEndUnix ? new Date(currentEndUnix * 1000) : null;

        // Pre-org-creation: subscription is on the User's pending fields.
        // Capture customer_id from Razorpay's payload (we didn't have it at
        // subscription-create time — only after the user pays in the modal).
        const userResult = await this.prisma.user.updateMany({
            where: { pendingExternalSubscriptionId: razorpaySubId },
            data: {
                pendingSubscriptionStatus: status,
                pendingCurrentPeriodEnd: periodEnd,
                ...(customerId ? { pendingExternalCustomerId: customerId } : {}),
            },
        });
        if (userResult.count > 0) {
            this.logger.log(
                `Updated pending sub ${razorpaySubId} on user → ${status}`,
            );
            return;
        }

        // Post-org-creation: subscription is on the Organization (renewals etc.)
        const isLiveStatus = !ENDED_SUBSCRIPTION.includes(status);
        const orgResult = await this.prisma.organization.updateMany({
            where: {
                externalSubscriptionId: razorpaySubId,
                // An ended subscription never comes back: a live status for it is a late event.
                ...(isLiveStatus
                    ? { OR: [{ subscriptionStatus: null }, { subscriptionStatus: { notIn: ENDED_SUBSCRIPTION } }] }
                    : {}),
            },
            data: {
                subscriptionStatus: status,
                currentPeriodEnd: periodEnd,
                ...(customerId ? { externalCustomerId: customerId } : {}),
            },
        });
        if (orgResult.count > 0) {
            this.logger.log(`Updated sub ${razorpaySubId} on org → ${status}`);
        } else {
            this.logger.warn(
                `Sub ${razorpaySubId} not updated to ${status}: not in DB (user or org), or already ended`,
            );
        }
    }
}
