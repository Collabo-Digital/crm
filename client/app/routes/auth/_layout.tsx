import { Link, Outlet } from "react-router";
import { GuestGuard } from "~/components/guards/guest-guard";
import { BrandCarousel } from "~/components/app/auth/brand-carousel";
import { LEGAL_ENTITY } from "~/components/app/legal-page";
import { BrandLogo } from "~/components/app/brand-logo";

/**
 * Shared layout for all authentication pages (login, signup, verify, etc.).
 * Renders a split-screen with a brand panel on the left and a form area on the right.
 */
export default function AuthLayout() {
  return (
    <GuestGuard>
      <div className="auth-shell flex min-h-svh bg-surface-sunken p-5 lg:p-6">

        {/* ── Left brand panel ─────────────────────────────────── */}
        <div className="hidden lg:flex lg:w-[50%] flex-col justify-between rounded-4xl bg-[linear-gradient(215deg,_var(--ink)_46%,_var(--brand)_100%)] p-12 relative overflow-hidden">
          <BrandCarousel className="h-full w-full" />

        </div>

        {/* ── Right form panel ─────────────────────────────────── */}
        <div className="flex flex-1 flex-col items-center justify-center px-0 py-8 sm:px-6 sm:py-6">
          <div className="w-full max-w-[400px]">
            <BrandLogo variant="color" className="mb-8 h-8" />
            <Outlet />
          </div>

          <nav aria-label="About Collabo" className="mt-7 flex max-w-sm flex-wrap justify-center gap-x-4 gap-y-2 text-center text-sm underline underline-offset-4">
            <Link to="/product">Product</Link>
            <Link to="/pricing">Pricing</Link>
            <Link to="/contact">Contact</Link>
            <Link to="/refunds">Cancellation and refunds</Link>
            <Link to="/activation">Service activation</Link>
            <Link to="/shipping">Shipping and exchange</Link>
          </nav>
          <p className="mt-4 text-center text-xs text-muted-foreground">
            &copy; {new Date().getFullYear()} {LEGAL_ENTITY}
          </p>
        </div>
      </div>
    </GuestGuard>
  );
}
