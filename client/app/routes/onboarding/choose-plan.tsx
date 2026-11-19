import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight, CircleCheck, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { StepFrame } from "~/components/app/onboarding/step-frame";
import { CurrencyToggle, PlanCards, PRICING_NOTE } from "~/components/billing/plan-cards";
import { Button } from "~/components/ui/button";
import { billingKeys, useBillingPlans, useOnboardingPlan } from "~/hooks/use-billing";
import { useStartOnboardingCheckoutMutation } from "~/hooks/use-billing-mutations";
import { useOnboardingWizard } from "~/hooks/use-onboarding";
import { formatDate } from "~/lib/format-date";
import { loadScript, RAZORPAY_CHECKOUT_SCRIPT_URL } from "~/lib/load-script";
import { signOut } from "~/lib/sign-out";
import { billingService } from "~/services/billing.service";
import { useAuthStore } from "~/stores/auth.store";
import type { BillingCurrency, BillingPlan, PendingStatusResponse } from "~/types/api";
import type { RazorpayPaymentResponse } from "~/types/razorpay";

const WELCOME_PATH = "/onboarding/welcome";
/** Razorpay can take a few seconds to mark a subscription paid after checkout closes. */
const VERIFY_ATTEMPTS = 10;
const VERIFY_RETRY_DELAY_MS = 2_000;

export function meta() {
  return [{ title: "Choose your plan | Collabo CRM" }];
}

function isPaid(subscription: PendingStatusResponse | null): boolean {
  return subscription?.status === "ACTIVE" || subscription?.status === "AUTHENTICATED";
}

/**
 * The wizard's first step while billing is required: pick a plan and subscribe.
 *
 *   1. POST /billing/onboarding-checkout creates the Razorpay subscription.
 *   2. Checkout.js takes the payment and hands back a signed result.
 *   3. POST /billing/onboarding-checkout/verify confirms it with Razorpay.
 *   4. The Organization step later creates the workspace, and the server puts
 *      the subscription on it.
 */
