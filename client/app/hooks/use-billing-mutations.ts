import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";
import { toast } from "sonner";

import { billingKeys } from "~/hooks/use-billing";
import { orgKeys } from "~/hooks/use-org-queries";
import { billingService } from "~/services/billing.service";
import { handleMutationError } from "~/lib/handle-mutation-error";
import { loadScript, RAZORPAY_CHECKOUT_SCRIPT_URL } from "~/lib/load-script";
import { useAuthStore } from "~/stores/auth.store";
import type { BillingCurrency, BillingPlan, PlanChangePreview, StartOnboardingCheckoutRequest } from "~/types/api";
import type { RazorpayPaymentResponse } from "~/types/razorpay";

/**
 * Mutation hook to kick off the Razorpay onboarding checkout. Creates a
 * Razorpay Subscription server-side and returns the `subscriptionId` the
 * client uses to mount Checkout.js.
 */
export function useStartOnboardingCheckoutMutation() {
  return useMutation({
    mutationFn: (data: StartOnboardingCheckoutRequest) =>
      billingService.startOnboardingCheckout(data),
    onError: (error) =>
      handleMutationError(error, "Failed to start checkout."),
  });
}

/** Razorpay can take a few seconds to mark a subscription authorised after checkout closes. */
const VERIFY_ATTEMPTS = 10;
const VERIFY_RETRY_DELAY_MS = 2_000;
const HTTP_CONFLICT = 409;

const isPaidFor = (subscriptionStatus: string | null | undefined) => subscriptionStatus === "ACTIVE" || subscriptionStatus === "AUTHENTICATED";

/**
 * Settings → Billing, for a workspace without a subscription (made before the
 * paywall, or its subscription ended): the owner picks a plan, pays in
 * Razorpay, and the subscription is put on the workspace.
 *
 *   subscribe(plan, currency, keepMemberIds)
 *     1. POST /billing/onboarding-checkout         creates the Razorpay subscription
 *     2. Checkout.js                               takes the payment
 *     3. POST /billing/onboarding-checkout/verify  confirms it with Razorpay
 *     4. POST /billing/workspace-subscription      puts it on the workspace
 *
 * `keepMemberIds`: who keeps a seat when the team is larger than the plan.
 */
export function useSubscribeWorkspace(orgId: string) {
  const queryClient = useQueryClient();
  const user = useAuthStore((state) => state.user);
  const [isProcessing, setIsProcessing] = useState(false);

  /** Step 4, and what the page shows afterwards. */
  async function putSubscriptionOnWorkspace(keepMemberIds?: string[]) {
    await billingService.subscribeWorkspace(keepMemberIds);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: billingKeys.usage(orgId) }),
      queryClient.invalidateQueries({ queryKey: billingKeys.entitlements(orgId) }),
      // Members over the plan's team size became viewers.
      queryClient.invalidateQueries({ queryKey: orgKeys.members(orgId) }),
      // Free months the owner subscribed with are used up now.
      queryClient.invalidateQueries({ queryKey: billingKeys.onboardingPlan() }),
    ]);
    toast.success("Your workspace is subscribed.");
  }

  /** Steps 3 and 4, retrying step 3 while Razorpay catches up. */
  async function confirmPayment(payment: RazorpayPaymentResponse, keepMemberIds?: string[]) {
    try {
      let isPaymentConfirmed = false;
      for (let attempt = 1; attempt <= VERIFY_ATTEMPTS && !isPaymentConfirmed; attempt++) {
        const verifiedCheckout = await billingService.verifyOnboardingCheckout(payment).catch(() => null);
        isPaymentConfirmed = isPaidFor(verifiedCheckout?.status);
        if (!isPaymentConfirmed) await new Promise((resolve) => setTimeout(resolve, VERIFY_RETRY_DELAY_MS));
      }
      if (!isPaymentConfirmed) {
        toast.warning("Your payment is still being confirmed. Press Subscribe again in a minute to finish.");
        return;
      }
      await putSubscriptionOnWorkspace(keepMemberIds);
    } catch (error) {
      handleMutationError(error, "Your payment went through, but the plan could not be started. Press Subscribe again to finish.");
    } finally {
      setIsProcessing(false);
    }
  }

  async function subscribe(plan: BillingPlan, currency: BillingCurrency, keepMemberIds?: string[]) {
    setIsProcessing(true);
    try {
      await loadScript(RAZORPAY_CHECKOUT_SCRIPT_URL);
      const checkout = await billingService.startOnboardingCheckout({ billingPlan: plan, billingInterval: "MONTHLY", currency });
      new window.Razorpay({
        key: checkout.razorpayKeyId,
        subscription_id: checkout.subscriptionId,
        name: "Collabo CRM",
        description: "Plan, billed monthly",
        prefill: {
          name: `${user?.firstName ?? ""} ${user?.lastName ?? ""}`.trim(),
          email: user?.email ?? "",
        },
        handler: (payment) => void confirmPayment(payment, keepMemberIds),
        modal: { ondismiss: () => setIsProcessing(false) },
      }).open();
    } catch (checkoutError) {
      // Paid earlier, but the browser closed before the last step: finish it now.
      const hasAlreadyPaid = isAxiosError(checkoutError) && checkoutError.response?.status === HTTP_CONFLICT;
      try {
        if (!hasAlreadyPaid) throw checkoutError;
        await putSubscriptionOnWorkspace(keepMemberIds);
      } catch (subscribeError) {
        handleMutationError(subscribeError, "The checkout could not be started. Try again.");
      }
      setIsProcessing(false);
    }
  }

  return {
    /** Razorpay is open, or the payment is being confirmed. */
    isProcessing,
    subscribe,
  };
}

