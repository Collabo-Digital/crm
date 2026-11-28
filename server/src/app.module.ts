import { Module, OnApplicationShutdown } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { ServeStaticModule } from '@nestjs/serve-static';
import { ScheduleModule } from '@nestjs/schedule';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { BullModule } from '@nestjs/bullmq';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import type { Response } from 'express';
import { join } from 'path';
import { BullMQOtel } from 'bullmq-otel';

import { SERVICE_NAME, shutdownTracing } from './instrumentation';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import configuration from './config/configuration';
import { validationSchema } from './config/validation.schema';
import { GlobalExceptionFilter } from './common/filters/http-exception.filter';
import { spaStaticOptions } from './common/utils/spa-headers.util';
import { ResponseInterceptor } from './common/interceptors/response.interceptor';
import { PrismaExceptionFilter } from './common/filters/prisma-exception.filter';
import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './redis/redis.module';
import { RateLimitModule } from './rate-limit/rate-limit.module';
import { FxModule } from './common/fx/fx.module';
import { AuthModule } from './auth/auth.module';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { UserThrottlerGuard } from './auth/user-throttler.guard';
import { RolesGuard } from './auth/roles.guard';
import { OrgRequiredGuard } from './auth/guards/org-required.guard';
import { VendorAccessGuard } from './auth/guards/vendor-access.guard';
import { InfluencerAccessGuard } from './auth/guards/influencer-access.guard';
import { PermissionsGuard } from './auth/guards/permissions.guard';
import { SectionAccessGuard } from './auth/guards/section-access.guard';
import { SuperAdminGuard } from './auth/guards/super-admin.guard';
import { UserModule } from './user/user.module';
import { OrganizationModule } from './organization/organization.module';
import { OrganizationSettingsModule } from './organization-settings/organization-settings.module';
import { InwardSupplyModule } from './inward-supply/inward-supply.module';
import { EmailModule } from './email/email.module';
import { ChannelModule } from './channel/channel.module';
import { OrderModule } from './order/order.module';
import { DraftOrderModule } from './draft-order/draft-order.module';
import { ProductModule } from './product/product.module';
import { CustomerModule } from './customer/customer.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { PosReportsModule } from './pos/reports/pos-reports.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { GstModule } from './gst/gst.module';
import { InvoiceModule } from './invoice/invoice.module';
import { LoyaltyModule } from './loyalty/loyalty.module';
import { AdminModule } from './admin/admin.module';
import { BillingModule } from './billing/billing.module';
import { PlanFeatureGuard } from './billing/plan-feature.guard';
import { ReadOnlyWorkspaceGuard } from './billing/read-only-workspace.guard';
import { InventoryModule } from './inventory/inventory.module';
import { AutomationModule } from './automation/automation.module';
import { InboxModule } from './inbox/inbox.module';
import { CampaignsModule } from './campaigns/campaigns.module';
import { CommerceModule } from './commerce/commerce.module';
import { PaymentsModule } from './payments/payments.module';
import { GrowthModule } from './growth/growth.module';
import { AdsModule } from './ads/ads.module';
import { ReviewsModule } from './reviews/reviews.module';
import { GoogleModule } from './integrations/google/google.module';
import { DeveloperModule } from './developer/developer.module';
import { PosModule } from './pos/pos.module';
import { PackingModule } from './packing/packing.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [configuration], validationSchema }),
    ScheduleModule.forRoot(),
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        throttlers: [{ ttl: 60000, limit: 60 }],
        storage: new ThrottlerStorageRedisService(config.get<string>('redis.url')),
        // Shown to people as-is: the library's default is "ThrottlerException: Too Many Requests".
        errorMessage: 'Too many tries. Wait a minute and try again.',
      }),
    }),
    // Only mount the static SPA when explicitly enabled.
    // Set SERVE_STATIC=true on full-stack deploys (Render/Railway).
    // Leave unset on API-only deploys (DigitalOcean Droplet) so the server
    // doesn't try to serve a non-existent client/build/client/ directory.
    // Its pages carry the build's _headers, Content-Security-Policy included.
    ...(process.env.SERVE_STATIC === 'true'
      ? [ServeStaticModule.forRoot(spaStaticOptions(join(__dirname, '..', '..', '..', 'client', 'build', 'client')))]
      : []),
    // Always mount /uploads (product images, future attachments). Local image
    // storage writes here; the path matches LocalImageStorage's URL builder.
    // For S3-backed deploys this is harmless — the bucket URL is returned
    // directly and clients never hit /uploads.
    ServeStaticModule.forRoot({
      rootPath: join(process.cwd(), 'uploads'),
      serveRoot: '/uploads',
      // The app shows these from another origin; Helmet's same-origin
      // Cross-Origin-Resource-Policy would make the browser refuse them.
      serveStaticOptions: {
        setHeaders: (res: Response) => res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin'),
      },
    }),
    PrismaModule,
    RedisModule,
    RateLimitModule,
    FxModule,
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        connection: {
          url: config.get<string>('redis.url'),
        },
        telemetry: new BullMQOtel(SERVICE_NAME)
      }),
    }),
    EmailModule,
    AuthModule,
    UserModule,
    OrganizationModule,
    OrganizationSettingsModule,
    InwardSupplyModule,
    ChannelModule,
    OrderModule,
    DraftOrderModule,
    ProductModule,
    CustomerModule,
    DashboardModule,
    PosReportsModule,
    AnalyticsModule,
    GstModule,
    InvoiceModule,
    LoyaltyModule,
    AdminModule,
    BillingModule,
    InventoryModule,
    AutomationModule,
    InboxModule,
    CampaignsModule,
    CommerceModule,
    PaymentsModule,
    GrowthModule,
    AdsModule,
    ReviewsModule,
    GoogleModule,
    DeveloperModule,
    PosModule,
    PackingModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    // After sign-in, so members are counted one by one; see UserThrottlerGuard.
    { provide: APP_GUARD, useClass: UserThrottlerGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_GUARD, useClass: OrgRequiredGuard },
    { provide: APP_GUARD, useClass: VendorAccessGuard },
    // The other deny-by-default outside role. Sits beside VendorAccess: both
    // close every route their role has not been explicitly opened to.
    { provide: APP_GUARD, useClass: InfluencerAccessGuard },
    // After the outside-role guards so their rules resolve first; enforces
    // @RequirePermissions on top of @Roles (allow-by-default without it).
    { provide: APP_GUARD, useClass: PermissionsGuard },
    // Per-member section access (@RequireSection) — same allow-by-default shape.
    { provide: APP_GUARD, useClass: SectionAccessGuard },
    // What the workspace's plan includes (@RequireFeature) — same allow-by-default shape.
    { provide: APP_GUARD, useClass: PlanFeatureGuard },
    // A workspace whose subscription ended or failed is read-only: changes are refused, reading is not.
    { provide: APP_GUARD, useClass: ReadOnlyWorkspaceGuard },
    { provide: APP_GUARD, useClass: SuperAdminGuard },
    { provide: APP_FILTER, useClass: GlobalExceptionFilter },
    { provide: APP_FILTER, useClass: PrismaExceptionFilter },
    { provide: APP_INTERCEPTOR, useClass: ResponseInterceptor },
  ],
})
export class AppModule implements OnApplicationShutdown {
  onApplicationShutdown() {
    return shutdownTracing();
  }
}