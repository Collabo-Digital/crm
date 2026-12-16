import {
    ForbiddenException,
    Injectable,
    Logger,
    ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
    Prisma,
    SubscriptionStatus,
} from '@prisma/client';

import { checkoutReadiness } from './workspace-checkout.service';
import { PrismaService } from '../prisma/prisma.service';
import { BILLING_CURRENCIES, GST_PERCENT, PLANS } from './pricing';
import { RazorpayService } from './razorpay.service';
import { razorpayPlanId } from './razorpay-plans';
import { UsageBillingService } from './usage-billing.service';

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

/** Catalog, earlier onboarding purchases, existing subscriptions and usage callbacks. */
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
    async plans() {
        return {
            plans: PLANS,
            workspaceCheckout: (await checkoutReadiness(this.config, this.razorpay)).mode,
            gstPercent: GST_PERCENT,
            checkout: Object.fromEntries(
                PLANS.filter((p) => p.selfServe).map((p) => [p.id, BILLING_CURRENCIES.filter((c) => razorpayPlanId(this.config, p.id, c))]),
            ),
            salesEmail: this.config.get<string>('billing.salesEmail') ?? null,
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

    /** Attach an earlier onboarding purchase inside the org creation transaction. */
    async applyPendingSubscriptionToOrg(
        tx: Prisma.TransactionClient,
        userId: string,
        orgId: string,
    ): Promise<void> {
        const user = await tx.user.findUniqueOrThrow({
            where: { id: userId },
            select: {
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

        // New self-service workspaces start in setup. Only an older purchase has pending fields.
        if (!status) return;
        if (status !== SubscriptionStatus.ACTIVE) {
            throw new ForbiddenException(
                'Subscription payment required before creating an organization',
            );
        }

        // Legacy checkout ran before the workspace existed. Verify its first
        // debit too, so a returning owner never needs a second subscription.
        const id = user.pendingExternalSubscriptionId;
        if (!id) throw new ForbiddenException('Previous subscription reference is missing. Contact support.');
        const sub = await this.razorpay.fetchSubscription(id);
        if (sub.id !== id || sub.status !== 'active' || !(Number(sub.paid_count) > 0) ||
            (sub.current_end && sub.current_end * 1000 <= Date.now()) ||
            (this.config.get('NODE_ENV') === 'production' && !this.razorpay.getKeyId()?.startsWith('rzp_live_'))) {
            throw new ForbiddenException('Your earlier subscription payment has not been confirmed. Contact support before paying again.');
        }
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
                subscriptionPaidAt: new Date(),
                currentPeriodEnd: sub.current_end ? new Date(sub.current_end * 1000) : user.pendingCurrentPeriodEnd,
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
    }

    /**
     * End the Razorpay subscription of a workspace that is being deleted, so it
     * is not charged again. Throws when Razorpay cannot be asked, so the
     * deletion stops instead of leaving a deleted workspace on a live
     * subscription; the owner can try again.
     */
    async cancelOrganizationSubscription(orgId: string): Promise<void> {
        const org = await this.prisma.organization.findUnique({
            where: { id: orgId },
            select: { externalSubscriptionId: true, subscriptionStatus: true },
        });
        const subscriptionId = org?.externalSubscriptionId;
        if (!subscriptionId || (org.subscriptionStatus && ENDED_SUBSCRIPTION.includes(org.subscriptionStatus))) return;
        if (!this.razorpay.isConfigured()) {
            throw new ServiceUnavailableException('Billing is unavailable. Cancel the subscription before deleting this workspace.');
        }
        try {
            const sub = await this.razorpay.fetchSubscription(subscriptionId);
            if (!ENDED_SUBSCRIPTION.includes(this.mapRazorpayStatus(sub.status))) {
                await this.razorpay.cancelSubscription(subscriptionId);
            }
        } catch {
            this.logger.error('Workspace subscription cancellation failed for org ' + orgId);
            throw new ServiceUnavailableException(
                'Your Collabo subscription could not be cancelled with Razorpay just now, so the workspace was not deleted. Try again in a few minutes.',
            );
        }
        await this.prisma.$transaction([
            this.prisma.organization.update({
                where: { id: orgId, externalSubscriptionId: subscriptionId },
                data: { subscriptionStatus: SubscriptionStatus.CANCELLED, subscriptionCheckAt: null },
            }),
            this.prisma.billingContract.updateMany({
                where: { id: subscriptionId, organizationId: orgId },
                data: { status: SubscriptionStatus.CANCELLED, nextCharge: null, syncAt: new Date() },
            }),
        ]);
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
            case 'subscription.paused':
            case 'subscription.resumed':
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
            pending: SubscriptionStatus.PENDING,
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
        const orgResult = await this.prisma.organization.updateMany({
            where: {
                externalSubscriptionId: razorpaySubId,
                subscriptionCheckAt: null,
                OR: [{ subscriptionStatus: null }, { subscriptionStatus: { notIn: ENDED_SUBSCRIPTION } }],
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
                `Sub ${razorpaySubId} not found in DB (user or org)`,
            );
        }
    }
}
