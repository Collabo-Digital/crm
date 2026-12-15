import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ALLOW_IMPERSONATED_KEY, IS_SUPER_ADMIN_KEY } from '../decorators/super-admin.decorator';
import { JwtPayload } from '../interfaces/jwt-payload.interface';

/**
 * The separate staff console accepts only an approved passkey session.
 * No merchant JWT, including pre-cutover super admins, can reach historical
 * platform tools. Existing support sessions retain only the validated exit.
 */
@Injectable()
export class SuperAdminGuard implements CanActivate {
    constructor(private reflector: Reflector) { }

    canActivate(context: ExecutionContext): boolean {
        const required = this.reflector.getAllAndOverride<boolean>(IS_SUPER_ADMIN_KEY, [
            context.getHandler(),
            context.getClass(),
        ]);
        if (!required) return true;

        const user = context.switchToHttp().getRequest<{ user: JwtPayload }>().user;

        const allowImpersonated = this.reflector.get<boolean>(
            ALLOW_IMPERSONATED_KEY,
            context.getHandler(),
        );
        if (allowImpersonated && user?.impersonatedBy && user.impersonatorSid && user.sid) return true;

        throw new ForbiddenException('Use the separate staff console');
    }
}
