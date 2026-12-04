import { Controller, Get } from '@nestjs/common';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { SessionPayload } from '../auth/interfaces/jwt-payload.interface';
import { EntitlementsService } from './entitlements.service';

/** What the workspace's plan allows: for locked screens, the invite form and upgrade prompts. */
@Controller('billing/entitlements')
export class EntitlementsController {
    constructor(private readonly entitlements: EntitlementsService) { }

    /** Any member may read it: it decides what their own screens show. */
    @Get()
    summary(@CurrentUser() user: SessionPayload) {
        return this.entitlements.summary(user.orgId!);
    }
}
