import { ArrayMaxSize, IsArray, IsOptional, IsString } from 'class-validator';

export class SubscribeWorkspaceDto {
    /** A team larger than the plan paid for: the members who keep a seat. The rest become viewers. */
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(500)
    @IsString({ each: true })
    keepMemberIds?: string[];
}
