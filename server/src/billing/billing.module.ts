import { TeamSandbox } from './team-sandbox';
import { AdminCollectionsController, OwnerCollectionsController } from './collections.controller';
import { SubscriptionLedger } from './subscription-ledger';
import { WorkspaceCheckoutController } from './workspace-checkout.controller';
import { WorkspaceCheckoutService } from './workspace-checkout.service';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { PrismaModule } from '../prisma/prisma.module';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';
import { BillingReconciler } from './billing.reconciler';
import { BillingUsageController } from './billing-usage.controller';
import { RazorpayService } from './razorpay.service';
import { UsageBillingService } from './usage-billing.service';
import { UsageMeter } from './usage-meter';
import { UsageService } from './usage.service';
import { RazorpayWebhookController } from './webhooks/razorpay-webhook.controller';

@Module({
    imports: [ConfigModule, PrismaModule],
    controllers: [
        AdminCollectionsController,
        OwnerCollectionsController,
        WorkspaceCheckoutController,
        BillingController,
        BillingUsageController,
        RazorpayWebhookController,
    ],
    providers: [
        TeamSandbox,
        SubscriptionLedger,
        WorkspaceCheckoutService,
        BillingService,
        RazorpayService,
        BillingReconciler,
        UsageMeter,
        UsageService,
        UsageBillingService,
    ],
    exports: [BillingService, UsageMeter],
})
export class BillingModule {}
