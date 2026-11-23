import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { PrismaModule } from '../prisma/prisma.module';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';
import { BillingReconciler } from './billing.reconciler';
import { BillingUsageController } from './billing-usage.controller';
import { EntitlementsController } from './entitlements.controller';
import { EntitlementsService } from './entitlements.service';
import { PlanChangeController } from './plan-change.controller';
import { PlanChangeService } from './plan-change.service';
import { RazorpayService } from './razorpay.service';
import { UsageBillingService } from './usage-billing.service';
import { UsageMeter } from './usage-meter';
import { UsageService } from './usage.service';
import { RazorpayWebhookController } from './webhooks/razorpay-webhook.controller';
import { SubscribeByReminders } from './subscribe-by-reminders';

@Module({
    imports: [ConfigModule, PrismaModule],
    controllers: [BillingController, BillingUsageController, RazorpayWebhookController, PlanChangeController, EntitlementsController],
    providers: [BillingService, RazorpayService, BillingReconciler, UsageMeter, UsageService, UsageBillingService, PlanChangeService, EntitlementsService, SubscribeByReminders],
    exports: [BillingService, UsageMeter, EntitlementsService],
})
export class BillingModule { }
