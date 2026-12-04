import { ArrayMaxSize, IsArray, IsOptional, IsString } from 'class-validator';

import { PlanChangeDto } from './plan-change.dto';

export class StartPlanChangeDto extends PlanChangeDto {
    /** A downgrade over the new plan's team size: the members who keep a seat. The rest become viewers. */
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(500)
    @IsString({ each: true })
    keepMemberIds?: string[];
}
