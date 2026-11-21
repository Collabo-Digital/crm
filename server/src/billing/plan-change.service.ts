import { BadRequestException, ConflictException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { BillingPlan, PlanChange, PlanChangeKind, PlanChangeStatus, Prisma, SubscriptionStatus } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { VerifyOnboardingCheckoutDto } from './dto/verify-onboarding-checkout.dto';
import { EntitlementsService } from './entitlements.service';
import { BillingCurrency, periodOf, PLANS, pricingPlan, usageCharges } from './pricing';
import { RazorpayService } from './razorpay.service';
import { razorpayPlanId } from './razorpay-plans';
import { UsageService } from './usage.service';

/** A renewal must never land while a change is in checkout. */
const CHANGE_CUTOFF_MS = 24 * 60 * 60 * 1000;
/** How long the customer has to finish the checkout of a change. */
const CHECKOUT_WINDOW_MS = 60 * 60 * 1000;
/** ₹1, in paise: a smaller upgrade difference is not charged. */
const MIN_CHARGE_PAISE = 100;
/** Razorpay's words for a subscription the customer has authorised. */
const AUTHORISED_SUBSCRIPTION_STATUSES = ['authenticated', 'active'];
const OPEN_CHANGE_STATUSES: PlanChangeStatus[] = [PlanChangeStatus.PENDING, PlanChangeStatus.SCHEDULED];

const planRank = (plan: BillingPlan) => PLANS.findIndex((pricing) => pricing.id === plan);
const errorText = (err: unknown) => (err instanceof Error ? err.message : JSON.stringify(err));

/**
 * Upgrades and downgrades. Razorpay cannot change the plan of a running
 * subscription for Indian cards, UPI or e-mandate, so every change is a
 * replacement subscription that starts when the month already paid for ends,
 * while the current one is set to end on that day.
 *
 *   PENDING   checkout created (start)
 *   SCHEDULED authorised: the old subscription is ending (apply)
 *   APPLIED   the replacement is the workspace's subscription (takeOver)
 *
 * An upgrade charges the difference for the days left at checkout and moves
 * the workspace to the new plan at once; a downgrade moves it at takeover.
 */
@Injectable()
export class PlanChangeService {
    private readonly logger = new Logger(PlanChangeService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly razorpay: RazorpayService,
        private readonly config: ConfigService,
        private readonly usage: UsageService,
        private readonly entitlements: EntitlementsService,
    ) { }

    /** What a change would cost and when it would start. Throws when it is not allowed. */
    async preview(organizationId: string, toPlan: BillingPlan) {
        const organization = await this.prisma.organization.findUniqueOrThrow({
            where: { id: organizationId },
            select: { billingPlan: true, billingCurrency: true, externalSubscriptionId: true, subscriptionStatus: true, trialEndsAt: true },
        });
        const currentSubscriptionId = organization.externalSubscriptionId;
        if (!currentSubscriptionId || organization.subscriptionStatus !== SubscriptionStatus.ACTIVE) {
            throw new ConflictException('Your plan can be changed once your subscription is active.');
        }
        if (organization.trialEndsAt && organization.trialEndsAt > new Date()) {
            throw new ConflictException('Your plan cannot be changed during your free months. Talk to the Collabo team.');
        }
        const currency = (organization.billingCurrency ?? 'INR') as BillingCurrency;
        const targetRazorpayPlanId = razorpayPlanId(this.config, toPlan, currency);
        if (!pricingPlan(toPlan).selfServe || !targetRazorpayPlanId) {
            throw new BadRequestException(`The ${pricingPlan(toPlan).name} plan cannot be chosen here.`);
        }

        const scheduledChange = await this.prisma.planChange.findFirst({
            where: { organizationId, status: PlanChangeStatus.SCHEDULED },
        });
        if (scheduledChange?.kind === PlanChangeKind.UPGRADE) {
            throw new ConflictException('You upgraded this month. You can change plan again after your next renewal.');
        }
        if (scheduledChange?.toPlan === toPlan) {
            throw new ConflictException('This change is already scheduled.');
        }
        if (!scheduledChange && toPlan === organization.billingPlan) {
            throw new BadRequestException('You are already on this plan.');
        }

        const currentSubscription = await this.askRazorpay(() => this.razorpay.fetchSubscription(currentSubscriptionId));
        if (currentSubscription.status !== 'active' || !currentSubscription.current_start || !currentSubscription.current_end) {
            throw new ConflictException('Your plan can be changed once your subscription is active.');
        }
        const periodStartMs = currentSubscription.current_start * 1000;
        const periodEndMs = currentSubscription.current_end * 1000;
        const nowMs = Date.now();
        if (periodEndMs - nowMs < CHANGE_CUTOFF_MS) {
            throw new ConflictException('Your plan renews soon. Try again after the renewal.');
        }

        const kind =
            toPlan === organization.billingPlan
                ? PlanChangeKind.KEEP
                : planRank(toPlan) > planRank(organization.billingPlan)
                    ? PlanChangeKind.UPGRADE
                    : PlanChangeKind.DOWNGRADE;

        // An upgrade is paid for the days left only: the month so far is already paid on the old plan.
        let amountDue = 0;
        if (kind === PlanChangeKind.UPGRADE) {
            const [currentPlanAmount, targetPlanAmount] = await this.askRazorpay(() =>
                Promise.all([
                    this.razorpay.fetchPlanAmount(currentSubscription.plan_id),
                    this.razorpay.fetchPlanAmount(targetRazorpayPlanId),
                ]),
            );
            const shareOfPeriodLeft = (periodEndMs - nowMs) / (periodEndMs - periodStartMs);
            const proratedDifference = Math.round((targetPlanAmount - currentPlanAmount) * shareOfPeriodLeft);
            amountDue = proratedDifference >= MIN_CHARGE_PAISE ? proratedDifference : 0;
        }

        // A downgrade is never blocked: the customer is shown what going over the smaller plan costs.
        const overageOnNewPlan =
            kind === PlanChangeKind.DOWNGRADE
                ? usageCharges(pricingPlan(toPlan), currency, await this.usage.usage(organizationId, periodOf(new Date())))
                : null;
        // A team larger than the smaller plan is not billed for: the owner chooses who keeps a seat.
        const seatsOnNewPlan = kind === PlanChangeKind.DOWNGRADE ? await this.entitlements.seatsOnPlan(organizationId, toPlan) : null;

        return {
            kind,
            fromPlan: organization.billingPlan,
            toPlan,
            currency,
            amountDue,
            effectiveAt: new Date(periodEndMs),
            overageOnNewPlan,
            seatsOnNewPlan,
            // For start(): never taken from the client.
            targetRazorpayPlanId,
            previousSubscriptionId: currentSubscriptionId,
        };
    }

    /** Creates the replacement subscription and the record of the change; the client then opens checkout. */
    async start(organizationId: string, userId: string, toPlan: BillingPlan, keepMemberIds: string[] = []) {
        const quote = await this.preview(organizationId, toPlan);
        const maxTeamMembers = quote.seatsOnNewPlan?.max ?? null;
        if (maxTeamMembers !== null && keepMemberIds.length > maxTeamMembers) {
            throw new BadRequestException(`The ${pricingPlan(toPlan).name} plan allows ${maxTeamMembers} team members. Choose who keeps a seat.`);
        }

        // An earlier checkout that was never finished gives way to this one.
        await this.cancelChanges({ organizationId, status: PlanChangeStatus.PENDING });

        const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
        const replacementSubscription = await this.askRazorpay(() =>
            this.razorpay.createSubscription({
                planId: quote.targetRazorpayPlanId,
                startAt: quote.effectiveAt,
                expireBy: new Date(Date.now() + CHECKOUT_WINDOW_MS),
                ...(quote.amountDue > 0
                    ? { addons: [{ name: `Upgrade to ${pricingPlan(toPlan).name} for the rest of this month`, amount: quote.amountDue, currency: quote.currency }] }
                    : {}),
                notifyEmail: user.email,
                notes: { organizationId, purpose: 'plan_change', kind: quote.kind, toPlan },
            }),
        );

        try {
            await this.prisma.planChange.create({
                data: {
                    organizationId,
                    userId,
                    kind: quote.kind,
                    fromPlan: quote.fromPlan,
                    toPlan,
                    subscriptionId: replacementSubscription.id,
                    previousSubscriptionId: quote.previousSubscriptionId,
                    effectiveAt: quote.effectiveAt,
                    amountCharged: quote.amountDue,
                    keepMemberIds,
                },
            });
        } catch (err) {
            // Two requests at once: the other one holds the workspace's one PENDING row.
            if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
                await this.razorpay.cancelSubscription(replacementSubscription.id).catch(() => undefined);
                throw new ConflictException('Another plan change is in progress. Try again in a moment.');
            }
            throw err;
        }

        return {
            subscriptionId: replacementSubscription.id,
            razorpayKeyId: this.razorpay.getKeyId(),
            kind: quote.kind,
            amountDue: quote.amountDue,
            effectiveAt: quote.effectiveAt,
        };
    }

    /** Called by the client when checkout reports the authorisation. */
    async verify(organizationId: string, dto: VerifyOnboardingCheckoutDto) {
        const change = await this.prisma.planChange.findFirst({
            where: { organizationId, subscriptionId: dto.razorpay_subscription_id, status: PlanChangeStatus.PENDING },
        });
        if (!change) throw new BadRequestException('This payment does not belong to a plan change in progress.');
        if (!this.razorpay.verifyCheckoutSignature(dto.razorpay_payment_id, dto.razorpay_subscription_id, dto.razorpay_signature)) {
            throw new BadRequestException('The payment could not be verified.');
        }
        const isApplied = await this.askRazorpay(() => this.apply(change));
        if (!isApplied) throw new ConflictException('Your payment is still being confirmed. This page will update shortly.');
        return { kind: change.kind, toPlan: change.toPlan, effectiveAt: change.effectiveAt };
    }

    /**
     * PENDING → SCHEDULED, once Razorpay says the replacement is authorised.
     * Safe to run again: every step can be repeated, so a failure half-way is
     * finished by the next webhook or timed check.
     */
    private async apply(change: PlanChange): Promise<boolean> {
        const replacementSubscription = await this.razorpay.fetchSubscription(change.subscriptionId);
        if (!AUTHORISED_SUBSCRIPTION_STATUSES.includes(replacementSubscription.status)) return false;

        // The month already paid for runs out on the old subscription, then it ends.
        await this.razorpay.cancelSubscription(change.previousSubscriptionId, true);
        // A downgrade that was waiting is replaced by this change; it never charged.
        await this.cancelChanges({ organizationId: change.organizationId, status: PlanChangeStatus.SCHEDULED });

        await this.prisma.$transaction([
            this.prisma.planChange.updateMany({
                where: { id: change.id, status: PlanChangeStatus.PENDING },
                data: { status: PlanChangeStatus.SCHEDULED },
            }),
            // An upgrade is paid for from today, so the workspace has the plan from today.
            ...(change.kind === PlanChangeKind.UPGRADE
                ? [this.prisma.organization.update({ where: { id: change.organizationId }, data: { billingPlan: change.toPlan } })]
                : []),
        ]);
        this.logger.log(`Plan change ${change.id} scheduled: ${change.fromPlan} → ${change.toPlan} for org ${change.organizationId}`);
        return true;
    }

    /** SCHEDULED → APPLIED on the renewal date: the replacement becomes the workspace's subscription. */
    private async takeOver(change: PlanChange): Promise<void> {
        const [replacementSubscription, previousSubscription] = await Promise.all([
            this.razorpay.fetchSubscription(change.subscriptionId),
            this.razorpay.fetchSubscription(change.previousSubscriptionId),
        ]);

        // Razorpay does not show that a cancellation is waiting, so it is checked
        // here: an old subscription still running would charge beside the new one.
        if (previousSubscription.status === 'active') {
            await this.razorpay.cancelSubscription(change.previousSubscriptionId);
            const hasRenewed = (previousSubscription.current_start ?? 0) * 1000 >= change.effectiveAt.getTime();
            if (hasRenewed) {
                this.logger.error(`REFUND NEEDED: subscription ${change.previousSubscriptionId} of org ${change.organizationId} renewed after its plan change ${change.id}`);
            }
        }

        // Before the plan switches: a failure here leaves the change SCHEDULED, and the next check tries again.
        if (change.kind === PlanChangeKind.DOWNGRADE) {
            await this.entitlements.fitTeamToPlan(change.organizationId, change.toPlan, change.keepMemberIds);
        }

        await this.prisma.$transaction([
            this.prisma.organization.update({
                where: { id: change.organizationId },
                data: {
                    externalSubscriptionId: change.subscriptionId,
                    billingPlan: change.toPlan,
                    subscriptionStatus: this.toSubscriptionStatus(replacementSubscription.status),
                    currentPeriodEnd: replacementSubscription.current_end ? new Date(replacementSubscription.current_end * 1000) : null,
                },
            }),
            this.prisma.planChange.update({ where: { id: change.id }, data: { status: PlanChangeStatus.APPLIED } }),
        ]);
        this.logger.log(`Plan change ${change.id} applied: org ${change.organizationId} is on ${change.toPlan}`);
    }

    /** A Razorpay event about either subscription of a change moves it forward. */
    async onSubscriptionEvent(subscriptionId: string): Promise<void> {
        const change = await this.prisma.planChange.findFirst({
            where: {
                OR: [{ subscriptionId }, { previousSubscriptionId: subscriptionId }],
                status: { in: OPEN_CHANGE_STATUSES },
            },
        });
        if (change) await this.advance(change);
    }

    /** Catches what webhooks miss: a closed browser, a failed step, or no webhooks at all on localhost. */
    @Cron(CronExpression.EVERY_10_MINUTES)
    async advanceOpenChanges(): Promise<void> {
        if (!this.razorpay.isConfigured()) return;
        const openChanges = await this.prisma.planChange.findMany({
            where: { status: { in: OPEN_CHANGE_STATUSES } },
            orderBy: { createdAt: 'asc' },
            take: 100,
        });
        for (const change of openChanges) await this.advance(change);
    }

    private async advance(change: PlanChange): Promise<void> {
        try {
            if (change.status === PlanChangeStatus.SCHEDULED) {
                if (change.effectiveAt.getTime() <= Date.now()) await this.takeOver(change);
                return;
            }
            const isApplied = await this.apply(change);
            const hasCheckoutExpired = change.createdAt.getTime() + 2 * CHECKOUT_WINDOW_MS < Date.now();
            if (!isApplied && hasCheckoutExpired) await this.cancelChanges({ id: change.id });
        } catch (err) {
            this.logger.error(`Plan change ${change.id} could not be advanced: ${errorText(err)}`);
        }
    }

    /** Ends changes that will not happen, and their replacement subscriptions, which have never charged. */
    private async cancelChanges(where: Prisma.PlanChangeWhereInput): Promise<void> {
        const changesToCancel = await this.prisma.planChange.findMany({ where: { AND: [where, { status: { in: OPEN_CHANGE_STATUSES } }] } });
        for (const change of changesToCancel) {
            await this.razorpay.cancelSubscription(change.subscriptionId).catch((err) =>
                this.logger.warn(`Replacement ${change.subscriptionId} not cancelled: ${errorText(err)}`),
            );
            await this.prisma.planChange.update({ where: { id: change.id }, data: { status: PlanChangeStatus.CANCELLED } });
        }
    }

    /** Turns "Razorpay is down" into a message the customer can act on, not a 500. */
    private async askRazorpay<T>(razorpayCall: () => Promise<T>): Promise<T> {
        try {
            return await razorpayCall();
        } catch (err) {
            this.logger.error(`Razorpay call failed: ${errorText(err)}`);
            throw new ServiceUnavailableException('Razorpay could not be reached. Try again in a few minutes.');
        }
    }

    private toSubscriptionStatus(razorpayStatus: string): SubscriptionStatus {
        const knownStatuses = Object.values(SubscriptionStatus) as string[];
        const upperCaseStatus = razorpayStatus.toUpperCase();
        return knownStatuses.includes(upperCaseStatus) ? (upperCaseStatus as SubscriptionStatus) : SubscriptionStatus.CREATED;
    }
}
