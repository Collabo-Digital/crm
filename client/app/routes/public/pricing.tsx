import { Plans, PublicSite } from "~/components/app/public-site";

export function meta() {
  return [
    { title: "Monthly plans and pricing in India | Collabo" },
    { name: "description", content: "Compare Basic, Growth and Enterprise. See monthly prices before GST, WhatsApp allowances, extra charges and renewal terms." },
  ];
}

export default function Pricing() {
  return <PublicSite><Plans standalone /></PublicSite>;
}
