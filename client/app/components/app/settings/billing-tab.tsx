import { useState } from "react";
import { CreditCard, ExternalLink, Loader2 } from "lucide-react";

import { CurrencyToggle, formatCount, formatMinor, formatPrice, PlanCards, PRICING_NOTE } from "~/components/billing/plan-cards";
import { ConfirmChangeDialog } from "~/components/app/settings/confirm-change-dialog";
import { KeepSeatsDialog } from "~/components/app/settings/keep-seats-dialog";
import { Button } from "~/components/ui/button";
import { useBillingPlans, useBillingUsage, useEntitlements, useOnboardingPlan } from "~/hooks/use-billing";
import { usePlanChange, useSubscribeWorkspace } from "~/hooks/use-billing-mutations";
import { useCurrentRole } from "~/hooks/use-current-role";
import { formatDate } from "~/lib/format-date";
import { cn } from "~/lib/utils";
import type {
  BillingCurrency,
  BillingPlan,
  BillingPlansResponse,
  BillingUsage,
  PlanAllowance,
  PlanChangePreview,
  PricingPlan,
  SubscriptionStatus,
  UsageBill,
  UsageBillStatus,
  UsageChargeLine,
} from "~/types/api";
import { platformOffered } from "~/lib/channel-providers";

/** The tab's icon, so Settings needs no icon import of its own. */
export const BillingIcon = CreditCard;

const SUBSCRIPTION_STATUS: Record<SubscriptionStatus, string> = {
  CREATED: "Awaiting payment",
  AUTHENTICATED: "Starting",
  ACTIVE: "Active",
  PAUSED: "Paused",
  HALTED: "Payment failed",
  CANCELLED: "Cancelled",
  COMPLETED: "Ended",
  EXPIRED: "Expired",
};

const BILL_STATUS: Record<UsageBillStatus, string> = {
  PROCESSING: "Being billed",
  NOTHING_DUE: "Nothing over your plan",
  ADDED: "On your next invoice",
  LINK_SENT: "Payment link sent",
  PAID: "Paid",
  SKIPPED: "Not billed",
  FAILED: "Not billed yet",
};

const LINE_LABEL: Record<UsageChargeLine["key"], string> = {
  conversations: "Conversations over the plan",
  callingMinutes: "Calling minutes over the plan",
  members: "Extra team members",
  instagram: "Instagram accounts",
};

function monthName(period: string): string {
  const [year, month] = period.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

function Card({ title, help, action, children }: { title: string; help?: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="rounded-2xl bg-card shadow-sm ring-1 ring-border">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b px-5 py-4">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-foreground">{title}</p>
          {help && <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{help}</p>}
        </div>
        {action}
      </div>
      <div className="px-5 py-4">{children}</div>
    </section>
  );
}

/** One measure of this month's usage, against the plan's allowance when there is one. */
function Meter({ label, used, allowance, currency, unit }: { label: string; used: number; allowance: PlanAllowance | null; currency: BillingCurrency; unit: string }) {
  const included = allowance?.included ?? null;
  const over = included !== null ? Math.max(0, used - included) : 0;
  const share = included ? Math.min(1, used / included) : 0;
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-foreground">{label}</span>
        <span className="tabular-nums text-muted-foreground">
          <span className="font-semibold text-foreground">{formatCount(used, currency)}</span>
          {included !== null ? ` of ${formatCount(included, currency)} included` : allowance ? " · unlimited" : ""}
        </span>
      </div>
      {included !== null && (
        <div className="h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
          <div className={cn("h-full rounded-full", over ? "bg-warning" : "bg-[#084734] dark:bg-[#CEF17B]")} style={{ width: `${Math.max(share * 100, used ? 2 : 0)}%` }} />
        </div>
      )}
      {over > 0 && allowance?.fee && (
        <p className="text-[11px] text-warning-strong">
          {formatCount(over, currency)} {unit} over, at {formatPrice(allowance.fee[currency], currency)} each
        </p>
      )}
    </div>
  );
}

