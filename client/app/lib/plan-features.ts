import type { PlanFeature } from "~/types/api";

/** How each plan feature is named on screen. Matches the server's FEATURES. */
export const PLAN_FEATURE_NAME: Record<PlanFeature, string> = {
  broadcasts: "Broadcasts",
  segments: "Customer segments",
  whatsappCalling: "WhatsApp calling",
  whatsappGroups: "WhatsApp groups",
};

/** Pages that belong to one plan feature: the whole page is locked without it. */
const PLAN_FEATURE_PAGES: { pathPrefix: string; feature: PlanFeature }[] = [
  { pathPrefix: "/campaigns/broadcasts", feature: "broadcasts" },
  { pathPrefix: "/campaigns/segments", feature: "segments" },
  { pathPrefix: "/inbox/groups", feature: "whatsappGroups" },
];

/** The plan feature a page needs, or null for a page every plan has. */
export function planFeatureForPath(pathname: string): PlanFeature | null {
  const page = PLAN_FEATURE_PAGES.find(({ pathPrefix }) => pathname === pathPrefix || pathname.startsWith(`${pathPrefix}/`));
  return page?.feature ?? null;
}
