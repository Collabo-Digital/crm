import { BillingPlan } from '@prisma/client';
import { IsIn } from 'class-validator';

export class PlanChangeDto {
    /** Enterprise is arranged with the Collabo team, never changed here. */
    @IsIn([BillingPlan.BASIC, BillingPlan.GROWTH])
    plan: BillingPlan;
}
