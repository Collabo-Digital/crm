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

export function WorkspaceCheckout({ orgId, fallback = null, onboarding = false }: { orgId: string; fallback?: ReactNode; onboarding?: boolean }) {
  const { role } = useCurrentRole();
  const user = useAuthStore((s) => s.user);
  const current = useAuthStore((s) => s.currentOrgId);
  const impersonated = useAuthStore((s) => s.impersonatedBy);
  const plans = useBillingPlans();
  const catalog = plans.data;
  const enabled = !!catalog && role === "OWNER" && !!user?.emailVerified && current === orgId && !impersonated;
  const usage = useBillingUsage(orgId, enabled);
  const { data: summary, refetch } = usage;
  const [review, setReview] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const [choice, setChoice] = useState<BillingPlan>(() => {
    try {
      if (onboarding && sessionStorage.getItem("collabo:signup-plan") === "GROWTH") return "GROWTH";
    } catch { /* Plan selection also works without storage. */ }
    return "BASIC";
  });
  const [consent, setConsent] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const inFlight = useRef(false);
  const checking = useRef(false);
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
  const state = summary?.subscription?.status;
  useEffect(() => {
    if (!enabled || (state !== "CREATED" && state !== "AUTHENTICATED" && state !== "PENDING")) return;
    // Refresh the local billing record for a bounded time. Only a deliberate
    // status check or return from checkout calls the payment provider.
    let remaining = 6;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible" && !inFlight.current) void refetch();
      if (--remaining <= 0) window.clearInterval(timer);
    }, 10000);
    return () => window.clearInterval(timer);
  }, [enabled, state, refetch]);
  if (role !== "OWNER" || impersonated || current !== orgId) return fallback;
  if (!user?.emailVerified) return <p role="status">Verify your email before starting checkout.</p>;
  if (plans.isError || (enabled && usage.isError))
    return <div role="alert" className="space-y-3 rounded-xl border p-4">
      <p>We couldn't load your billing details. If you already paid, check the status before trying again.</p>
      <Button variant="outline" onClick={() => void (plans.isError ? plans.refetch() : refetch())}>Retry</Button>
    </div>;
  if (!summary || !catalog) return <p role="status">Checking your plan…</p>;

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
  const overdue = sub?.status === "ACTIVE" && sub.currentPeriodEnd && Date.parse(sub.currentPeriodEnd) <= Date.now();
  if (!summary.selfServe || !online || (sub?.status === "ACTIVE" && !overdue))
    return (
      <>
        {sub?.status === "ACTIVE" && !overdue && !fallback && (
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
  const plan = resume || waiting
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
  const reviewing = resume || review === terms;
  function showReview(open: boolean) {
    setReview(open ? terms : "");
    setConsent("");
    setMessage("");
    requestAnimationFrame(() => heading.current?.focus());
  }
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
    if (checking.current) return;
    checking.current = true;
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
    } finally {
      checking.current = false;
    }
  }

  async function start() {
    if (!reviewing || inFlight.current || consent !== terms || !sameWorkspace() || !plan || plan.id === "ADVANCE") return;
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
        try { sessionStorage.removeItem("collabo:signup-plan"); } catch { /* Optional preference. */ }
        finish("Return here after payment to check your status.");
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
          <h3 tabIndex={-1} ref={heading} className="text-lg font-semibold outline-none">
            {waiting ? "Subscription status" : resume ? "Payment not confirmed" : reviewing ? "Review monthly payment" : "Choose a monthly plan"}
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
                : "Waiting for Razorpay to confirm payment. Check the status here before paying again."}{" "}
            <a className="underline" href="/contact">
              Get billing help
            </a>
          </p>
        ) : !reviewing ? (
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
                      try {
                        if (onboarding) sessionStorage.setItem("collabo:signup-plan", id);
                      } catch { /* The current selection is still in memory. */ }
                      setConsent("");
                      setMessage("");
                    }
              }
            />
            <p className="text-xs text-muted-foreground">{PRICING_NOTE}</p>
            <Button type="button" className="h-12 w-full sm:w-auto" disabled={busy} onClick={() => showReview(true)}>
              Review {plan.name} payment
            </Button>
          </>
        ) : (
          <>
            {resume && (
              <div role="status" className="space-y-2 rounded-xl bg-muted p-4">
                <p className="font-semibold">Your {plan.name} checkout is still open.</p>
                <p>If you were debited, check the status first. Otherwise, continue with the same checkout below.</p>
                <Button type="button" variant="outline" disabled={busy} onClick={() => void check()}>
                  Check payment status
                </Button>
                <a className="ml-3 underline" href="/contact" target="_blank" rel="noreferrer">Get help</a>
              </div>
            )}
            <div className="space-y-3 rounded-xl bg-surface-sunken p-4 tabular-nums">
              <div className="flex items-center justify-between gap-3">
                <span className="font-medium">{plan.name} · Monthly</span>
                <span>{formatPrice(plan.price.INR, "INR")}</span>
              </div>
              <div className="flex justify-between gap-3 text-muted-foreground">
                <span>GST ({catalog.gstPercent}%)</span>
                <span>{formatPrice((amount - plan.price.INR * 100) / 100, "INR")}</span>
              </div>
              <div className="flex flex-wrap justify-between gap-2 border-t pt-3 text-lg font-semibold">
                <span>Total per month</span><span>{total}</span>
              </div>
              {!resume && <button type="button" disabled={busy} className="underline underline-offset-4" onClick={() => showReview(false)}>Change plan</button>}
            </div>
            <p>Complete the payment on Razorpay, then return here for confirmation. You can cancel future renewals.</p>
            <p className="text-xs text-muted-foreground">{PRICING_NOTE}</p>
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
                GST, for up to 120 monthly payments unless cancelled. Additional seats and calling minutes are
                billed separately from the first full calendar month.
              </span>
            </label>
            <Button className="h-12 w-full sm:w-auto" type="button" disabled={busy || consent !== terms} onClick={() => void start()}>
              {busy ? "Checking…" : (resume ? "Continue" : "Pay") + " · " + total + " with Razorpay"}
            </Button>
          </>
        )}
        {waiting && (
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
