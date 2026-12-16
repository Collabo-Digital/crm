import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { PrismaService } from '../../prisma/prisma.service';
import { ACCESS_SELECT, workspaceActivation } from '../../organization/onboarding-data';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { NO_ORG_REQUIRED_KEY } from '../decorators/no-org-required.decorator';
import { JwtPayload } from '../interfaces/jwt-payload.interface';

/**
 * Deny-by-default: every authenticated route requires a JWT orgId unless
 * the handler/controller is marked @Public() or @NoOrgRequired().
 *
 * WHY: If a user has no organization (just signed up, hasn't created/joined
 * an org yet), their JWT contains orgId=undefined. When Prisma receives
 * organizationId=undefined, it IGNORES the filter and returns ALL records
 * from ALL organizations. This guard blocks that data leak / destructive write.
 *
 * Do NOT maintain a class-name allowlist — it goes stale and breaks under
 * minification. Opt out explicitly with @NoOrgRequired() instead.
 */
@Injectable()
export class OrgRequiredGuard implements CanActivate {
    constructor(private reflector: Reflector) {}

    canActivate(context: ExecutionContext): boolean {
        const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
            context.getHandler(),
            context.getClass(),
        ]);
        if (isPublic) return true;

        const noOrgRequired = this.reflector.getAllAndOverride<boolean>(NO_ORG_REQUIRED_KEY, [
            context.getHandler(),
            context.getClass(),
        ]);
        if (noOrgRequired) return true;

        const request = context.switchToHttp().getRequest();
        const user = request.user as JwtPayload | undefined;

        // No user — JwtAuthGuard handles unauthenticated requests
        if (!user) return true;

        if (!user.orgId) {
            throw new ForbiddenException(
                'You must create or join an organization before accessing this resource.',
            );
        }

        return true;
    }
}


// Match route definitions, never a client-provided URL prefix. Public callbacks
// and identity routes keep their existing independent verification.
@Injectable()
export class WorkspaceActivationGuard implements CanActivate {
    constructor(private reflector: Reflector, private db: PrismaService) {}

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const targets = [context.getHandler(), context.getClass()];
        if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets) ||
            this.reflector.getAllAndOverride<boolean>(NO_ORG_REQUIRED_KEY, targets)) return true;
        const req = context.switchToHttp().getRequest<{user?: JwtPayload; params?: {orgId?: string}}>();
        const id = req.user?.orgId;
        if (!id) return false;
        const controller = Reflect.getMetadata(PATH_METADATA, context.getClass());
        const action = Reflect.getMetadata(PATH_METADATA, context.getHandler());
        if (['billing/usage', 'billing/workspace', 'billing/collections'].includes(controller)) return true;
        if (controller === 'organization/settings' &&
            ['/', 'store-profile', 'store-profile/logo'].includes(action)) return true;
        if (controller === 'gst' && ['states', 'gstins', 'gstins/:id'].includes(action)) return true;

        // Membership and invitation routes may address a workspace by path.
        // Never let an active token unlock a different unpaid workspace.
        const ids = new Set([id]);
        if (req.params?.orgId) ids.add(req.params.orgId);
        for (const organizationId of ids) {
            const org = await this.db.organization.findUnique({
                where: { id: organizationId }, select: { ...ACCESS_SELECT, deletedAt: true },
            });
            if (!org || org.deletedAt || workspaceActivation(org) !== 'ready') {
                throw new ForbiddenException('Finish setup and confirm payment to use live workspace features.');
            }
        }
        return true;
    }
}
