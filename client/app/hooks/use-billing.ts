import { useQuery } from "@tanstack/react-query";
import { billingService } from "~/services/billing.service";
import { useAuthStore } from "~/stores/auth.store";
import type { PlanFeature } from "~/types/api";

export const billingKeys = {
  all: ["billing"] as const,
  plans: () => [...billingKeys.all, "plans"] as const,
  config: () => [...billingKeys.all, "config"] as const,
  pendingSubscription: () => [...billingKeys.all, "pending-subscription"] as const,
  onboardingPlan: () => [...billingKeys.all, "onboarding-plan"] as const,
  usage: (orgId: string) => [...billingKeys.all, "usage", orgId] as const,
  entitlements: (orgId: string) => [...billingKeys.all, "entitlements", orgId] as const,
};

/** The price list. It changes with a deploy, not while the page is open. */
export function useBillingPlans() {
  return useQuery({ queryKey: billingKeys.plans(), queryFn: billingService.getPlans, staleTime: 30 * 60_000 });
}

/** Whether the paywall is on. It changes with a deploy, not while the page is open. */
export function useBillingConfig() {
  return useQuery({ queryKey: billingKeys.config(), queryFn: billingService.getConfig, staleTime: 30 * 60_000 });
}

/**
 * The subscription a user holds before their workspace exists. It is never
 * refetched in the background: the server clears it while the Organization
 * step is saving, and a refetch then would send the user back to the Plan step.
 */
export function usePendingSubscription(enabled: boolean) {
  return useQuery({
    queryKey: billingKeys.pendingSubscription(),
    queryFn: billingService.getPendingStatus,
    enabled,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/** The free months the Collabo team gave this user, for the Plan step. */
export function useOnboardingPlan() {
  return useQuery({ queryKey: billingKeys.onboardingPlan(), queryFn: billingService.getOnboardingPlan });
}

/** The organization's plan, this month's usage and its usage bills (owners and admins). */
export function useBillingUsage(orgId: string | null, enabled = true) {
  return useQuery({ queryKey: billingKeys.usage(orgId ?? ""), queryFn: billingService.getUsage, enabled: !!orgId && enabled });
}

/**
 * What the workspace's plan allows (any member). Never served from cache: the
 * seats in use change with every invitation, role change and removal, so each
 * screen that opens reads them again.
 */
export function useEntitlements(orgId: string | null) {
  return useQuery({ queryKey: billingKeys.entitlements(orgId ?? ""), queryFn: billingService.getEntitlements, enabled: !!orgId, staleTime: 0 });
}

/**
 * Whether the workspace's plan includes a feature (null: every plan has it).
 * Undefined until the answer is known, so a screen neither flashes locked nor
 * asks a route the server would refuse. When the plan cannot be read, the
 * screen is shown and the server decides. Cached for five minutes: a plan
 * changes rarely, and subscribing or changing plan reloads it.
 */
export function usePlanFeature(feature: PlanFeature | null): boolean | undefined {
  const currentOrgId = useAuthStore((state) => state.currentOrgId);
  // The Collabo team, also while logged in as the customer: the server does not hold them to the plan.
  const isCollaboTeam = useAuthStore((state) => state.user?.isSuperAdmin === true || !!state.impersonatedBy);
  const { data: entitlements, isError: isPlanUnreadable } = useQuery({
    queryKey: billingKeys.entitlements(currentOrgId ?? ""),
    queryFn: billingService.getEntitlements,
    enabled: !!currentOrgId && feature !== null && !isCollaboTeam,
    staleTime: 5 * 60_000,
  });
  if (feature === null || isCollaboTeam || isPlanUnreadable) return true;
  return entitlements?.features[feature];
}
