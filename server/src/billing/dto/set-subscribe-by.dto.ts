import { IsDateString, ValidateIf } from 'class-validator';

export class SetSubscribeByDto {
    /** The date the workspace must choose a plan by. Null: no deadline. */
    @ValidateIf((dto: SetSubscribeByDto) => dto.subscribeBy !== null)
    @IsDateString()
    subscribeBy: string | null;
}
