import { BillingPlan } from '@prisma/client';
import { IsEmail, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';
import { NormalizeEmail } from '../../common/utils/email.util';

export class RequestAccessDto {
    @IsString() @MinLength(1) @MaxLength(50) firstName: string;
    @IsString() @MinLength(1) @MaxLength(50) lastName: string;
    @NormalizeEmail() @IsEmail() email: string;
    /** As typed, with its country code: digits, spaces, +, brackets and dashes. */
    @Matches(/^\+?[\d\s()-]{8,20}$/, { message: 'Enter the full phone number with its country code.' })
    phone: string;
    @IsString() @MinLength(1) @MaxLength(100) companyName: string;
    @IsOptional() @IsString() @MaxLength(200) website?: string;
}

export class ActivateAccountDto {
    @IsString() token: string;
    @IsString() @MinLength(8) password: string;
}

/** Free months go with an approval as a pair, or not at all. Enterprise is set up by contract. */
export class ApproveAccessRequestDto {
    @ValidateIf((dto: ApproveAccessRequestDto) => dto.freeMonths !== undefined)
    @IsIn([BillingPlan.BASIC, BillingPlan.GROWTH])
    freePlan?: BillingPlan;

    @ValidateIf((dto: ApproveAccessRequestDto) => dto.freePlan !== undefined)
    @IsInt() @Min(1) @Max(24)
    freeMonths?: number;
}
