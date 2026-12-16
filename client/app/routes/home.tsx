import { Navigate } from "react-router";
import { useAuthStore } from "~/stores/auth.store";
import { getLandingPath } from "~/lib/sections";
import ProductPage from "./public/product";

export { meta } from "./public/product";

// Keep the existing signed-in landing behaviour, including role-specific paths.
export default function Home() {
  const signedIn = useAuthStore((s) => s.isAuthenticated);
  const hasWorkspace = useAuthStore((s) => s.organizations.length > 0);
  if (signedIn) return <Navigate to={hasWorkspace ? getLandingPath() : "/onboarding"} replace />;
  return <ProductPage />;
}
