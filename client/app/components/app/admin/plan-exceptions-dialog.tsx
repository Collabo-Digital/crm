import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { useBillingPlans } from "~/hooks/use-billing";
import { PLAN_FEATURE_NAME } from "~/lib/plan-features";
import type { AdminUserMembership } from "~/services/admin.service";
import type { EntitlementOverrides, PlanFeature } from "~/types/api";

type LimitKey = "teamMembers" | "activeAutomations";
/** "plan": follows the plan, "unlimited", or a whole number typed by the super admin. */
type LimitChoice = "plan" | "unlimited" | string;
type FeatureChoice = "plan" | "on" | "off";

export const LIMIT_NAME: Record<LimitKey, string> = { teamMembers: "Team seats", activeAutomations: "Active automations" };
const LIMIT_KEYS = Object.keys(LIMIT_NAME) as LimitKey[];
const FEATURE_KEYS = Object.keys(PLAN_FEATURE_NAME) as PlanFeature[];
const SELECT_CLASS = "h-8 rounded-lg border border-input bg-background px-2 text-sm";
const isWholeNumber = (typed: string) => /^\d+$/.test(typed.trim());

function limitChoiceOf(storedLimit: number | null | undefined): LimitChoice {
  return storedLimit === undefined ? "plan" : storedLimit === null ? "unlimited" : String(storedLimit);
}

function featureChoiceOf(isStoredOn: boolean | undefined): FeatureChoice {
  return isStoredOn === undefined ? "plan" : isStoredOn ? "on" : "off";
}

/**
 * Collabo team only: one workspace's exceptions to its plan (more seats, a
 * feature its plan lacks). Anything left on "Plan default" is not stored.
 */
export function PlanExceptionsDialog({
  membership,
  isSaving,
  onSave,
  onClose,
}: {
  membership: AdminUserMembership;
  isSaving: boolean;
  onSave: (overrides: EntitlementOverrides | null) => void;
  onClose: () => void;
}) {
  const { data: billingCatalog } = useBillingPlans();
  const workspacePlan = billingCatalog?.plans.find((pricingPlan) => pricingPlan.id === membership.billingPlan);
  const storedOverrides = membership.entitlementOverrides;
  const [limitChoices, setLimitChoices] = useState(() =>
    Object.fromEntries(LIMIT_KEYS.map((limitKey) => [limitKey, limitChoiceOf(storedOverrides?.limits?.[limitKey])])) as Record<LimitKey, LimitChoice>,
  );
  const [featureChoices, setFeatureChoices] = useState(() =>
    Object.fromEntries(FEATURE_KEYS.map((feature) => [feature, featureChoiceOf(storedOverrides?.features?.[feature])])) as Record<PlanFeature, FeatureChoice>,
  );

  const isCustomLimit = (choice: LimitChoice) => choice !== "plan" && choice !== "unlimited";
  const hasInvalidNumber = LIMIT_KEYS.some((limitKey) => isCustomLimit(limitChoices[limitKey]) && !isWholeNumber(limitChoices[limitKey]));

  /** The choices as the server stores them; null when everything follows the plan. */
  function chosenOverrides(): EntitlementOverrides | null {
    const limits: NonNullable<EntitlementOverrides["limits"]> = {};
    for (const limitKey of LIMIT_KEYS) {
      const choice = limitChoices[limitKey];
      if (choice !== "plan") limits[limitKey] = choice === "unlimited" ? null : Number(choice.trim());
    }
    const features: NonNullable<EntitlementOverrides["features"]> = {};
    for (const feature of FEATURE_KEYS) {
      if (featureChoices[feature] !== "plan") features[feature] = featureChoices[feature] === "on";
    }
    const hasLimits = Object.keys(limits).length > 0;
    const hasFeatures = Object.keys(features).length > 0;
    if (!hasLimits && !hasFeatures) return null;
    return { ...(hasLimits ? { limits } : {}), ...(hasFeatures ? { features } : {}) };
  }

  const planLimitText = (limitKey: LimitKey) => {
    const planLimit = workspacePlan?.limits?.[limitKey];
    return planLimit === null ? "unlimited" : String(planLimit ?? "");
  };

  return (
    <Dialog open onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Plan exceptions for {membership.orgName}</DialogTitle>
          <DialogDescription>
            These replace the {workspacePlan?.name ?? "plan"} plan&apos;s rules for this workspace only. Anything left on &quot;Plan default&quot; follows the plan.
            {!membership.subscriptionStatus && " This workspace has not subscribed, so plan rules are not applied yet: everything is open unless set here."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-sm">
          {LIMIT_KEYS.map((limitKey) => {
            const choice = limitChoices[limitKey];
            const setChoice = (nextChoice: LimitChoice) => setLimitChoices((current) => ({ ...current, [limitKey]: nextChoice }));
            return (
              <div key={limitKey} className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {LIMIT_NAME[limitKey]} <span className="text-xs text-muted-foreground">({workspacePlan?.name}: {planLimitText(limitKey)})</span>
                </span>
                <span className="flex items-center gap-2">
                  <select
                    aria-label={LIMIT_NAME[limitKey]}
                    className={SELECT_CLASS}
                    value={isCustomLimit(choice) ? "custom" : choice}
                    onChange={(event) => setChoice(event.target.value === "custom" ? planLimitText(limitKey).replace("unlimited", "") : event.target.value)}
                  >
                    <option value="plan">Plan default</option>
                    <option value="unlimited">Unlimited</option>
                    <option value="custom">Custom</option>
                  </select>
                  {isCustomLimit(choice) && (
                    <Input
                      inputMode="numeric"
                      aria-label={`${LIMIT_NAME[limitKey]} number`}
                      className="h-8 w-20"
                      value={choice}
                      onChange={(event) => setChoice(event.target.value)}
                    />
                  )}
                </span>
              </div>
            );
          })}

          {FEATURE_KEYS.map((feature) => (
            <div key={feature} className="flex flex-wrap items-center justify-between gap-2">
              <span>
                {PLAN_FEATURE_NAME[feature]}{" "}
                <span className="text-xs text-muted-foreground">({workspacePlan?.name}: {workspacePlan?.features?.[feature] ? "on" : "off"})</span>
              </span>
              <select
                aria-label={PLAN_FEATURE_NAME[feature]}
                className={SELECT_CLASS}
                value={featureChoices[feature]}
                onChange={(event) => setFeatureChoices((current) => ({ ...current, [feature]: event.target.value as FeatureChoice }))}
              >
                <option value="plan">Plan default</option>
                <option value="on">On</option>
                <option value="off">Off</option>
              </select>
            </div>
          ))}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          {storedOverrides && (
            <Button variant="outline" disabled={isSaving} onClick={() => onSave(null)}>
              Clear all
            </Button>
          )}
          <Button disabled={isSaving || hasInvalidNumber} onClick={() => onSave(chosenOverrides())}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