/**
 * Settings → Billing: one upgrade or downgrade, from its confirmation box to
 * the verified payment.
 *
 *   requestChange(plan)  asks the server what the change costs → `preview`
 *   confirmChange()      creates the replacement subscription and opens Razorpay
 *   cancelChange()       closes the confirmation box
 *
 * The confirmation box is closed before Razorpay opens: a dialog that is still
 * open keeps the focus and makes the payment window unusable.
 */
export function usePlanChange(orgId: string) {
  const queryClient = useQueryClient();
  const user = useAuthStore((state) => state.user);
  const [preview, setPreview] = useState<PlanChangePreview | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);

  const previewRequest = useMutation({
    mutationFn: (plan: BillingPlan) => billingService.previewPlanChange(plan),
    onSuccess: setPreview,
    // The server says why: free months, a renewal within a day, an upgrade already paid this month.
    onError: (error) => handleMutationError(error, "This plan change isn't available right now."),
  });

  /** Ask the server to confirm the payment, retrying while Razorpay catches up. */
  async function confirmPayment(payment: RazorpayPaymentResponse) {
    for (let attempt = 1; attempt <= VERIFY_ATTEMPTS; attempt++) {
      try {
        const scheduledChange = await billingService.verifyPlanChange(payment);
        await queryClient.invalidateQueries({ queryKey: billingKeys.usage(orgId) });
        await queryClient.invalidateQueries({ queryKey: billingKeys.entitlements(orgId) });
        toast.success(scheduledChange.kind === "UPGRADE" ? "Your plan is upgraded." : "Your plan change is scheduled.");
        break;
      } catch (error) {
        const isStillConfirming = isAxiosError(error) && error.response?.status === HTTP_CONFLICT;
        if (!isStillConfirming || attempt === VERIFY_ATTEMPTS) {
          // The server finishes a paid change by itself, so this page catches up on a refresh.
          handleMutationError(error, "Your payment is still being confirmed. Refresh this page in a minute.");
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, VERIFY_RETRY_DELAY_MS));
      }
    }
    setIsProcessing(false);
  }

  /** `keepMemberIds`: on a downgrade to a plan smaller than the team, the members who keep a seat. */
  async function confirmChange(keepMemberIds?: string[]) {
    if (!preview) return;
    const targetPlan = preview.toPlan;
    setPreview(null);
    setIsProcessing(true);
    try {
      await loadScript(RAZORPAY_CHECKOUT_SCRIPT_URL);
      const checkout = await billingService.startPlanChange(targetPlan, keepMemberIds);
      new window.Razorpay({
        key: checkout.razorpayKeyId,
        subscription_id: checkout.subscriptionId,
        name: "Collabo CRM",
        description: "Plan change",
        prefill: {
          name: `${user?.firstName ?? ""} ${user?.lastName ?? ""}`.trim(),
          email: user?.email ?? "",
        },
        handler: (payment) => void confirmPayment(payment),
        modal: { ondismiss: () => setIsProcessing(false) },
      }).open();
    } catch (error) {
      setIsProcessing(false);
      handleMutationError(error, "The plan change could not be started. Try again.");
    }
  }

  return {
    /** The change waiting for the customer's confirmation; null when the box is closed. */
    preview,
    /** The plan whose cost is being fetched, for that button's spinner. */
    previewingPlan: previewRequest.isPending ? previewRequest.variables : undefined,
    /** Razorpay is open, or the payment is being confirmed. */
    isProcessing,
    requestChange: previewRequest.mutate,
    confirmChange,
    cancelChange: () => setPreview(null),
  };
}
