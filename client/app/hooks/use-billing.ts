import { useQuery } from "@tanstack/react-query";
import { billingService } from "~/services/billing.service";

export const billingKeys = {
  all: ["billing"] as const,
  plans: () => [...billingKeys.all, "plans"] as const,
  config: () => [...billingKeys.all, "config"] as const,
  pendingSubscription: () => [...billingKeys.all, "pending-subscription"] as const,
  onboardingPlan: () => [...billingKeys.all, "onboarding-plan"] as const,
  usage: (orgId: string) => [...billingKeys.all, "usage", orgId] as const,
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
