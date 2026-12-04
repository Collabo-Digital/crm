import { BadRequestException, Body, Controller, Get, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { NoOrgRequired } from '../auth/decorators/no-org-required.decorator';
import { AllowImpersonated, SuperAdmin } from '../auth/decorators/super-admin.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { AccessRequestsService } from '../auth/access-requests.service';
import { AuthService } from '../auth/auth.service';
import { ApproveAccessRequestDto } from '../auth/dto/access-request.dto';
import { AdminService } from './admin.service';
import { ImpersonateDto } from './dto/impersonate.dto';
import { QueryAccessRequestsDto } from './dto/query-access-requests.dto';
import { QueryUsersDto } from './dto/query-users.dto';

/**
 * Collabo-team-only endpoints. Every route is gated by `SuperAdminGuard`,
 * which is registered globally and reads the `@SuperAdmin()` metadata applied
 * at the class level here.
 *
 * `stop-impersonating` is reachable with an impersonation token too — it is
 * marked `@AllowImpersonated()`, so the guard accepts `JwtPayload.impersonatedBy`
 * as a sibling credential on that route only. The underlying service
 * re-validates the super admin via that claim before issuing any new tokens.
 *
 * @NoOrgRequired: super admins operate across tenants and may have no orgId.
 */
@Controller('admin')
@SuperAdmin()
@NoOrgRequired()
export class AdminController {
    constructor(
        private readonly admin: AdminService,
        private readonly auth: AuthService,
        private readonly accessRequests: AccessRequestsService,
    ) { }

    @Get('users')
    list(@Query() query: QueryUsersDto) {
        return this.admin.listUsers(query);
    }

    @Get('users/:userId')
    detail(@Param('userId') userId: string) {
        return this.admin.getUserDetail(userId);
    }

    @Post('users/:userId/impersonate')
    impersonate(
        @Param('userId') userId: string,
        @Body() dto: ImpersonateDto,
        @CurrentUser() user: JwtPayload,
        @Req() req: Request,
    ) {
        // Only a real super admin can start impersonating — block nested impersonation.
        if (!user.isSuperAdmin) {
            throw new BadRequestException('Already impersonating. Exit the current session first.');
        }
        return this.auth.startImpersonation(
            user.sub,
            userId,
            dto.orgId,
            req.headers['user-agent'] as string | undefined,
            req.ip,
            user.sid,
        );
    }

    @Post('stop-impersonating')
    @AllowImpersonated()
    stop(@CurrentUser() user: JwtPayload) {
        const superAdminId = user.impersonatedBy;
        if (!superAdminId) {
            throw new BadRequestException('No active impersonation session');
        }
        return this.auth.stopImpersonation(superAdminId, {
            sid: user.sid,
            targetUserId: user.sub,
            impersonatorSid: user.impersonatorSid,
        });
    }

    @Patch('users/:userId/soft-delete')
    softDelete(@Param('userId') userId: string) {
        return this.admin.softDeleteUser(userId);
    }

    @Patch('users/:userId/reactivate')
    reactivate(@Param('userId') userId: string) {
        return this.admin.reactivateUser(userId);
    }

    @Post('users/:userId/force-verify-email')
    forceVerifyEmail(@Param('userId') userId: string) {
        return this.admin.forceVerifyEmail(userId);
    }

    @Post('users/:userId/force-logout')
    forceLogout(@Param('userId') userId: string) {
        return this.admin.forceLogout(userId);
    }

    // ─── Waitlist ───

    @Get('access-requests')
    listAccessRequests(@Query() query: QueryAccessRequestsDto) {
        return this.accessRequests.list(query);
    }

    @Post('access-requests/:requestId/approve')
    approveAccessRequest(
        @Param('requestId') requestId: string,
        @CurrentUser() user: JwtPayload,
        @Body() dto: ApproveAccessRequestDto,
    ) {
        return this.accessRequests.approve(requestId, user.sub, dto);
    }

    @Post('access-requests/:requestId/reject')
    rejectAccessRequest(@Param('requestId') requestId: string, @CurrentUser() user: JwtPayload) {
        return this.accessRequests.reject(requestId, user.sub);
    }

    @Post('access-requests/:requestId/resend')
    resendAccessLink(@Param('requestId') requestId: string) {
        return this.accessRequests.resendLink(requestId);
    }
}
