import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";
import { toast } from "sonner";

import { billingKeys } from "~/hooks/use-billing";
import { billingService } from "~/services/billing.service";
import { handleMutationError } from "~/lib/handle-mutation-error";
import { loadScript, RAZORPAY_CHECKOUT_SCRIPT_URL } from "~/lib/load-script";
import { useAuthStore } from "~/stores/auth.store";
import type { BillingPlan, PlanChangePreview, StartOnboardingCheckoutRequest } from "~/types/api";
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

  async function confirmChange() {
    if (!preview) return;
    const targetPlan = preview.toPlan;
    setPreview(null);
    setIsProcessing(true);
    try {
      await loadScript(RAZORPAY_CHECKOUT_SCRIPT_URL);
      const checkout = await billingService.startPlanChange(targetPlan);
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
