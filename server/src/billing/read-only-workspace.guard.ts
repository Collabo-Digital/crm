import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { NO_ORG_REQUIRED_KEY } from '../auth/decorators/no-org-required.decorator';
import { IS_PUBLIC_KEY } from '../auth/decorators/public.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { READ_ONLY_PREFIX } from './entitlements';
import { EntitlementsService } from './entitlements.service';

/** Requests that only read: they are never refused. */
export const READING_METHODS = ['GET', 'HEAD', 'OPTIONS'];

/**
 * A workspace whose subscription no longer pays for it, or that never
 * subscribed and is past its subscribe-by date, is read-only: its people can
 * still sign in, see everything and reach Billing to pay, but every request
 * that changes something is refused.
 *
 * Not refused:
 *   - reading (GET);
 *   - routes outside a workspace's data, which are the ones marked
 *     @NoOrgRequired or @Public: sign-in, the user's own profile, creating or
 *     deleting a workspace, and billing itself, so the owner can pay;
 *   - the Collabo team, also while logged in as the customer, so support can
 *     help a locked customer.
 *
 * The message prefix is matched by the client, so keep it stable.
 */
@Injectable()
export class ReadOnlyWorkspaceGuard implements CanActivate {
    constructor(
        private readonly reflector: Reflector,
        private readonly entitlements: EntitlementsService,
    ) { }

    async canActivate(context: ExecutionContext): Promise<boolean> {
        if (context.getType() !== 'http') return true;
        const request = context.switchToHttp().getRequest<{ method: string; user?: JwtPayload; params?: { orgId?: string } }>();
        if (READING_METHODS.includes(request.method)) return true;

        const user = request.user;
        if (!user?.orgId) return true;
        const isCollaboTeam = user.isSuperAdmin === true || !!user.impersonatedBy;
        if (isCollaboTeam) return true;

        const routeAndController = [context.getHandler(), context.getClass()];
        const isOutsideWorkspaceData =
            this.reflector.getAllAndOverride<boolean>(NO_ORG_REQUIRED_KEY, routeAndController) ||
            this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, routeAndController);
        if (isOutsideWorkspaceData) return true;

        // Team routes name their workspace in the URL, and it may not be the one the person is signed in to.
        const workspaceBeingChanged = request.params?.orgId ?? user.orgId;
        if (!(await this.entitlements.isReadOnly(workspaceBeingChanged))) return true;
        throw new ForbiddenException(
            `${READ_ONLY_PREFIX} this workspace has no active plan, so nothing can be changed. Its owner can choose a plan in Settings › Billing.`,
        );
    }
}
