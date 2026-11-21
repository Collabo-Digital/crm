import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { UserRole } from '@prisma/client';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import type { SessionPayload } from '../auth/interfaces/jwt-payload.interface';
import { PlanChangeDto } from './dto/plan-change.dto';
import { StartPlanChangeDto } from './dto/start-plan-change.dto';
import { VerifyOnboardingCheckoutDto } from './dto/verify-onboarding-checkout.dto';
import { PlanChangeService } from './plan-change.service';

/** Settings → Billing: upgrade or downgrade the workspace's plan. Only its owner pays for it. */
@Controller('billing/plan-change')
@Roles(UserRole.OWNER)
export class PlanChangeController {
    constructor(private readonly planChanges: PlanChangeService) { }

    /** What the change costs today and when it starts, for the confirmation box. */
    @Get('preview')
    async preview(@CurrentUser() user: SessionPayload, @Query() query: PlanChangeDto) {
        const quote = await this.planChanges.preview(user.orgId!, query.plan);
        return {
            kind: quote.kind,
            fromPlan: quote.fromPlan,
            toPlan: quote.toPlan,
            currency: quote.currency,
            amountDue: quote.amountDue,
            effectiveAt: quote.effectiveAt,
            overageOnNewPlan: quote.overageOnNewPlan,
            seatsOnNewPlan: quote.seatsOnNewPlan,
        };
    }

    @Post()
    start(@CurrentUser() user: SessionPayload, @Body() dto: StartPlanChangeDto) {
        return this.planChanges.start(user.orgId!, user.sub, dto.plan, dto.keepMemberIds);
    }

    @Post('verify')
    verify(@CurrentUser() user: SessionPayload, @Body() dto: VerifyOnboardingCheckoutDto) {
        return this.planChanges.verify(user.orgId!, dto);
    }
}
