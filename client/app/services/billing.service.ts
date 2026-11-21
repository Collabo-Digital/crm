import { apiClient } from "~/lib/api-client";
import type {
  BillingConfigResponse,
  BillingPlan,
  BillingPlansResponse,
  BillingUsageSummary,
  Entitlements,
  OnboardingPlanResponse,
  PendingStatusResponse,
  PlanChangePreview,
  ScheduledPlanChange,
  StartOnboardingCheckoutRequest,
  StartOnboardingCheckoutResponse,
  StartPlanChangeResponse,
} from "~/types/api";
import type { RazorpayPaymentResponse } from "~/types/razorpay";

/**
 * Service layer for billing API endpoints.
 *
 * Every method returns the unwrapped response data (the api-client interceptor
 * strips the `{ success, data }` envelope, matching the pattern in
 * org.service.ts and auth.service.ts).
 */
export const billingService = {
  /** Fetch the public Razorpay key id used to initialize Checkout.js. */
  getConfig: () =>
    apiClient
      .get<BillingConfigResponse>("/billing/config")
      .then((response) => response.data),

  /** Create a Razorpay Customer + Subscription for the authenticated user. */
  startOnboardingCheckout: (data: StartOnboardingCheckoutRequest) =>
    apiClient
      .post<StartOnboardingCheckoutResponse>(
        "/billing/onboarding-checkout",
        data,
      )
      .then((response) => response.data),

  /** Poll the user's pending-subscription status (waiting for webhook). */
  getPendingStatus: () =>
    apiClient
      .get<PendingStatusResponse>("/billing/pending-status")
      .then((response) => response.data),

  /** The free months waiting for this user, if any were granted. */
  getOnboardingPlan: () =>
    apiClient
      .get<OnboardingPlanResponse>("/billing/onboarding-plan")
      .then((response) => response.data),

  /** Confirm a checkout with the signed result Razorpay handed the browser. */
  verifyOnboardingCheckout: (payment: RazorpayPaymentResponse) =>
    apiClient
      .post<PendingStatusResponse>("/billing/onboarding-checkout/verify", payment)
      .then((response) => response.data),

  /**
   * Settings → Billing: put the subscription the owner just paid for on their
   * workspace. `keepMemberIds`: who keeps a seat when the team is larger than the plan.
   */
  subscribeWorkspace: (keepMemberIds?: string[]) =>
    apiClient
      .post<{ plan: BillingPlan }>("/billing/workspace-subscription", { keepMemberIds })
      .then((response) => response.data),

  /** What an upgrade or downgrade would cost and when it would start. Fails with the reason when it isn't allowed. */
  previewPlanChange: (plan: BillingPlan) =>
    apiClient
      .get<PlanChangePreview>("/billing/plan-change/preview", { params: { plan } })
      .then((response) => response.data),

  /** Create the replacement subscription for a plan change. `keepMemberIds`: who keeps a seat when the team is larger than the new plan. */
  startPlanChange: (plan: BillingPlan, keepMemberIds?: string[]) =>
    apiClient
      .post<StartPlanChangeResponse>("/billing/plan-change", { plan, keepMemberIds })
      .then((response) => response.data),

  /** Confirm a plan change with the signed result Razorpay handed the browser. */
  verifyPlanChange: (payment: RazorpayPaymentResponse) =>
    apiClient
      .post<ScheduledPlanChange>("/billing/plan-change/verify", payment)
      .then((response) => response.data),

  /** The plans and their prices, in rupees and dollars. */
  getPlans: () =>
    apiClient
      .get<BillingPlansResponse>("/billing/plans")
      .then((response) => response.data),

  /** The organization's plan, this month's usage and its usage bills. */
  getUsage: () =>
    apiClient
      .get<BillingUsageSummary>("/billing/usage")
      .then((response) => response.data),

  /** What the workspace's plan allows, with the team seats in use. */
  getEntitlements: () =>
    apiClient
      .get<Entitlements>("/billing/entitlements")
      .then((response) => response.data),
};
