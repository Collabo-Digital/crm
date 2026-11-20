import { IsObject, IsOptional } from 'class-validator';

/** A workspace's exceptions to its plan. Unknown keys are dropped by the service; null clears them. */
export class SetEntitlementOverridesDto {
    @IsOptional()
    @IsObject()
    overrides?: Record<string, unknown> | null;
}
