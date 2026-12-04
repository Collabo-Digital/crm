import { SetMetadata } from '@nestjs/common';

import type { FeatureKey } from './entitlements';

export const REQUIRE_FEATURE_KEY = 'requireFeature';

/**
 * Tie a controller (or one route) to a plan feature from entitlements.ts.
 * `PlanFeatureGuard` refuses the request when the workspace's plan lacks it.
 */
export const RequireFeature = (feature: FeatureKey) => SetMetadata(REQUIRE_FEATURE_KEY, feature);
