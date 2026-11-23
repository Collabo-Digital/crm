import { BillingPlan, SubscriptionStatus } from '@prisma/client';

interface FeatureRule {
    name: string;
    /** The plans that have it. Empty: nobody has it for now. */
    plans: BillingPlan[];
}

interface LimitRule {
    name: string;
    /** The most a workspace on each plan may have. Null: unlimited. */
    max: Record<BillingPlan, number | null>;
}

/**
 * What each plan may do. This file is the only place plan rules live: the
 * server's checks, the client's locked screens and the pricing cards all read it.
 *
 * On/off per plan. To lock a feature: add a line here, then @RequireFeature
 * on its controller or route.
 */
export const FEATURES = {
    // Broadcasts and segments read each other's data: keep them on the same plans.
    broadcasts: { name: 'Broadcasts', plans: [BillingPlan.GROWTH, BillingPlan.ADVANCE] },
    segments: { name: 'Customer segments', plans: [BillingPlan.GROWTH, BillingPlan.ADVANCE] },
    whatsappCalling: { name: 'WhatsApp calling', plans: [BillingPlan.GROWTH, BillingPlan.ADVANCE] },
    whatsappGroups: { name: 'WhatsApp groups', plans: [BillingPlan.GROWTH, BillingPlan.ADVANCE] },
} satisfies Record<string, FeatureRule>;

/** Hard stops per plan. Paid allowances (billed, never blocked) stay in pricing.ts. */
export const LIMITS = {
    teamMembers: { name: 'team members', max: { BASIC: 5, GROWTH: 10, ADVANCE: null } },
    // Automations the customer built. The ones Collabo sets up for them do not count.
    activeAutomations: { name: 'active automations', max: { BASIC: 3, GROWTH: null, ADVANCE: null } },
} satisfies Record<string, LimitRule>;

export type FeatureKey = keyof typeof FEATURES;
export type LimitKey = keyof typeof LIMITS;

/** One workspace's exceptions to its plan, stored on organizations.entitlement_overrides. */
export interface EntitlementOverrides {
    features?: Partial<Record<FeatureKey, boolean>>;
    limits?: Partial<Record<LimitKey, number | null>>;
}

export interface Entitlements {
    plan: BillingPlan;
    features: Record<FeatureKey, boolean>;
    limits: Record<LimitKey, number | null>;
}

/** The client matches on these, so keep them stable. */
export const PLAN_UPGRADE_PREFIX = 'Plan upgrade required:';
export const PLAN_LIMIT_PREFIX = 'Plan limit reached:';
export const READ_ONLY_PREFIX = 'Workspace is read-only:';

/** How long a workspace made before the paywall has to choose a plan, counted from the day the countdown is started. */
export const SUBSCRIBE_BY_DAYS = 30;

/** Days before the subscribe-by date that the owner is emailed a reminder. */
export const SUBSCRIBE_BY_REMINDER_DAYS = [14, 3, 1];

/**
 * A subscription that no longer pays for its workspace: it ended, or Razorpay
 * gave up charging it. The workspace is read-only until its owner subscribes again.
 */
export const UNPAID_SUBSCRIPTION_STATUSES: SubscriptionStatus[] = [
    SubscriptionStatus.CANCELLED,
    SubscriptionStatus.COMPLETED,
    SubscriptionStatus.EXPIRED,
    SubscriptionStatus.HALTED,
];

const featureRules: Record<string, FeatureRule> = FEATURES;
const limitRules: Record<string, LimitRule> = LIMITS;

export const featureName = (feature: FeatureKey): string => featureRules[feature].name;

/**
 * What a workspace may do: its plan's rules, then its own exceptions on top.
 * A workspace that never subscribed (made before the paywall) has no plan
 * rules applied: everything is open until an exception says otherwise.
 */
export function resolveEntitlements(
    plan: BillingPlan,
    hasSubscribed: boolean,
    overrides: EntitlementOverrides | null,
): Entitlements {
    const features: Record<string, boolean> = {};
    for (const [key, rule] of Object.entries(featureRules)) {
        features[key] = hasSubscribed ? rule.plans.includes(plan) : rule.plans.length > 0;
    }
    const limits: Record<string, number | null> = {};
    for (const [key, rule] of Object.entries(limitRules)) {
        limits[key] = hasSubscribed ? rule.max[plan] : null;
    }
    return {
        plan,
        features: { ...features, ...overrides?.features } as Entitlements['features'],
        limits: { ...limits, ...overrides?.limits } as Entitlements['limits'],
    };
}

/** Keeps only the keys the catalogue knows, with the right kind of value. Null: no exceptions. */
export function cleanOverrides(input: unknown): EntitlementOverrides | null {
    if (!input || typeof input !== 'object') return null;
    const { features, limits } = input as { features?: unknown; limits?: unknown };
    const cleanedFeatures: Record<string, boolean> = {};
    const cleanedLimits: Record<string, number | null> = {};
    for (const [key, value] of entriesOf(features)) {
        if (key in featureRules && typeof value === 'boolean') cleanedFeatures[key] = value;
    }
    for (const [key, value] of entriesOf(limits)) {
        const isValidMax = value === null || (typeof value === 'number' && Number.isInteger(value) && value >= 0);
        if (key in limitRules && isValidMax) cleanedLimits[key] = value;
    }
    const hasFeatures = Object.keys(cleanedFeatures).length > 0;
    const hasLimits = Object.keys(cleanedLimits).length > 0;
    if (!hasFeatures && !hasLimits) return null;
    return {
        ...(hasFeatures ? { features: cleanedFeatures } : {}),
        ...(hasLimits ? { limits: cleanedLimits } : {}),
    } as EntitlementOverrides;
}

function entriesOf(value: unknown): [string, unknown][] {
    return value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [];
}