function UsageMeters({ usage, plan, currency }: { usage: BillingUsage; plan: PricingPlan | null; currency: BillingCurrency }) {
  return (
    <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
      <Meter label="Conversations" used={usage.conversations} allowance={plan?.conversations ?? null} currency={currency} unit="conversations" />
      {plan?.features?.whatsappCalling !== false && (
        <Meter label="WhatsApp calling minutes" used={usage.callingMinutes} allowance={plan?.callingMinutes ?? null} currency={currency} unit="minutes" />
      )}
      <Meter label="Team members" used={usage.members} allowance={plan?.members ?? null} currency={currency} unit="members" />
      {(platformOffered("INSTAGRAM") || usage.instagramAccounts > 0) && (
        <Meter label="Instagram accounts" used={usage.instagramAccounts} allowance={null} currency={currency} unit="accounts" />
      )}
    </div>
  );
}

function BillRow({ bill }: { bill: UsageBill }) {
  const currency = bill.currency ?? "INR";
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2.5 text-xs">
      <span className="w-32 font-medium text-foreground">{monthName(bill.period)}</span>
      <span className="w-24 tabular-nums text-foreground">{bill.total !== null ? formatMinor(bill.total, currency) : "—"}</span>
      <span className="text-muted-foreground" title={bill.note ?? undefined}>
        {BILL_STATUS[bill.status]}
        {bill.status === "PAID" || bill.status === "ADDED" ? ` · ${formatDate(bill.updatedAt)}` : ""}
      </span>
      {bill.status === "LINK_SENT" && bill.paymentUrl && (
        <a href={bill.paymentUrl} target="_blank" rel="noreferrer" className="ml-auto inline-flex items-center gap-1 rounded-md bg-[#CEF17B] px-2.5 py-1 font-medium text-gray-900 hover:bg-[#BADE6F]">
          Pay <ExternalLink className="size-3" aria-hidden />
        </a>
      )}
    </li>
  );
}

/** The confirmation box of a plan change: its title, button and what happens, one sentence each. */
function planChangeConfirmation(preview: PlanChangePreview, catalog: BillingPlansResponse) {
  const planName = (planId: BillingPlan) => catalog.plans.find((plan) => plan.id === planId)?.name ?? planId;
  const targetPlan = catalog.plans.find((plan) => plan.id === preview.toPlan);
  const targetPlanName = planName(preview.toPlan);
  const currentPlanName = planName(preview.fromPlan);
  const startDate = formatDate(preview.effectiveAt);
  const monthlyPrice = targetPlan?.price
    ? `${formatPrice(targetPlan.price[preview.currency], preview.currency)} a month${preview.currency === "INR" ? ` + ${catalog.gstPercent}% GST` : ""}`
    : "the new price";
  const cardCheck = "Razorpay takes a small charge to confirm your payment method and refunds it.";

  if (preview.kind === "UPGRADE") {
    const amountToday = formatMinor(preview.amountDue, preview.currency);
    return {
      title: `Upgrade to ${targetPlanName}?`,
      confirmLabel: preview.amountDue > 0 ? `Pay ${amountToday}` : "Continue",
      points: [
        preview.amountDue > 0 ? `You pay ${amountToday} today, for the rest of this month.` : cardCheck,
        `${targetPlanName} starts right away.`,
        `From ${startDate} you pay ${monthlyPrice}. Your billing date stays the same.`,
        `You can change plan again after ${startDate}.`,
      ],
    };
  }
  if (preview.kind === "KEEP") {
    return {
      title: `Keep ${targetPlanName}?`,
      confirmLabel: "Continue",
      points: [`${targetPlanName} continues after ${startDate} at ${monthlyPrice}.`, "The plan change you scheduled is cancelled.", cardCheck],
    };
  }
  const overage = preview.overageOnNewPlan;
  return {
    title: `Downgrade to ${targetPlanName}?`,
    confirmLabel: "Continue",
    points: [
      `You stay on ${currentPlanName} until ${startDate}. Nothing is refunded.`,
      `From ${startDate} you pay ${monthlyPrice}.`,
      ...(overage && overage.total > 0
        ? [`Your usage is over ${targetPlanName}'s limits: about ${formatMinor(overage.total, preview.currency)} a month extra at today's usage.`]
        : []),
      cardCheck,
    ],
  };
}

/**
 * Settings → Billing: the plan, this month's usage against it, the plans, an
 * upgrade or downgrade for the owner, and the usage bills. Owners and admins only.
 */
