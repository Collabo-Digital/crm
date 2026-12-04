import { AccessRequestStatus } from '@prisma/client';
import { IsEnum, IsOptional } from 'class-validator';
import { QueryUsersDto } from './query-users.dto';

/** `GET /admin/access-requests`: the users list's page, limit and search, plus a status tab. */
export class QueryAccessRequestsDto extends QueryUsersDto {
    @IsOptional() @IsEnum(AccessRequestStatus) status?: AccessRequestStatus;
}
