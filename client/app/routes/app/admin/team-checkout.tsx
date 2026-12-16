import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { ShieldCheck } from "lucide-react";
import { Button } from "~/components/ui/button";
import { apiClient } from "~/lib/api-client";
import { loadScript } from "~/lib/load-script";
import { useAuthStore } from "~/stores/auth.store";

export type CheckoutFlags = {
  hosted?: boolean;
  host: boolean;
  credentials: boolean;
  webhook: boolean;
  planIds: boolean;
  prices: boolean;
  paused: boolean;
};
type Plan = "BASIC" | "GROWTH";
type Attempt = {
  id: string;
  plan: Plan;
  paid: boolean;
  status: string;
  createdAt: string;
  nextCheck: string | null;
};
type Setup = { configured: boolean; runs: Attempt[] };
type Launch = { keyId: string; subscriptionId: string; plan: Plan };
const url = "/admin/collections/sandbox";
const choices = { BASIC: "Basic · ₹5,900", GROWTH: "Growth · ₹17,700" };
const settings = {
  BASIC: "Basic test plan ID",
  GROWTH: "Growth test plan ID",
  keyId: "Test key ID",
  secret: "Test key secret",
};

export function TeamCheckout({ flags }: { flags: CheckoutFlags }) {
  const uid = useAuthStore((s) => s.user?.id);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const current = () => {
    const session = useAuthStore.getState();
    return !!uid && session.user?.id === uid && session.user.isSuperAdmin && !session.impersonatedBy;
  };
  const { data, isError, refetch } = useQuery({
    queryKey: ["admin-razorpay-sandbox", uid],
    queryFn: async () => (await apiClient.get<Setup>(url)).data,
    retry: false,
    gcTime: 0,
    refetchInterval: (q) => (q.state.data?.runs?.some((r) => r.nextCheck) ? 30000 : false),
  });
  const setup = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy || !current() || data?.configured) return;
    const form = e.currentTarget;
    const body = Object.fromEntries(new FormData(form));
    form.reset();
    setBusy(true);
    setNotice("Checking both monthly test plans with Razorpay…");
    try {
      await apiClient.post(url + "/setup", body);
      setNotice("Test connection verified. Customer payments are unchanged.");
    } catch {
      setNotice("Connection not confirmed. Verify the test key and plan amounts in Razorpay.");
    } finally {
      await refetch();
      setBusy(false);
    }
  };
  async function check(id: string) {
    if (!current()) return;
    setBusy(true);
    setNotice("Verifying with Razorpay…");
    try {
      const result = (
        await apiClient.post<Pick<Attempt, "paid" | "status">>(url + "/" + encodeURIComponent(id) + "/check")
      ).data;
      setNotice(
        result.paid
          ? "Test payment confirmed by Razorpay. No real money moved."
          : "No paid cycle confirmed. Recheck after Razorpay updates.",
      );
    } catch {
      setNotice("Verification pending. Recheck the test in a moment.");
    } finally {
      await refetch();
      setBusy(false);
    }
  }
  const start = async (plan: Plan) => {
    if (busy || !current() || !data?.configured) return;
    setBusy(true);
    setNotice("Opening Razorpay Test Mode…");
    try {
      await loadScript("https://checkout.razorpay.com/v1/checkout.js");
      if (!current() || !window.Razorpay) throw new Error();
      const launch = (await apiClient.post<Launch>(url + "/start", { plan })).data;
      if (
        !current() ||
        launch.plan !== plan ||
        !/^rzp_test_[A-Za-z0-9]+$/.test(launch.keyId) ||
        !/^sub_[A-Za-z0-9]+$/.test(launch.subscriptionId)
      )
        throw new Error();
      let finished = false;
      const close = () => {
        if (finished) return;
        finished = true;
        void check(launch.subscriptionId);
      };
      const modal = new window.Razorpay({
        key: launch.keyId,
        subscription_id: launch.subscriptionId,
        name: "Collabo · Team test",
        description: "TEST · " + choices[plan] + " including GST",
        theme: { color: "#084734" },
        handler: close,
        modal: { ondismiss: close },
      });
      setNotice("Test checkout opened. Use only Razorpay test details.");
      modal.open();
    } catch {
      setNotice("Test checkout could not open. Recheck any pending test before trying again.");
      await refetch();
      setBusy(false);
    }
  };
  const checklist: readonly [string, boolean][] = [
    flags.hosted ? ["Razorpay-hosted checkout", true] : ["App host confirmed", flags.host],
    ["Live credentials", flags.credentials],
    ["Webhook secret", flags.webhook],
    ["Two live plan IDs", flags.planIds],
    ["Monthly prices verified", flags.prices],
  ] as const;
  return (
    <section
      id="team-checkout"
      className="grid gap-5 rounded-2xl border bg-card p-5 text-sm lg:grid-cols-[1.3fr_1fr]"
      aria-label="Team test checkout"
    >
      <div className="min-w-0 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <ShieldCheck className="size-5 text-emerald-700" />
          <h2 className="font-semibold">Test checkout</h2>
          <span className="rounded-md bg-amber-100 px-2 py-1 text-xs font-medium text-amber-900">
            Superadmin only
          </span>
        </div>
        <p className="text-muted-foreground">
          Use Razorpay test details only. Simulations never charge money, change workspace access or enter live
          totals. We automatically stop paid test subscriptions.
        </p>
        {isError ? (
          <button className="underline" onClick={() => void refetch()}>
            Retry test connection
          </button>
        ) : !data ? (
          <p>Checking test setup…</p>
        ) : data.configured ? (
          <div className="flex flex-wrap gap-2">
            {(["BASIC", "GROWTH"] as const).map((p) => (
              <Button
                type="button"
                key={p}
                size="sm"
                disabled={busy}
                variant={p === "BASIC" ? "default" : "outline"}
                onClick={() => void start(p)}
              >
                Test {choices[p]}
              </Button>
            ))}
          </div>
        ) : (
          <details>
            <summary className="cursor-pointer font-medium underline underline-offset-4">
              Connect Razorpay Test Mode
            </summary>
            <form
              autoComplete="off"
              method="post"
              className="mt-3 grid gap-3 sm:grid-cols-2"
              onSubmit={(e) => void setup(e)}
            >
              {Object.entries(settings).map(([name, label]) => (
                <label key={name} className="text-xs font-medium">
                  {label}
                  <input
                    className="mt-1 w-full rounded-lg border bg-background px-3 py-2 text-sm"
                    name={name}
                    required
                    spellCheck={false}
                    maxLength={100}
                    autoComplete={name === "secret" ? "new-password" : "off"}
                    type={name === "secret" ? "password" : "text"}
                    placeholder={name === "secret" ? "Test secret" : name === "keyId" ? "rzp_test_…" : "plan_…"}
                  />
                </label>
              ))}
              <Button disabled={busy} type="submit" className="sm:col-span-2">
                Verify and save test connection
              </Button>
            </form>
          </details>
        )}
        <p role="status" className="text-xs">
          {notice}
        </p>
        {!!data?.runs?.length && !isError && (
          <div className="space-y-2 border-t pt-3">
            <h3 className="text-xs font-semibold">Your recent simulations</h3>
            {data.runs.map((run) => (
              <div key={run.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div>
                  <strong>{choices[run.plan]}</strong> · {run.paid ? "Test paid" : "No paid cycle"} · {run.status}
                  <p className="break-all text-muted-foreground">
                    {new Date(run.createdAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST · {run.id}
                  </p>
                </div>
                {run.nextCheck && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void check(run.id)}
                  >
                    Recheck
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="space-y-3 rounded-xl bg-muted/50 p-4">
        <h2 className="font-semibold">Live checkout readiness</h2>
        <ul className="space-y-2">
          {checklist.map(([title, ok]) => (
            <li key={title} className="flex justify-between gap-2 text-xs">
              <span>{title}</span>
              <strong className={ok ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground"}>
                {ok ? "Ready" : "Pending"}
              </strong>
            </li>
          ))}
        </ul>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {flags.paused
            ? "Live checkout is paused on the server."
            : flags.hosted
            ? "Razorpay hosts payment authorisation. Collabo verifies payment before showing a paid subscription."
            : "After Razorpay approval and server setup, both monthly prices are checked automatically."}{" "}
          Switching the Razorpay dashboard alone has no effect. Owners must approve each new subscription.
        </p>
      </div>
    </section>
  );
}
