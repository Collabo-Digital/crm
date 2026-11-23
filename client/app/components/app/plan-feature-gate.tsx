import { Link } from "react-router";
import { Lock } from "lucide-react";

import { EmptyState } from "~/components/app/empty-state";
import { Button } from "~/components/ui/button";
import { usePlanFeature } from "~/hooks/use-billing";
import { useCurrentRole } from "~/hooks/use-current-role";
import { PLAN_FEATURE_NAME } from "~/lib/plan-features";
import type { PlanFeature } from "~/types/api";

/** What takes the place of a screen the workspace's plan does not include. */
export function PlanFeatureLock({ feature }: { feature: PlanFeature }) {
  const { role } = useCurrentRole();
  const isOwner = role === "OWNER";
  return (
    <div className="py-16">
      <EmptyState
        icon={Lock}
        title={`${PLAN_FEATURE_NAME[feature]} is not on your plan`}
        description={
          isOwner
            ? "Upgrade your plan to use it. Anything you already made is kept."
            : "Ask the workspace owner to upgrade the plan. Anything you already made is kept."
        }
        action={
          isOwner ? (
            <Button asChild>
              <Link to="/settings/billing">Upgrade plan</Link>
            </Button>
          ) : undefined
        }
      />
    </div>
  );
}

/**
 * Shows its children only when the plan includes `feature` (null: every plan
 * has it). Nothing is drawn while the plan is still loading, so the screen
 * never asks a route the server would refuse.
 */
export function PlanFeatureGate({ feature, children }: { feature: PlanFeature | null; children: React.ReactNode }) {
  const isIncluded = usePlanFeature(feature);
  if (feature === null || isIncluded === true) return <>{children}</>;
  if (isIncluded === undefined) return null;
  return <PlanFeatureLock feature={feature} />;
}
