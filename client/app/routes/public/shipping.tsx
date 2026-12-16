import { Link } from "react-router";
import { LegalPage, LegalSection, SupportEmail } from "~/components/app/legal-page";

export function meta() {
  return [{ title: "Shipping and exchange policy | Collabo" }];
}

export default function Shipping() {
  return (
    <LegalPage title="Shipping and exchange policy" updated="16 December 2026">
      <p>Collabo Digital Network Private Limited delivers software subscriptions through your workspace
        at app.collabo.store. There is no physical shipment, delivery charge or parcel to track.</p>
      <LegalSection title="When you receive access">
        <p>For Basic and Growth, your workspace updates automatically once Razorpay confirms an active
          subscription and the first paid billing cycle. Check Settings → Billing &amp; plan for your status.
          Enterprise delivery follows your agreement.</p>
        <p>If you were charged and your plan is still pending, email <SupportEmail /> before paying again.
          Include the workspace name, payment date, amount and payment reference. Keep passwords, card
          details and verification codes private.</p>
      </LegalSection>
      <LegalSection title="Exchanges and plan changes">
        <p>Physical returns and exchanges do not apply to a software subscription. If you selected the
          wrong plan, <Link to="/contact">contact billing support</Link> from the workspace owner's
          registered email address before starting another subscription.</p>
        <p>See our <Link to="/activation">activation and renewal details</Link> and
          <Link to="/refunds"> cancellation and refund policy</Link> for payment issues and cancellation requests.</p>
      </LegalSection>
      <LegalSection title="Orders from a shop using Collabo">
        <p>For shipping, tracking, returns or exchanges on a shop order, contact the shop on your receipt.
          The shop handles fulfilment and applies its own policies.</p>
      </LegalSection>
    </LegalPage>
  );
}
