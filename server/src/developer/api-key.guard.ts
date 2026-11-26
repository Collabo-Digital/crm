import { createHash } from 'node:crypto';
import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata, UnauthorizedException, createParamDecorator } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { READ_ONLY_PREFIX } from '../billing/entitlements';
import { EntitlementsService } from '../billing/entitlements.service';
import { READING_METHODS } from '../billing/read-only-workspace.guard';
import { ApiCaller, ApiKeysService, ApiScope } from './api-keys.service';

const SCOPES_KEY = 'api-scopes';
/** The scope a public API route needs. */
export const RequireApiScope = (scope: ApiScope) => SetMetadata(SCOPES_KEY, scope);

type WithCaller = Request & { apiCaller?: ApiCaller };

/** The calling key's organization and scopes, set by ApiKeyGuard. */
export const Caller = createParamDecorator((_: unknown, ctx: ExecutionContext): ApiCaller => (ctx.switchToHttp().getRequest<WithCaller>()).apiCaller!);

const presentedKey = (req: Request): string | undefined => {
    const header = req.headers.authorization;
    return (typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : (req.headers['x-api-key'] as string | undefined))?.trim();
};

/**
 * Rate limit bucket for /public/v1: the key presented, so integrations that
 * share an address (Zapier, Make, a hosting provider) do not share a limit.
 * The throttler runs before ApiKeyGuard, so the key is not verified yet.
 */
export const apiKeyTracker = (req: Record<string, any>): string => {
    const raw = presentedKey(req as Request);
    return raw ? `api-key:${createHash('sha256').update(raw).digest('hex')}` : (req.ip as string);
};

/**
 * /public/v1: `Authorization: Bearer ck_live_…` (or `X-Api-Key`). Routes are
 * also @Public(), so the session guards stand aside; this is the only check.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
    constructor(
        private readonly keys: ApiKeysService,
        private readonly reflector: Reflector,
        private readonly entitlements: EntitlementsService,
    ) { }

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const req = context.switchToHttp().getRequest<WithCaller>();
        const raw = presentedKey(req);
        const caller = raw ? await this.keys.authenticate(raw) : null;
        if (!caller) throw new UnauthorizedException('Send a valid API key as “Authorization: Bearer ck_live_…”.');
        const scope = this.reflector.get<ApiScope | undefined>(SCOPES_KEY, context.getHandler());
        if (scope && !caller.scopes.includes(scope)) throw new ForbiddenException(`This API key does not have the ${scope} scope.`);
        // A read-only workspace (unpaid, or past its subscribe-by date): its keys can still read, but change nothing.
        if (!READING_METHODS.includes(req.method) && (await this.entitlements.isReadOnly(caller.organizationId))) {
            throw new ForbiddenException(
                `${READ_ONLY_PREFIX} this workspace has no active plan, so its API keys can only read. Its owner can choose a plan in Settings › Billing.`,
            );
        }
        req.apiCaller = caller;
        return true;
    }
}
