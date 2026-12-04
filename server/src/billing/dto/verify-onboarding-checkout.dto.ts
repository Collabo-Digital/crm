import { Matches } from 'class-validator';

/** What Razorpay Checkout.js returns to the browser after a subscription payment. */
export class VerifyOnboardingCheckoutDto {
    @Matches(/^pay_[A-Za-z0-9]+$/)
    razorpay_payment_id: string;

    @Matches(/^sub_[A-Za-z0-9]+$/)
    razorpay_subscription_id: string;

    @Matches(/^[a-f0-9]{64}$/)
    razorpay_signature: string;
}