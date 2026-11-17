import { BillingPlan } from '@prisma/client';
import { IsEmail, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class CreateFreePlanGrantDto {
    @IsEmail()
    email: string;

    /** Enterprise is set up by contract, so it is never granted here. */
    @IsIn([BillingPlan.BASIC, BillingPlan.GROWTH])
    plan: BillingPlan;

    @IsInt()
    @Min(1)
    @Max(24)
    freeMonths: number;

    @IsOptional()
    @IsString()
    @MaxLength(500)
    note?: string;
}
