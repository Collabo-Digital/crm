import { ArrowUpRight, Check } from "lucide-react";
import { Link } from "react-router";
import { BrandLogo } from "./brand-logo";
import { LEGAL_ENTITY, SupportEmail } from "./legal-page";
import { formatPrice, planFeatures } from "~/components/billing/plan-cards";
import type { PricingPlan } from "~/types/api";
import catalog from "~/lib/public-plans.json";
import { supportEmailLink } from "~/lib/support";
import { useAuthStore } from "~/stores/auth.store";
import "./public-site.css";

export function AccessLink({ label = "Get started", plan }: { label?: string; plan?: string }) {
  const signedIn = useAuthStore((s) => s.isAuthenticated);
  function rememberChoice() {
    // This only highlights the requested option. Pricing and consent come from checkout.
    try {
      if (plan && !signedIn) sessionStorage.setItem("collabo:signup-plan", plan);
      else sessionStorage.removeItem("collabo:signup-plan");
    } catch { /* Private browsing can disable storage. */ }
  }
  return <Link className="shop-action" onClick={rememberChoice} to={signedIn ? "/" : "/auth/signup"}>
    {signedIn ? "Open workspace" : label}<ArrowUpRight size={17} aria-hidden />
  </Link>;
}

export function PublicSite({ children }: { children: React.ReactNode }) {
  const signedIn = useAuthStore((s) => s.isAuthenticated);
  return (
    <div className="shop-site">
      <header className="shop-wrap shop-head">
        <Link to="/product" aria-label="Collabo home"><BrandLogo variant="color" className="h-6 sm:h-7" /></Link>
        <nav aria-label="Main">
          <Link to="/product" className="hidden sm:block">Product</Link>
          <Link to="/pricing">Pricing</Link>
          <Link to="/contact" className="hidden md:block">Contact</Link>
        </nav>
        <div className="flex items-center gap-6">
          {!signedIn && <Link to="/auth/login">Sign in</Link>}
          <div className="hidden sm:block"><AccessLink /></div>
        </div>
      </header>
      <main>{children}</main>
      <footer>
        <div className="shop-wrap grid gap-8 md:grid-cols-[1.5fr_1fr_1fr]">
          <div>
            <BrandLogo variant="light" />
            <p className="mb-2 mt-5">© {new Date().getFullYear()} {LEGAL_ENTITY}, India</p>
            <SupportEmail />
          </div>
          <nav aria-label="Product">
            <Link to="/product">Product overview</Link>
            <Link to="/pricing">Pricing</Link>
            <Link to="/activation">Service activation and renewals</Link>
            <Link to="/contact">Contact us</Link>
          </nav>
          <nav aria-label="Policies">
            <Link to="/terms">Terms of service</Link>
            <Link to="/refunds">Cancellation and refunds</Link>
            <Link to="/shipping">Shipping and exchange</Link>
            <Link to="/privacy">Privacy policy</Link>
            <Link to="/data-deletion">Data deletion</Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}

// The signed-out catalogue works without auth or an API request. Server CI
// compares this snapshot with the full billing catalogue, including overages.
export function Plans({ standalone = false }: { standalone?: boolean }) {
  const Title = standalone ? "h1" : "h2";
  const plans = catalog.plans as PricingPlan[];
  return (
    <section className="shop-wrap shop-plans" id="plans" aria-labelledby="plans-title">
      <p className="shop-kicker">Pricing in India</p>
      <Title id="plans-title">Monthly plans for your store</Title>
      <p className="shop-lead">Compare what’s included and what you’ll pay as your business grows.</p>
      <div className="mt-9 grid gap-4 lg:grid-cols-3">
        {plans.map((plan) => (
          <article key={plan.id} className={plan.highlighted ? "shop-featured" : ""}>
            <h3>{plan.name}</h3>
            <p className="mt-3 text-[2rem] font-semibold tracking-tight">
              {plan.price ? formatPrice(plan.price.INR, "INR") : "Custom"}
              {plan.price && <span className="text-sm font-normal tracking-normal"> / month + GST</span>}
            </p>
            <p className="text-sm">{plan.price ? "See the full total before you pay" : "Pricing and billing by agreement"}</p>
            <ul className="my-7 grid gap-3 text-sm leading-6">
              {planFeatures(plan, "INR").map((v) => <li key={v} className="flex gap-2"><Check className="mt-1 size-4 shrink-0" aria-hidden />{v}</li>)}
            </ul>
            {plan.price ? <AccessLink label={"Choose " + plan.name} plan={plan.id} /> : <a href={supportEmailLink("Collabo Enterprise enquiry")} className="shop-action">Talk to sales <ArrowUpRight size={17} aria-hidden /></a>}
          </article>
        ))}
      </div>
      <div className="shop-notes">
        <div>
          <h3>How usage works</h3>
          <p>Meta charges your own WhatsApp account directly, including any applicable fees on the first 2,000 sends.
            Collabo adds no per-message fee after 2,000. Extra seats and calling minutes are billed separately
            with applicable GST from the first full calendar month after payment.</p>
        </div>
        <div>
          <h3>When you pay</h3>
          <p>Save your setup for free. Activate live tools with your first payment. Plans renew monthly through Razorpay for up to 120 payments
            unless cancelled earlier. Your bank may ask you to approve renewals. Read about{" "}
            <Link to="/activation">activation</Link> and <Link to="/refunds">cancellation and refunds</Link>, or{" "}
            <Link to="/contact">contact us</Link>.</p>
        </div>
      </div>
    </section>
  );
}
