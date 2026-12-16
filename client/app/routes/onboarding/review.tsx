import { useEffect, useRef } from "react";
import { Link, Navigate } from "react-router";
import { ArrowLeft, Check, Loader2 } from "lucide-react";
import { WorkspaceCheckout } from "~/components/billing/workspace-checkout";
import { StepFrame } from "~/components/app/onboarding/step-frame";
import { Button } from "~/components/ui/button";
import { useOnboardingWizard, useUpdateOnboardingMutation, useWizardStep } from "~/hooks/use-onboarding";
import { useBillingUsage } from "~/hooks/use-billing";
import { handleMutationError } from "~/lib/handle-mutation-error";
import { businessSummary } from "~/lib/onboarding-business";
import { clearOnboardingDraft } from "~/lib/onboarding-draft";

export function meta() {
  return [{ title: "Review & activate | Collabo" }];
}

export default function ReviewStepPage() {
  const { userId, orgId, orgName, onboarding, audience } = useOnboardingWizard();
  const step = useWizardStep("review");
  const finish = useUpdateOnboardingMutation(orgId);
  const required = !!onboarding?.requiresPayment;
  const billing = useBillingUsage(orgId, required);
  const confirmed = billing.data?.subscription?.status === "ACTIVE";
  const busy = finish.isPending || step.isLeaving;
  const attempted = useRef<string | null>(null);

  // The server rechecks the paid cycle and both required steps under lock.
  // Run once per workspace, leaving a manual retry for a failed final save.
  const { mutate } = finish;
  useEffect(() => {
    if (!required || !confirmed || !orgId || onboarding?.status !== "IN_PROGRESS" ||
        busy || attempted.current === orgId) return;
    attempted.current = orgId;
    mutate({ finish: true }, { onSuccess: () => clearOnboardingDraft(userId) });
  }, [required, confirmed, orgId, onboarding?.status, busy, mutate, userId]);

  if (!onboarding || !orgId) return null;
  if (onboarding.status !== "IN_PROGRESS") return <Navigate to="/onboarding/done" replace />;

  function handleFinish() {
    mutate({ finish: true }, {
      onSuccess: () => clearOnboardingDraft(userId),
      onError: (error) => handleMutationError(error, "Could not confirm activation. Check your payment status."),
    });
  }

  return (
    <StepFrame
      title={required ? "Activate " + (orgName || "your workspace") : "Review your setup"}
      description={required
        ? "Your details are saved. Live tools unlock once Razorpay confirms your first payment."
        : "Check your details before finishing setup."}
      status="Details saved"
      exit={<Button variant="outline" disabled={busy} onClick={() => void step.exit()}>Save & sign out</Button>}
      footer={
        <>
          <Button variant="ghost" asChild>
            <Link to="/onboarding/business"><ArrowLeft aria-hidden /> Back</Link>
          </Button>
          {(!required || confirmed) && (
            <Button size="lg" disabled={busy} onClick={handleFinish}>
              {finish.isPending && <Loader2 className="animate-spin" aria-hidden />}
              {required ? "Activate workspace" : "Finish setup"}
            </Button>
          )}
        </>
      }
    >
      <div className="grid gap-4 rounded-xl border bg-card p-4 sm:grid-cols-2">
        {[
          ["Store details", orgName, "organization"],
          ["Business profile", businessSummary(onboarding.progress.businessProfile), "business"],
        ].map(([label, value, path]) => (
          <div key={path} className="flex min-w-0 items-center gap-3">
            <Check aria-hidden className="size-4 shrink-0 text-brand-forest" />
            <div className="min-w-0 flex-1">
              <p className="text-xs text-muted-foreground">{label}</p>
              <p className="truncate text-sm font-medium">{value || "Saved"}</p>
            </div>
            <Link className="text-sm underline underline-offset-4" aria-label={"Edit " + label} to={"/onboarding/" + path}>Edit</Link>
          </div>
        ))}
      </div>
      {finish.isError && <p role="alert">We couldn't finish activation. Retry below or <a className="underline" href="/contact">get help</a>. Please avoid paying again.</p>}
      {finish.isPending ? <p role="status">Activating your workspace…</p> :
        <WorkspaceCheckout key={orgId} orgId={orgId} onboarding />}
      <p className="text-sm text-muted-foreground">
        {audience === "team"
          ? "After activation, connect WhatsApp and Shopify or invite your team."
          : "After activation, add your first product. Switch to a team workspace to connect WhatsApp and Shopify."}
      </p>
    </StepFrame>
  );
}
