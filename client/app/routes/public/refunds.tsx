import { Link } from "react-router";
import { LegalPage, LegalSection, SupportEmail } from "~/components/app/legal-page";
import { supportEmailLink } from "~/lib/support";

export function meta() {
  return [{ title: "Cancellation and refund policy | Collabo" }];
}

export default function Refunds() {
  return (
    <LegalPage title="Cancellation and refund policy" updated="15 December 2026">
      <p>This policy covers Collabo software subscriptions. For returns on purchases from a shop using Collabo, contact that shop directly.</p>
      <LegalSection title="How to stop monthly renewals">
        <p>Before your next renewal, email <SupportEmail /> from the workspace owner's registered address with
          your workspace name and a request to cancel. Include the subscription reference if available.
          Ask for confirmation of the effective cancellation date and the last day of paid access.</p>
        <p><a href={supportEmailLink("Cancel my Collabo subscription")}>Email a cancellation request</a></p>
        <p>Signing out or disconnecting Shopify does not cancel a subscription. Cancellation stops future renewals
          once processed. Charges for usage already incurred may still appear on a final bill.
          <Link to="/data-deletion"> Deleting workspace data</Link> is a separate request.</p>
      </LegalSection>
      <LegalSection title="Refunds and payment errors">
        <p>As stated in our <Link to="/terms">terms</Link>, subscription fees are non-refundable unless required by law.
          Cancelling a plan does not automatically refund a payment. This does not limit your statutory rights.</p>
        <p>If you see a duplicate debit, an incorrect amount or a payment without activation, check
          Settings → Billing &amp; plan before paying again. Send the date, amount, payment reference and workspace name
          to <SupportEmail /> so we can reconcile the charge with Razorpay.</p>
        <p><a href={supportEmailLink("Collabo payment and refund review")}>Request a payment review</a></p>
        <p>We will confirm the outcome by email. For an approved refund, ask for the reference and estimated
          credit date. When the credit appears depends on the payment method and your bank.</p>
      </LegalSection>
      <LegalSection title="Other charges">
        <p>For charges billed directly by Meta, Shopify or your bank, contact that provider. For Enterprise
          subscriptions, consult the cancellation and payment terms in your agreement.</p>
      </LegalSection>
    </LegalPage>
  );
}