export default function ChoosePlanPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const user = useAuthStore((state) => state.user);
  const { isSubscribed, subscribedPlan } = useOnboardingWizard();
  const { data: catalog, isError: hasCatalogFailed } = useBillingPlans();
  const startCheckout = useStartOnboardingCheckoutMutation();
  // Free months from the Collabo team: they fix the plan, and the first charge waits until they end.
  const { data: onboardingPlan } = useOnboardingPlan();
  const freePlan = onboardingPlan?.freePlan ?? null;

  const [selectedPlan, setSelectedPlan] = useState<BillingPlan | undefined>();
  const [currency, setCurrency] = useState<BillingCurrency>("INR");
  const [isCheckoutScriptReady, setIsCheckoutScriptReady] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  // True only after Razorpay reports a payment: before that the payment window is still open.
  const [isConfirmingPayment, setIsConfirmingPayment] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const isMounted = useRef(true);

  useEffect(() => {
    isMounted.current = true;
    loadScript(RAZORPAY_CHECKOUT_SCRIPT_URL)
      .then(() => setIsCheckoutScriptReady(true))
      .catch(() => toast.error("The payment window could not be loaded. Refresh to try again."));
    return () => {
      isMounted.current = false;
    };
  }, []);

  const planToSubscribe = freePlan?.plan ?? selectedPlan;
  const planToSubscribeName = catalog?.plans.find((plan) => plan.id === planToSubscribe)?.name ?? "";
  const canBuyInCurrency = !!planToSubscribe && (catalog?.checkout[planToSubscribe] ?? []).includes(currency);
  const firstChargeDate = freePlan ? formatDate(freePlan.firstChargeAt) : null;
  // Rupees only for now: the switch appears once a plan can be bought in dollars.
  const offersDollars = Object.values(catalog?.checkout ?? {}).some((currencies) => currencies?.includes("USD"));

  function handleCurrencyChange(nextCurrency: BillingCurrency) {
    setCurrency(nextCurrency);
    // A plan that cannot be bought in the new currency is unpicked.
    if (selectedPlan && !(catalog?.checkout[selectedPlan] ?? []).includes(nextCurrency)) {
      setSelectedPlan(undefined);
    }
  }

  /** Ask the server to confirm the payment, retrying while Razorpay catches up. */
  async function confirmPayment(payment: RazorpayPaymentResponse) {
    setIsConfirmingPayment(true);
    let subscription: PendingStatusResponse | null = null;
    for (let attempt = 1; attempt <= VERIFY_ATTEMPTS && isMounted.current; attempt++) {
      subscription = await billingService.verifyOnboardingCheckout(payment).catch(() => null);
      if (isPaid(subscription)) break;
      await new Promise((resolve) => setTimeout(resolve, VERIFY_RETRY_DELAY_MS));
    }
    if (!isMounted.current) return;

    if (isPaid(subscription)) {
      // The guard reads this cache entry: Welcome opens once it says paid.
      queryClient.setQueryData(billingKeys.pendingSubscription(), subscription);
      navigate(WELCOME_PATH);
      return;
    }
    setIsProcessing(false);
    setIsConfirmingPayment(false);
    toast.warning("Your payment is still being confirmed. Refresh this page in a minute.");
  }

  async function handleSubscribe() {
    if (!planToSubscribe) return;
    setIsProcessing(true);
    try {
      const checkout = await startCheckout.mutateAsync({
        billingPlan: planToSubscribe,
        billingInterval: "MONTHLY",
        currency,
      });

      new window.Razorpay({
        key: checkout.razorpayKeyId,
        subscription_id: checkout.subscriptionId,
        name: "Collabo CRM",
        description: firstChargeDate
          ? `${planToSubscribeName} plan, free until ${firstChargeDate}`
          : `${planToSubscribeName} plan, billed monthly`,
        prefill: {
          name: `${user?.firstName ?? ""} ${user?.lastName ?? ""}`.trim(),
          email: user?.email ?? "",
        },
        handler: (payment) => void confirmPayment(payment),
        modal: { ondismiss: () => setIsProcessing(false) },
      }).open();
    } catch {
      // The mutation already showed the reason. One of them is "already
      // subscribed": re-reading the status then shows the subscribed state.
      setIsProcessing(false);
      void queryClient.invalidateQueries({ queryKey: billingKeys.pendingSubscription() });
    }
  }

  async function handleSignOut() {
    setIsSigningOut(true);
    await signOut();
    navigate("/auth/login");
  }

  const signOutButton = (
    <Button variant="outline" disabled={isSigningOut} onClick={() => void handleSignOut()}>
      Sign out
    </Button>
  );

  if (isSubscribed) {
    const subscribedPlanName = catalog?.plans.find((plan) => plan.id === subscribedPlan)?.name;
    return (
      <StepFrame
        title="You're subscribed"
        description="Your plan is attached to your workspace when you create it in the next steps."
        status="Subscription confirmed"
        exit={signOutButton}
        footer={
          <Button size="lg" className="ml-auto h-11 px-5" onClick={() => navigate(WELCOME_PATH)}>
            Continue <ArrowRight aria-hidden />
          </Button>
        }
      >
        <p className="flex items-center gap-2 rounded-lg border border-border bg-card p-4 text-body font-medium">
          <CircleCheck className="size-5 shrink-0 text-brand-strong" aria-hidden />
          {subscribedPlanName ? `${subscribedPlanName} plan · subscribed` : "Subscribed"}
          {firstChargeDate ? ` · free until ${firstChargeDate}` : ""}
        </p>
      </StepFrame>
    );
  }

  return (
    <StepFrame
      title={freePlan ? "Your plan is ready" : "Choose your plan"}
      description={
        freePlan
          ? "Subscribe to start setting up your workspace. Nothing is charged during your free months."
          : "Pick a plan and subscribe to start setting up your workspace."
      }
      exit={signOutButton}
      footer={
        <Button
          size="lg"
          className="ml-auto h-11 px-5"
          disabled={!canBuyInCurrency || !isCheckoutScriptReady || isProcessing}
          onClick={() => void handleSubscribe()}
        >
          {isProcessing ? <Loader2 className="animate-spin" aria-hidden /> : null}
          {isConfirmingPayment
            ? "Confirming payment…"
            : isProcessing
              ? "Waiting for payment…"
              : freePlan
                ? "Start free"
                : "Continue to payment"}
          {!isProcessing && <ArrowRight aria-hidden />}
        </Button>
      }
    >
      {freePlan && (
        <p className="flex items-start gap-2 rounded-lg border border-border bg-card p-4 text-body">
          <CircleCheck className="mt-0.5 size-5 shrink-0 text-brand-strong" aria-hidden />
          <span>
            <span className="font-medium">
              {planToSubscribeName} is free for {freePlan.freeMonths} {freePlan.freeMonths === 1 ? "month" : "months"}.
            </span>{" "}
            You set up your payment method now, and the first monthly charge is taken on {firstChargeDate}.
          </span>
        </p>
      )}

      {offersDollars && (
        <div className="flex justify-end">
          <CurrencyToggle value={currency} onChange={handleCurrencyChange} />
        </div>
      )}

      {catalog ? (
        freePlan ? (
          // The free months are for one plan: only that one is shown, already chosen.
          <PlanCards
            catalog={{ ...catalog, plans: catalog.plans.filter((plan) => plan.id === freePlan.plan) }}
            currency={currency}
            selected={freePlan.plan}
          />
        ) : (
          <PlanCards catalog={catalog} currency={currency} selected={selectedPlan} onSelect={setSelectedPlan} />
        )
      ) : (
        <p className="py-10 text-center text-body text-muted-foreground">
          {hasCatalogFailed ? "The plans could not be loaded. Refresh to try again." : "Loading plans…"}
        </p>
      )}

      <p className="text-caption text-muted-foreground">{PRICING_NOTE}</p>
    </StepFrame>
  );
}
