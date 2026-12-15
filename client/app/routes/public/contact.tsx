import { Link } from "react-router";
import { LEGAL_ENTITY, LegalPage, LegalSection, SupportEmail } from "~/components/app/legal-page";
import { supportEmailLink, supportWhatsAppLink } from "~/lib/support";

export function meta() {
  return [{ title: "Contact Collabo | Sales and billing support" }];
}

export default function Contact() {
  return (
    <LegalPage title="Contact Collabo" updated="15 December 2026">
      <p>{LEGAL_ENTITY} operates Collabo, a commerce platform for online and in-store sellers in India.</p>
      <LegalSection title="Sales and product support">
        <p>Email <SupportEmail /> to ask about a <Link to="/pricing">plan</Link>, a demo or help with your store.</p>
        <p><a href={supportEmailLink("Collabo product demo")}>Request a product demo</a></p>
        {supportWhatsAppLink && <p><a href={supportWhatsAppLink} target="_blank" rel="noopener noreferrer">
          Contact Collabo on WhatsApp (+{supportWhatsAppLink.split("/").pop()})
        </a></p>}
      </LegalSection>
      <LegalSection title="Billing support">
        <p>For a charge you do not recognise, missing activation or a failed payment, contact us from your registered
          email. Include your workspace name, payment date, amount and Razorpay payment reference if available.</p>
        <p><a href={supportEmailLink("Collabo billing support")}>Report a payment issue</a> or{" "}
          <Link to="/refunds">request cancellation or a refund review</Link>.</p>
        <p>Keep passwords, OTPs, card numbers, CVVs and UPI PINs private. We do not need them to help you.</p>
      </LegalSection>
      <LegalSection title="Account and privacy requests">
        <p>See our <Link to="/privacy">privacy policy</Link> and <Link to="/data-deletion">data deletion instructions</Link>.</p>
      </LegalSection>
    </LegalPage>
  );
}
