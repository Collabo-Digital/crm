import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { FeatureKey, featureName, PLAN_UPGRADE_PREFIX } from './entitlements';
import { EntitlementsService } from './entitlements.service';
import { REQUIRE_FEATURE_KEY } from './require-feature.decorator';

/**
 * Enforces `@RequireFeature(...)`. Allow-by-default: routes without the
 * decorator are untouched and cost no query. The Collabo team is not held to
 * the plan, as with the read-only lock.
 *
 * The message prefix is matched by the client to show the upgrade prompt,
 * so keep it stable.
 */
@Injectable()
export class PlanFeatureGuard implements CanActivate {
    constructor(
        private readonly reflector: Reflector,
        private readonly entitlements: EntitlementsService,
    ) { }

    async canActivate(context: ExecutionContext): Promise<boolean> {
        // Undefined on a route that carries no @RequireFeature.
        const feature = this.reflector.getAllAndOverride<FeatureKey>(REQUIRE_FEATURE_KEY, [
            context.getHandler(),
            context.getClass(),
        ]);
        if (!feature) return true;

        const user = context.switchToHttp().getRequest<{ user?: JwtPayload }>().user;
        // OrgRequiredGuard answers for a request without a workspace.
        if (!user?.orgId) return true;
        // The Collabo team, also while logged in as the customer, so support can help on any plan.
        const isCollaboTeam = user.isSuperAdmin === true || !!user.impersonatedBy;
        if (isCollaboTeam) return true;

        const { features } = await this.entitlements.forOrg(user.orgId);
        if (features[feature]) return true;
        throw new ForbiddenException(`${PLAN_UPGRADE_PREFIX} ${featureName(feature)}`);
    }
}
