import { OwnerCollections } from "./owner-collections";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { formatPrice, PlanCards, PRICING_NOTE } from "~/components/billing/plan-cards";
import { Button } from "~/components/ui/button";
import { useBillingPlans, useBillingUsage } from "~/hooks/use-billing";
import { useCurrentRole } from "~/hooks/use-current-role";
import { loadScript } from "~/lib/load-script";
import { billingService } from "~/services/billing.service";
import { useAuthStore } from "~/stores/auth.store";
import type { BillingPlan } from "~/types/api";
import type { RazorpayPaymentResponse } from "~/types/razorpay";

export function WorkspaceCheckout({ orgId, fallback = null }: { orgId: string; fallback?: ReactNode }) {
  const { role } = useCurrentRole();
  const user = useAuthStore((s) => s.user);
  const current = useAuthStore((s) => s.currentOrgId);
  const impersonated = useAuthStore((s) => s.impersonatedBy);
  const { data: catalog } = useBillingPlans();
  const enabled = !!catalog && role === "OWNER" && !!user?.emailVerified && current === orgId && !impersonated;
  const { data: summary, refetch } = useBillingUsage(orgId, enabled);
  const [choice, setChoice] = useState<BillingPlan>("BASIC");
  const [consent, setConsent] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const inFlight = useRef(false);
  // A return navigation is not proof of payment. Ask the server to read the
  // bound subscription again, including when Back restores the page from cache.
  useEffect(() => {
    if (!enabled) return;
    const onReturn = () => {
      const session = useAuthStore.getState();
      if (session.currentOrgId !== orgId || session.impersonatedBy) return;
      const key = "collabo:hosted-checkout:" + orgId;
      try {
        if (!sessionStorage.getItem(key)) return;
        sessionStorage.removeItem(key);
      } catch {
        void refetch();
        return;
      }
      inFlight.current = true;
      setBusy(true);
      setConsent("");
      setMessage("Checking with Razorpay…");
      void billingService.checkSubscription()
        .then(({ status }) => setMessage(status === "ACTIVE"
          ? "Payment confirmed."
          : "Payment is not confirmed yet. If you paid, check the status before trying again."))
        .catch(() => setMessage("Unable to verify payment. Check the status before trying again."))
        .finally(() => {
          inFlight.current = false;
          setBusy(false);
          if (useAuthStore.getState().currentOrgId === orgId) void refetch();
        });
    };
    onReturn();
    window.addEventListener("pageshow", onReturn);
    return () => window.removeEventListener("pageshow", onReturn);
  }, [enabled, orgId, refetch]);
  if (!enabled || !summary || !catalog || !user) return fallback;

  const sub = summary.subscription;
  const online =
    !!catalog.workspaceCheckout &&
    catalog.plans.some((p) => p.selfServe && catalog.checkout[p.id]?.includes("INR"));
  const ended = !sub || ["CANCELLED", "EXPIRED", "COMPLETED"].includes(sub.status);
  const records = (
    <OwnerCollections
      key={orgId}
      catalog={catalog}
      orgId={orgId}
      canRequest={!!summary.selfServe && !online && ended}
    />
  );
  if (!summary.selfServe || !online || sub?.status === "ACTIVE")
    return (
      <>
        {sub?.status === "ACTIVE" && !fallback && (
          <p role="status" className="mt-5 text-sm font-medium">
            Your subscription is active.
          </p>
        )}
        {user.isSuperAdmin && !online && (
          <a href="/admin/users?panel=collections#team-checkout" className="mt-4 inline-flex text-sm font-medium underline underline-offset-4">
            Open team test checkout
          </a>
        )}
        {records}
        {fallback}
      </>
    );
  const resume = sub?.status === "CREATED";
  const waiting = sub && !resume && !["CANCELLED", "EXPIRED", "COMPLETED"].includes(sub.status);
  const available = catalog.plans.filter((p) => p.selfServe && p.price && catalog.checkout[p.id]?.includes("INR"));
  const plan = resume
    ? available.find((p) => p.id === sub.plan)
    : (available.find((p) => p.id === choice) ?? available[0]);
  if (!plan?.price)
    return (
      <>
        {records}
        {fallback}
      </>
    );
  const amount = Math.round((plan?.price?.INR ?? 0) * (100 + catalog.gstPercent));
  const total = formatPrice(amount / 100, "INR");
  const terms = [orgId, catalog.workspaceCheckout, plan?.id, amount].join("-");
  const sameWorkspace = () =>
    useAuthStore.getState().currentOrgId === orgId && !useAuthStore.getState().impersonatedBy;

  function finish(note: string) {
    setMessage(note);
    inFlight.current = false;
    setBusy(false);
    setConsent("");
    if (sameWorkspace()) void refetch();
  }

  async function check(payment?: RazorpayPaymentResponse) {
    inFlight.current = true;
    setBusy(true);
    setMessage("Checking with Razorpay…");
    try {
      if (!sameWorkspace()) throw new Error();
      const { status } = await billingService.checkSubscription(
        payment && {
          paymentId: payment.razorpay_payment_id,
          subscriptionId: payment.razorpay_subscription_id,
          signature: payment.razorpay_signature,
        },
      );
      finish(
        status === "ACTIVE"
          ? "Payment confirmed."
          : "Status checked. If you already paid, wait for confirmation before trying again.",
      );
    } catch {
      finish("We could not confirm the payment yet. Check the status again before retrying.");
    }
  }

  async function start() {
    if (inFlight.current || consent !== terms || !sameWorkspace() || !plan || plan.id === "ADVANCE") return;
    inFlight.current = true;
    setBusy(true);
    setMessage("Opening secure checkout…");
    try {
      const data = await billingService.startSubscription(plan.id);
      if (data.status !== "CREATED")
        return finish("Subscription status updated. Check your plan before continuing.");
      if (
        !sameWorkspace() ||
        data.amount !== amount ||
        data.mode !== catalog?.workspaceCheckout
      ) {
        return finish("Checkout details changed. Refresh to review your plan.");
      }
      if ("hostedUrl" in data) {
        if (data.mode !== "live" || data.razorpayKeyId || !data.hostedUrl ||
            !/^https:\/\/rzp\.io\/(?:rzp|i|l)\/[A-Za-z0-9_-]{3,128}$/.test(data.hostedUrl)) {
          return finish("Unable to verify the payment link. Check your subscription status.");
        }
        try {
          sessionStorage.setItem("collabo:hosted-checkout:" + orgId, "1");
        } catch {
          // Manual status checks and webhooks still work with storage blocked.
        }
        finish("Return to Billing after payment to check your status.");
        window.location.assign(data.hostedUrl);
        return;
      }
      if (!data.razorpayKeyId) throw new Error();
      await loadScript("https://checkout.razorpay.com/v1/checkout.js");
      if (!sameWorkspace() || !window.Razorpay) throw new Error();
      let submitted = false;
      const checkout = new window.Razorpay({
        key: data.razorpayKeyId,
        subscription_id: data.subscriptionId,
        name: "Collabo",
        description: plan.name + " · " + total + " monthly including GST",
        prefill: { email: user?.email },
        theme: { color: "#084734" },
        handler: (response) => {
          submitted = true;
          void check(response);
        },
        modal: {
          ondismiss: () => {
            if (!submitted) void check();
          },
        },
      });
      checkout.open();
    } catch {
      finish("Checkout could not open. Refresh your billing status and try again.");
    }
  }

  return (
    <>
      <section
        aria-label="Monthly subscription"
        className="mt-5 space-y-4 rounded-2xl bg-card p-5 text-sm shadow-sm ring-1 ring-border"
      >
        <div>
          <h3 className="text-base font-semibold">
            {waiting ? "Subscription status" : resume ? "Resume your subscription" : "Choose a monthly plan"}
          </h3>
          {catalog.workspaceCheckout === "test" && (
            <p className="mt-1 font-semibold text-amber-700">Test mode · No real payment will be taken</p>
          )}
        </div>
        {waiting ? (
          <p>
            {["PAUSED", "HALTED"].includes(sub.status)
              ? "Your subscription is on hold. Contact support before making another payment."
              : sub.status === "PENDING"
                ? "Your renewal is pending. Check your bank or UPI app for an approval request. Razorpay may retry automatically. Do not start a second subscription."
                : "Waiting for Razorpay to confirm payment. You can check again in Settings → Billing."}{" "}
            <a className="underline" href="/contact">
              Get billing help
            </a>
          </p>
        ) : (
          <>
            <PlanCards
              catalog={catalog}
              currency="INR"
              selected={plan.id}
              onSelect={
                resume || busy
                  ? undefined
                  : (id) => {
                      setChoice(id);
                      setConsent("");
                      setMessage("");
                    }
              }
            />
            <p className="text-xs text-muted-foreground">{PRICING_NOTE}</p>
            {catalog.workspaceCheckout === "live" && (
              <p className="text-sm">Authorise payment on Razorpay, then return to Billing to check your subscription.</p>
            )}
            {plan.id === "GROWTH" && (
              <p className="text-xs text-muted-foreground">
                Your bank may ask you to approve each renewal for this amount.
              </p>
            )}
            <p className="text-sm">
              Review{" "}
              <a href="/activation" target="_blank" rel="noopener noreferrer" className="underline">
                activation and renewal
              </a>{" "}
              and{" "}
              <a href="/refunds" target="_blank" rel="noopener noreferrer" className="underline">
                cancellation and refunds
              </a>{" "}
              before paying.
            </p>
            <label className="flex items-start gap-3">
              <input
                type="checkbox"
                className="mt-1 size-4 shrink-0"
                checked={consent === terms}
                disabled={busy}
                onChange={(e) => setConsent(e.target.checked ? terms : "")}
              />
              <span>
                I agree to pay <strong>{total} per month</strong> for {plan.name}, including {catalog.gstPercent}%
                GST, for up to 120 monthly payments unless cancelled. Usage above plan limits and paid add-ons are
                billed separately from the first full calendar month.
              </span>
            </label>
            <Button type="button" disabled={busy || consent !== terms} onClick={() => void start()}>
              {resume ? "Resume" : "Subscribe"} with Razorpay
            </Button>
          </>
        )}
        {(waiting || resume) && (
          <Button type="button" variant="outline" disabled={busy} onClick={() => void check()}>
            Check payment status
          </Button>
        )}
        <p role="status" className="text-sm text-muted-foreground">
          {message}
        </p>
      </section>
      {records}
    </>
  );
}
