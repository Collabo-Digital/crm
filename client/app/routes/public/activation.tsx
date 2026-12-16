import { Link } from "react-router";
import { LegalPage, LegalSection, SupportEmail } from "~/components/app/legal-page";

export function meta() {
  return [{ title: "Service activation and renewals | Collabo" }];
}

export default function Activation() {
  return (
    <LegalPage title="Service activation and renewals" updated="16 December 2026">
      <p>Collabo is online software. We deliver access through your workspace at app.collabo.store.
        No physical item is shipped and there is no shipping fee.</p>
      <LegalSection title="Getting started">
        <p><Link to="/auth/signup">Create an account</Link>, verify your email and set up your workspace.
          Review your monthly plan at the end of setup. New workspaces stay in setup until payment is confirmed.
          Creating an account does not start a paid subscription.</p>
        <p>Where online checkout is enabled, choose Basic or Growth, review the total and authorise
          recurring payments with Razorpay. If the payment option is unavailable, contact <SupportEmail />.
          Enterprise activation follows your signed agreement.</p>
      </LegalSection>
      <LegalSection title="When paid access starts">
        <p>Paid status updates automatically when Razorpay confirms an active subscription and the first paid cycle.
          Closing checkout or approving a mandate alone does not confirm payment. If you were debited but the status
          is pending, check the activation screen or Billing &amp; plan and <Link to="/contact">contact billing support</Link> before trying again.</p>
        <p>Connecting Shopify or WhatsApp requires authorisation from the respective platform.
          A subscription does not guarantee third-party approvals.</p>
      </LegalSection>
      <LegalSection title="Monthly renewals">
        <p>The plan is billed in advance each month for up to 120 monthly payments unless cancelled earlier.
          Your bank may ask for approval at renewal. Check your payment status if a debit fails.</p>
        <p>Additional seats and calling minutes are billed separately from the first full calendar
          month after payment. Depending on your payment method, this may appear on a later invoice or a payment link.
          See <Link to="/pricing">rates before GST</Link> and <Link to="/refunds">how to cancel</Link>.</p>
      </LegalSection>
    </LegalPage>
  );
}