export function BillingTab({ orgId }: { orgId: string }) {
  const { data: catalog } = useBillingPlans();
  const { data: summary, isLoading, isError } = useBillingUsage(orgId);
  const [chosen, setChosen] = useState<BillingCurrency | null>(null);
  const { role } = useCurrentRole();
  const planChange = usePlanChange(orgId);
  // A workspace without a subscription: the plan its owner picked to subscribe to.
  const workspaceSubscription = useSubscribeWorkspace(orgId);
  const { data: entitlements } = useEntitlements(orgId);
  const { data: freeMonthsOffer } = useOnboardingPlan();
  const [planToSubscribe, setPlanToSubscribe] = useState<BillingPlan | null>(null);
  const [isChoosingSeats, setIsChoosingSeats] = useState(false);
  // Usage is in the currency the workspace pays in; the switch is for comparing plans.
  const currency = summary?.subscription?.currency ?? "INR";
  const planCurrency = chosen ?? currency;

  if (isLoading) return <p className="text-sm text-muted-foreground">Loading billing…</p>;
  if (isError || !summary) return <p className="text-sm text-muted-foreground">Billing could not be loaded. Refresh to try again.</p>;

  const sub = summary.subscription;
  const plan = sub ? catalog?.plans.find((p) => p.id === sub.plan) ?? null : null;
  const estimate = summary.estimate;
  const hasSubscriptionEnded = !!sub && ["CANCELLED", "COMPLETED", "EXPIRED"].includes(sub.status);
  const isInFreeMonths = !hasSubscriptionEnded && !!sub?.trialEndsAt && new Date(sub.trialEndsAt).getTime() > Date.now();

  const scheduledChange = summary.scheduledPlanChange;
  const scheduledPlanName = catalog?.plans.find((p) => p.id === scheduledChange?.toPlan)?.name;
  // Only the owner pays for the workspace; the server refuses everyone else and every case not listed here.
  const isOwner = role === "OWNER";
  const canChangePlan = isOwner && sub?.status === "ACTIVE" && !isInFreeMonths && scheduledChange?.kind !== "UPGRADE";
  // The plans a change can go to: buyable, not the current one, not the one already waiting.
  const currentPlanIndex = catalog?.plans.findIndex((p) => p.id === sub?.plan) ?? -1;
  const changeablePlans =
    canChangePlan && catalog
      ? catalog.plans.filter((p) => p.id !== sub?.plan && p.id !== scheduledChange?.toPlan && (catalog.checkout[p.id] ?? []).includes(currency))
      : [];
  const isChangeInProgress = planChange.isProcessing || planChange.previewingPlan !== undefined;
  // Rupees only for now: the switch appears once a plan can be bought in dollars.
  const offersDollars = Object.values(catalog?.checkout ?? {}).some((currencies) => currencies?.includes("USD"));
  const confirmation = planChange.preview && catalog ? planChangeConfirmation(planChange.preview, catalog) : null;
  // A downgrade to a plan smaller than the team: the owner chooses who keeps a seat. Null: the team fits.
  const seatsOnNewPlan = planChange.preview?.seatsOnNewPlan ?? null;
  const teamSizeOnNewPlan = seatsOnNewPlan && seatsOnNewPlan.max !== null && seatsOnNewPlan.used > seatsOnNewPlan.max ? seatsOnNewPlan.max : null;

  // A workspace made before the paywall, or whose subscription ended or stopped being paid, can subscribe here.
  const hasPaymentFailed = sub?.status === "HALTED";
  const canSubscribe = isOwner && (!sub || hasSubscriptionEnded || hasPaymentFailed);
  // Free months from the Collabo team: they fix the plan, and the first charge waits until they end.
  const freePlan = canSubscribe ? freeMonthsOffer?.freePlan ?? null : null;
  const planToCheckOut = freePlan?.plan ?? planToSubscribe;
  const planPicked = canSubscribe ? catalog?.plans.find((pricingPlan) => pricingPlan.id === planToCheckOut) ?? null : null;
  const planPickedPrice = planPicked?.price
    ? `${formatPrice(planPicked.price[planCurrency], planCurrency)} a month${planCurrency === "INR" ? ` + ${catalog?.gstPercent ?? 18}% GST` : ""}`
    : "";
  const firstChargeDate = freePlan ? formatDate(freePlan.firstChargeAt) : null;
  const paymentTerms = firstChargeDate ? `Free until ${firstChargeDate}, then you pay ${planPickedPrice}.` : `You pay ${planPickedPrice}.`;
  // A team larger than the picked plan: the owner chooses who keeps a seat before paying. Null: the team fits.
  const seatsInUse = entitlements?.used.teamMembers ?? 0;
  const teamSizeOnPlanPicked =
    planPicked && planPicked.members.included !== null && seatsInUse > planPicked.members.included ? planPicked.members.included : null;

  function handleSubscribe() {
    if (!planPicked) return;
    if (teamSizeOnPlanPicked !== null) setIsChoosingSeats(true);
    else void workspaceSubscription.subscribe(planPicked.id, planCurrency);
  }

  return (
    <div className="space-y-5">
      <Card title="Your plan">
        {sub && plan ? (
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <div>
              <p className="text-base font-bold text-foreground">{plan.name}</p>
              <p className="text-xs text-muted-foreground">
                {SUBSCRIPTION_STATUS[sub.status]}
                {sub.currentPeriodEnd && sub.status === "ACTIVE" ? ` · renews ${formatDate(sub.currentPeriodEnd)}` : ""}
                {isInFreeMonths ? ` · free until ${formatDate(sub.trialEndsAt)}, then charged monthly` : ""}
              </p>
              {scheduledChange && scheduledChange.kind !== "KEEP" && scheduledPlanName && (
                <p className="mt-1 flex flex-wrap items-center gap-2 text-xs text-foreground">
                  {scheduledChange.kind === "UPGRADE"
                    ? `${scheduledPlanName} billing starts on ${formatDate(scheduledChange.effectiveAt)}.`
                    : `Changes to ${scheduledPlanName} on ${formatDate(scheduledChange.effectiveAt)}.`}
                  {scheduledChange.kind === "DOWNGRADE" && isOwner && (
                    <Button variant="outline" size="sm" disabled={isChangeInProgress} onClick={() => planChange.requestChange(sub.plan)}>
                      Keep {plan.name}
                    </Button>
                  )}
                </p>
              )}
            </div>
            {plan.price && (
              <p className="text-sm text-foreground">
                <span className="font-semibold">{formatPrice(plan.price[sub.currency], sub.currency)}</span>
                <span className="text-muted-foreground"> a month{sub.currency === "INR" ? ` + ${catalog?.gstPercent ?? 18}% GST` : ""}</span>
              </p>
            )}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            This workspace isn't on a paid plan yet. This month's usage is below; nothing is charged for it.
            {canSubscribe ? " Choose a plan below to subscribe." : ""}
          </p>
        )}
      </Card>

      <Card
        title={`${monthName(summary.period)} so far`}
        help={plan?.price ? "Usage over your plan is billed after the month ends: added to your next invoice when you pay by card, or sent as a payment link." : undefined}
      >
        <UsageMeters usage={summary.usage} plan={plan?.price ? plan : null} currency={currency} />
        {estimate && (
          <div className="mt-5 rounded-lg bg-muted/60 p-3 text-xs">
            {estimate.lines.length === 0 ? (
              <p className="text-muted-foreground">Nothing over your plan so far this month.</p>
            ) : (
              <dl className="space-y-1">
                {estimate.lines.map((l) => (
                  <div key={l.key} className="flex justify-between gap-3">
                    <dt className="text-muted-foreground">{LINE_LABEL[l.key]} · {formatCount(l.quantity, currency)} × {formatPrice(l.unitPrice, currency)}</dt>
                    <dd className="tabular-nums text-foreground">{formatMinor(l.amount, currency)}</dd>
                  </div>
                ))}
                {estimate.tax > 0 && (
                  <div className="flex justify-between gap-3">
                    <dt className="text-muted-foreground">GST {catalog?.gstPercent ?? 18}%</dt>
                    <dd className="tabular-nums text-foreground">{formatMinor(estimate.tax, currency)}</dd>
                  </div>
                )}
                <div className="flex justify-between gap-3 border-t pt-1 font-semibold">
                  <dt className="text-foreground">Over your plan so far</dt>
                  <dd className="tabular-nums text-foreground">{formatMinor(estimate.total, currency)}</dd>
                </div>
              </dl>
            )}
          </div>
        )}
      </Card>

      {catalog && (
        <Card title="Plans" help={PRICING_NOTE} action={offersDollars ? <CurrencyToggle value={planCurrency} onChange={setChosen} /> : undefined}>
          <PlanCards
            catalog={catalog}
            currency={planCurrency}
            current={sub ? sub.plan : null}
            selected={canSubscribe ? planToCheckOut : undefined}
            onSelect={canSubscribe && !freePlan && !workspaceSubscription.isProcessing ? setPlanToSubscribe : undefined}
          />
          {canSubscribe && (
            <div className="mt-4 flex flex-wrap items-center justify-end gap-3">
              <p className="text-xs text-muted-foreground">
                {freePlan && planPicked
                  ? `${planPicked.name} is free for ${freePlan.freeMonths} ${freePlan.freeMonths === 1 ? "month" : "months"}. You set up your payment method through Razorpay now; the first charge, ${planPickedPrice}, is on ${firstChargeDate}.`
                  : planPicked
                    ? `${planPickedPrice}, paid through Razorpay. The plan starts once the payment is confirmed.`
                    : "Choose a plan to subscribe."}
              </p>
              <Button disabled={!planPicked || workspaceSubscription.isProcessing} onClick={handleSubscribe}>
                {workspaceSubscription.isProcessing ? <Loader2 className="animate-spin" aria-hidden /> : null}
                {planPicked ? (freePlan ? `Start ${planPicked.name} free` : `Subscribe to ${planPicked.name}`) : "Subscribe"}
              </Button>
            </div>
          )}
          {changeablePlans.length > 0 && (
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              {changeablePlans.map((targetPlan) => {
                const isUpgrade = catalog.plans.indexOf(targetPlan) > currentPlanIndex;
                const isBusy = planChange.isProcessing || planChange.previewingPlan === targetPlan.id;
                return (
                  <Button
                    key={targetPlan.id}
                    variant={isUpgrade ? "default" : "outline"}
                    disabled={isChangeInProgress}
                    onClick={() => planChange.requestChange(targetPlan.id)}
                  >
                    {isBusy ? <Loader2 className="animate-spin" aria-hidden /> : null}
                    {isUpgrade ? "Upgrade" : "Downgrade"} to {targetPlan.name}
                  </Button>
                );
              })}
            </div>
          )}
        </Card>
      )}

      {summary.bills.length > 0 && (
        <Card title="Usage bills" help="Each month's usage over your plan, billed once the month is over.">
          <ul className="divide-y rounded-lg border">
            {summary.bills.map((b) => <BillRow key={b.id} bill={b} />)}
          </ul>
        </Card>
      )}

      {confirmation && teamSizeOnNewPlan !== null && planChange.preview && (
        <KeepSeatsDialog
          orgId={orgId}
          title={confirmation.title}
          points={confirmation.points}
          maxTeamMembers={teamSizeOnNewPlan}
          startsWhen={`on ${formatDate(planChange.preview.effectiveAt)}`}
          confirmLabel={confirmation.confirmLabel}
          onConfirm={(keepMemberIds) => void planChange.confirmChange(keepMemberIds)}
          onCancel={planChange.cancelChange}
        />
      )}
      {isChoosingSeats && planPicked && teamSizeOnPlanPicked !== null && (
        <KeepSeatsDialog
          orgId={orgId}
          title={`Subscribe to ${planPicked.name}?`}
          points={[paymentTerms]}
          maxTeamMembers={teamSizeOnPlanPicked}
          startsWhen="when you subscribe"
          confirmLabel="Continue to payment"
          onConfirm={(keepMemberIds) => {
            // Closed first: a dialog that is still open keeps the focus and makes the payment window unusable.
            setIsChoosingSeats(false);
            void workspaceSubscription.subscribe(planPicked.id, planCurrency, keepMemberIds);
          }}
          onCancel={() => setIsChoosingSeats(false)}
        />
      )}
      {confirmation && teamSizeOnNewPlan === null && (
        <ConfirmChangeDialog
          open
          title={confirmation.title}
          points={confirmation.points}
          confirmLabel={confirmation.confirmLabel}
          onConfirm={() => void planChange.confirmChange()}
          onCancel={planChange.cancelChange}
        />
      )}
    </div>
  );
}
