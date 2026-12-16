import { Navigate } from "react-router";

export function meta() {
  return [{ title: "Resume setup | Collabo CRM" }];
}

// Older links arrive before a workspace exists. Resume setup before checkout.
export default function ChoosePlanPage() {
  return <Navigate to="/onboarding" replace />;
}
