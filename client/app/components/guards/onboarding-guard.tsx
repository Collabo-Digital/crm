import { Navigate, useLocation } from "react-router";

import { useOnboardingWizard } from "~/hooks/use-onboarding";
import { readTokenOrgId } from "~/lib/jwt";
import { onboardingStepFromPath } from "~/lib/onboarding-steps";
import { getLandingPath } from "~/lib/sections";
import { useAuthStore } from "~/stores/auth.store";

/** The wizard's entry point: it forwards to the step to resume at. */
const RESUME = "/onboarding";

/** The pages open before a workspace exists: the entry point and the two steps that lead to creating one. */
const BEFORE_WORKSPACE = new Set(["onboarding", "choose-plan", "welcome", "organization"]);

/**
 * Protects /onboarding/* routes.
 *
 * - Not authenticated → /auth/login
 * - /onboarding/choose-plan → open only while billing is required and no workspace exists
 * - No workspace yet → only the entry point, Welcome and Organization open;
 *   any later step goes back to the entry point
 * - Has a workspace → the wizard is its owner's, while it is still in setup:
 *   a member who isn't the owner, a session not yet scoped to the workspace
 *   (AuthGuard does that), or a finished workspace all go to the app
 */
export function OnboardingGuard({ children }: { children: React.ReactNode }) {
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const accessToken = useAuthStore((state) => state.accessToken);
  const hasWorkspace = useAuthStore((state) => state.organizations.length > 0);
  const { orgId, onboarding, stepIndex, isLoading, isError, billingRequired, isSubscribed, isBillingLoading } =
    useOnboardingWizard();
  const { pathname } = useLocation();
  const page = pathname.replace(/\/+$/, "").split("/").pop() ?? "";

  if (!isAuthenticated) {
    return <Navigate to="/auth/login" replace />;
  }

  const openingSetup = (
    <div className="flex min-h-svh items-center justify-center bg-surface-sunken">
      <p role="status" className="text-body text-muted-foreground">
        Opening setup…
      </p>
    </div>
  );

  if (!hasWorkspace) {
    if (isBillingLoading) return openingSetup;
    // The Plan step exists only while billing is required.
    if (page === "choose-plan" && !billingRequired) return <Navigate to={RESUME} replace />;
    // Nothing else opens until a plan is subscribed to.
    if (billingRequired && !isSubscribed && page !== "choose-plan") {
      return <Navigate to="/onboarding/choose-plan" replace />;
    }
    return BEFORE_WORKSPACE.has(page) ? <>{children}</> : <Navigate to={RESUME} replace />;
  }

  // A workspace already carries its plan: the Plan step is behind it.
  if (page === "choose-plan") return <Navigate to={RESUME} replace />;

  if (!orgId || readTokenOrgId(accessToken) !== orgId || isError) {
    return <Navigate to={getLandingPath()} replace />;
  }

  if (isLoading || !onboarding) {
    // Welcome and Organization stay mounted: saving Organization is what
    // creates the workspace, and unmounting the form mid-save would drop it.
    if (page === "welcome" || page === "organization") return <>{children}</>;
    return openingSetup;
  }

  // Once setup is finished only the completion page is left. Review is let
  // through because finishing happens on it: it hands over to that page itself.
  if (onboarding.status !== "IN_PROGRESS" && page !== "done" && page !== "review") {
    return <Navigate to={getLandingPath()} replace />;
  }

  // A step this workspace doesn't have: the channel and team steps of a "Just me" workspace.
  if (onboardingStepFromPath(pathname) && stepIndex === -1) {
    return <Navigate to={RESUME} replace />;
  }

  return <>{children}</>;
}
