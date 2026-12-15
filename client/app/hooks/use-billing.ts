import { useQuery } from "@tanstack/react-query";
import { billingService } from "~/services/billing.service";

export const billingKeys = {
  all: ["billing"] as const,
  plans: () => [...billingKeys.all, "plans"] as const,
  usage: (orgId: string) => [...billingKeys.all, "usage", orgId] as const,
};

/** Refresh readiness while the owner is on the page. Prices and consent are checked again at checkout. */
export function useBillingPlans() {
  return useQuery({ queryKey: billingKeys.plans(), queryFn: billingService.getPlans, staleTime: 15_000, refetchInterval: 60_000, refetchOnWindowFocus: true });
}

/** The organization's plan, this month's usage and its usage bills (owners and admins). */
export function useBillingUsage(orgId: string | null, enabled = true) {
  return useQuery({ queryKey: billingKeys.usage(orgId ?? ""), queryFn: billingService.getUsage, enabled: !!orgId && enabled });
}
