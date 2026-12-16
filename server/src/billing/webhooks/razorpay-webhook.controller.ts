import {
    Controller,
    Headers,
    HttpCode,
    Logger,
    BadRequestException,
    ServiceUnavailableException,
    Post,
    Req,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';

import { Public } from '../../auth/decorators/public.decorator';
import { SubscriptionLedger } from '../subscription-ledger';
import { WorkspaceCheckoutService } from '../workspace-checkout.service';
import { BillingService } from '../billing.service';
import { RazorpayService } from '../razorpay.service';

/**
 * Razorpay webhook endpoint. Mirrors the existing Shopify webhook pattern:
 * - `@Public()` so JwtAuthGuard doesn't reject the unauthenticated request
 * - Raw body via `RawBodyRequest` (enabled in main.ts via `rawBody: true`)
 * - HMAC-SHA256 verification with constant-time compare
 * - Acknowledge after durable processing. Transient failures must be retried.
 */
@Controller('webhooks')
export class RazorpayWebhookController {
    private readonly logger = new Logger(RazorpayWebhookController.name);

    constructor(
        private readonly razorpay: RazorpayService,
        private readonly billing: BillingService,
        private readonly workspace: WorkspaceCheckoutService,
        private readonly ledger?: SubscriptionLedger,
    ) {}

    @Public()
    @Post('razorpay')
    @HttpCode(200)
    async handleWebhook(@Req() req: RawBodyRequest<Request>, @Headers('x-razorpay-signature') signature: string) {
        const rawBody = req.rawBody;

        if (!rawBody || !signature) {
            this.logger.warn('Razorpay webhook missing body or signature');
            throw new BadRequestException('Missing webhook signature');
        }

        if (!this.razorpay.verifyWebhookSignature(rawBody, signature)) {
            this.logger.warn('Razorpay webhook bad signature');
            throw new BadRequestException('Invalid webhook signature');
        }

        let body: { event: string; payload: unknown };
        try {
            body = JSON.parse(rawBody.toString());
            if (!body || typeof body.event !== 'string' || !body.payload || typeof body.payload !== 'object') {
                throw new Error();
            }
        } catch {
            throw new BadRequestException('Malformed webhook');
        }

        try {
            const payload = body.payload as {
                subscription?: { entity?: { id?: string } };
                refund?: { entity?: { payment_id?: string } };
                payment?: { entity?: { id?: string } };
                invoice?: { entity?: { subscription_id?: string } };
            };
            if (body.event === 'payment.refunded' || body.event === 'refund.processed') {
                const payment = payload.refund?.entity?.payment_id ?? payload.payment?.entity?.id;
                if (payment && /^pay_[A-Za-z0-9]+$/.test(payment)) await this.ledger?.refund(payment);
                return { received: true };
            }
            const id = body.event.startsWith('subscription.')
                ? payload?.subscription?.entity?.id
                : body.event === 'invoice.paid'
                  ? payload?.invoice?.entity?.subscription_id
                  : undefined;
            if (id && (await this.workspace.receive(id))) return { received: true };
            await this.billing.handleWebhookEvent(
                body.event,
                body.payload as Parameters<BillingService['handleWebhookEvent']>[1],
            );
        } catch (err) {
            this.logger.error('Razorpay event processing failed. Retry requested.');
            throw new ServiceUnavailableException('Retry this event');
        }

        return { received: true };
    }
}
