import { Body, Controller, ForbiddenException, Post } from '@nestjs/common';
import { IsIn, Matches } from 'class-validator';
import { UserRole } from '@prisma/client';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import type { SessionPayload } from '../auth/interfaces/jwt-payload.interface';
import { WorkspaceCheckoutService } from './workspace-checkout.service';

class ChoosePlan {
    @IsIn(['BASIC', 'GROWTH']) plan: 'BASIC' | 'GROWTH';
}
class Confirmation {
    @Matches(/^pay_[a-zA-Z0-9]{1,64}$/) paymentId: string;
    @Matches(/^sub_[a-zA-Z0-9]{1,64}$/) subscriptionId: string;
    @Matches(/^[a-f0-9]{64}$/) signature: string;
}

@Controller('billing/workspace')
@Roles(UserRole.OWNER)
export class WorkspaceCheckoutController {
    constructor(private readonly checkout: WorkspaceCheckoutService) {}
    private workspace(user: SessionPayload) {
        if (!user.orgId || user.role !== UserRole.OWNER || user.impersonatedBy || !user.emailVerified) {
            throw new ForbiddenException('A verified workspace owner must manage billing.');
        }
        return user.orgId;
    }
    @Post('checkout')
    start(@CurrentUser() user: SessionPayload, @Body() data: ChoosePlan) {
        return this.checkout.start(this.workspace(user), data.plan);
    }
    @Post('confirm')
    async confirm(@CurrentUser() user: SessionPayload, @Body() data: Confirmation) {
        return { status: await this.checkout.refresh(this.workspace(user), data) };
    }
    @Post('refresh')
    async refresh(@CurrentUser() user: SessionPayload) {
        return { status: await this.checkout.refresh(this.workspace(user)) };
    }
}
