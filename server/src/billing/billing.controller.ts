import { Body, Controller, Delete, Get, Param, Post, Put } from '@nestjs/common';
import { UserRole } from '@prisma/client';

import type { JwtPayload, SessionPayload } from '../auth/interfaces/jwt-payload.interface';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { NoOrgRequired } from '../auth/decorators/no-org-required.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { SuperAdmin } from '../auth/decorators/super-admin.decorator';
import { BillingService } from './billing.service';
import { EntitlementsService } from './entitlements.service';
import { RazorpayService } from './razorpay.service';
import { CreateFreePlanGrantDto } from './dto/create-free-plan-grant.dto';
import { SetEntitlementOverridesDto } from './dto/set-entitlement-overrides.dto';
import { SetSubscribeByDto } from './dto/set-subscribe-by.dto';
import { StartOnboardingCheckoutDto } from './dto/start-onboarding-checkout.dto';
import { SubscribeWorkspaceDto } from './dto/subscribe-workspace.dto';
import { VerifyOnboardingCheckoutDto } from './dto/verify-onboarding-checkout.dto';

// JWT is enforced globally by JwtAuthGuard (see app.module.ts).
// @NoOrgRequired: onboarding checkout runs before the user has an org.
@Controller('billing')
@NoOrgRequired()
export class BillingController {
    constructor(
        private readonly billing: BillingService,
        private readonly razorpay: RazorpayService,
        private readonly entitlements: EntitlementsService,
    ) { }

    /** Client fetches this once before mounting Razorpay Checkout.js. */
    @Get('config')
    getConfig() {
        return { razorpayKeyId: this.razorpay.getKeyId(), required: this.billing.isSubscriptionRequired() };
    }

    /** The plans and their prices, in rupees and dollars. */
    @Get('plans')
    getPlans() {
        return this.billing.plans();
    }

    /** Called when the user clicks Continue on /onboarding/choose-plan. */
    @Post('onboarding-checkout')
    startOnboardingCheckout(
        @CurrentUser() user: JwtPayload,
        @Body() dto: StartOnboardingCheckoutDto,
    ) {
        return this.billing.startOnboardingCheckout(
            user.sub,
            dto.billingPlan,
            dto.billingInterval,
            dto.currency ?? 'INR',
        );
    }

    /** Polled by client after Razorpay modal closes — when status=ACTIVE, advance. */
    @Get('pending-status')
    getPendingStatus(@CurrentUser() user: JwtPayload) {
        return this.billing.getPendingStatus(user.sub);
    }

    /** Called by the Plan step right after Checkout.js reports a payment. */
    @Post('onboarding-checkout/verify')
    verifyOnboardingCheckout(@CurrentUser() user: JwtPayload, @Body() dto: VerifyOnboardingCheckoutDto) {
        return this.billing.verifyOnboardingCheckout(user.sub, dto);
    }

    /**
     * Settings → Billing: a workspace without a subscription gets the one its
     * owner just paid for. A team larger than the plan is brought down to it:
     * nobody is billed for the extra members, they become viewers.
     */
    @Post('workspace-subscription')
    @Roles(UserRole.OWNER)
    async subscribeWorkspace(@CurrentUser() owner: SessionPayload, @Body() dto: SubscribeWorkspaceDto) {
        const newSubscription = await this.billing.subscribeWorkspace(owner.sub, owner.orgId!);
        await this.entitlements.fitTeamToPlan(owner.orgId!, newSubscription.plan, dto.keepMemberIds);
        return newSubscription;
    }

    /** The free months waiting for this user, if the Collabo team granted any. */
    @Get('onboarding-plan')
    getOnboardingPlan(@CurrentUser() user: JwtPayload) {
        return this.billing.getOnboardingPlan(user.sub);
    }

    // Collabo team only: free months for a customer, given before they sign up.
    @Get('free-plan-grants')
    @SuperAdmin()
    listFreePlanGrants() {
        return this.billing.listFreePlanGrants();
    }

    @Post('free-plan-grants')
    @SuperAdmin()
    createFreePlanGrant(@CurrentUser() adminUser: JwtPayload, @Body() dto: CreateFreePlanGrantDto) {
        return this.billing.createFreePlanGrant(adminUser.sub, dto);
    }

    @Delete('free-plan-grants/:grantId')
    @SuperAdmin()
    revokeFreePlanGrant(@Param('grantId') grantId: string) {
        return this.billing.revokeFreePlanGrant(grantId);
    }

    /** Collabo team only: cancel a workspace's subscription from the admin pages. */
    @Post('organizations/:organizationId/cancel-subscription')
    @SuperAdmin()
    cancelSubscriptionAsAdmin(@CurrentUser() adminUser: JwtPayload, @Param('organizationId') organizationId: string) {
        return this.billing.cancelSubscriptionAsAdmin(organizationId, adminUser.sub);
    }

    /** Collabo team only, once, on go-live day: every workspace that never subscribed gets 30 days to choose a plan. */
    @Post('subscribe-by/start')
    @SuperAdmin()
    startSubscribeByCountdown() {
        return this.entitlements.startSubscribeByCountdown();
    }

    /** Collabo team only: move one workspace's subscribe-by date, or send null so it has no deadline. */
    @Put('organizations/:organizationId/subscribe-by')
    @SuperAdmin()
    setSubscribeBy(@Param('organizationId') organizationId: string, @Body() dto: SetSubscribeByDto) {
        return this.entitlements.setSubscribeBy(organizationId, dto.subscribeBy === null ? null : new Date(dto.subscribeBy));
    }

    /** Collabo team only: one workspace's exceptions to its plan. Send null to clear them. */
    @Put('organizations/:organizationId/entitlement-overrides')
    @SuperAdmin()
    setEntitlementOverrides(@Param('organizationId') organizationId: string, @Body() dto: SetEntitlementOverridesDto) {
        return this.entitlements.setOverrides(organizationId, dto.overrides ?? null);
    }
}
