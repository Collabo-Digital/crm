import { TeamCheckout, type CheckoutFlags } from "./team-checkout";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDownToLine, ArrowLeft, RefreshCw } from "lucide-react";
import { Link } from "react-router";
import { Button } from "~/components/ui/button";
import { apiClient } from "~/lib/api-client";
import { formatMinor } from "~/components/billing/plan-cards";
import { useAuthStore } from "~/stores/auth.store";

const tabs = {
  requests: "Plan requests",
  subscriptions: "Subscriptions",
  attention: "Needs attention",
  payments: "Payments",
};
type View = keyof typeof tabs;
type Line = {
  id: string;
  plan: string;
  organizationId?: string;
  organization: { id: string; name: string; slug: string; members: { user: { email: string } }[] } | null;
  status?: string;
  requestedAt?: string;
  revision?: number;
  createdAt?: string;
  contractId?: string;
  invoiceId?: string;
  paidAt?: string;
  amount?: number;
  refunded?: number;
  paidCycles?: number;
  failures?: number;
  syncedAt?: string;
  nextCharge?: string;
};
type Totals = { gross: number; refunded: number; count: number };
type Report = {
  items: Line[];
  count: number;
  summary: {
    readiness?: CheckoutFlags;
    mode: "off" | "test" | "live";
    asOf: string;
    active: number;
    mrr: number;
    attention: number;
    open: number;
    syncFailures: number;
    total: Totals;
    month: Totals;
  };
};
const inr = (value = 0) => formatMinor(value, "INR");
const date = (v?: string) =>
  v ? new Date(v).toLocaleDateString("en-IN", { dateStyle: "medium", timeZone: "Asia/Kolkata" }) : "—";
const text = (v?: string) => v?.toLowerCase().replaceAll("_", " ");
const fetchReport = async (view: View, search: string, page: number) =>
  (
    await apiClient.get<Report>("/admin/collections", {
      params: { view, search: search.trim() || undefined, page },
    })
  ).data;

function downloadPage(items: Line[]) {
  const lines = [
    [
      "Paid date IST",
      "Workspace",
      "Workspace ID",
      "Plan",
      "Razorpay subscription",
      "Invoice",
      "Payment",
      "INR captured",
      "INR refunded",
      "INR after refunds",
      "Estimated GST in gross INR",
    ],
  ];
  for (const row of items) {
    const amount = row.amount ?? 0,
      refunded = row.refunded ?? 0;
    lines.push([
      date(row.paidAt),
      row.organization?.name ?? "Closed",
      row.organizationId ?? "",
      row.plan,
      row.contractId ?? "",
      row.invoiceId ?? "",
      row.id,
      (amount / 100).toFixed(2),
      (refunded / 100).toFixed(2),
      ((amount - refunded) / 100).toFixed(2),
      (Math.round((amount * 18) / 118) / 100).toFixed(2),
    ]);
  }
  const quote = (s: string) =>
    '"' +
    (/^[\s\u0000-\u001f]*[=@+\-]/.test(s) ? "'" : "") +
    s.replaceAll('"', '""').replace(/[\r\n\t]/g, " ") +
    '"';
  const url = URL.createObjectURL(
    new Blob(["\uFEFF" + lines.map((row) => row.map(quote).join(",")).join("\r\n")], {
      type: "text/csv;charset=utf-8",
    }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "collabo-subscription-reconciliation.csv";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

export function Collections() {
  const uid = useAuthStore((s) => s.user?.id);
  const [view, setView] = useState<View>("requests");
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState("");
  const [note, setNote] = useState("");
  const [working, setWorking] = useState(false);
  const { data, isLoading, isError, isFetching, refetch } = useQuery({
    queryKey: ["admin-collections", uid, view, search, page],
    queryFn: () => fetchReport(view, search, page),
    retry: false,
    refetchInterval: 60000,
    gcTime: 0,
  });
  const change = async (row: Line, status?: string) => {
    if (working || useAuthStore.getState().impersonatedBy || useAuthStore.getState().user?.id !== uid) return;
    setWorking(true);
    setNote("");
    try {
      if (status) {
        await apiClient.patch("/admin/collections/requests/" + encodeURIComponent(row.id), {
          revision: row.revision,
          status,
        });
        setNote("Follow-up status saved. No charge or change to access.");
      } else {
        await apiClient.post("/admin/collections/subscriptions/" + encodeURIComponent(row.id) + "/reconcile");
        setNote("Razorpay verification queued. This page refreshes every minute.");
      }
    } catch {
      setNote("Update not confirmed. Check the refreshed record before trying again.");
    } finally {
      await refetch();
      setWorking(false);
    }
  };
  const metrics = data?.summary;
  const switchView = (next: View) => {
    setView(next);
    setPage(1);
    setNote("");
    setSearch("");
    setDraft("");
  };
  return (
    <div className="mx-auto max-w-7xl space-y-5 pb-12">
      <Link to="/admin/users" className="inline-flex items-center gap-2 text-sm text-muted-foreground">
        <ArrowLeft className="size-4" />
        All users
      </Link>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">Super admin</p>
          <h1 className="text-2xl font-semibold tracking-tight">Subscription collections</h1>
        </div>
        <Button size="sm" variant="outline" disabled={isFetching} onClick={() => void refetch()}>
          <RefreshCw className="size-4" />
          Refresh
        </Button>
      </header>
      {isLoading && <p role="status">Loading subscription records…</p>}
      {isError && (
        <p role="alert" className="rounded-xl border p-4 text-sm">
          Could not verify access or load collections. Sign in with your verified superadmin account and retry.
        </p>
      )}
      {!isError && data && metrics && (
        <>
          <div className="flex flex-wrap items-center gap-3 rounded-xl border bg-card p-4 text-sm">
            <strong
              className={
                metrics.mode === "live"
                  ? "text-emerald-700 dark:text-emerald-300"
                  : "text-amber-700 dark:text-amber-300"
              }
            >
              Checkout {metrics.mode}
            </strong>
            <span>
              {metrics.mode === "live"
                ? "Live checkout enabled. Verify settlement separately in Razorpay."
                : "Customers can request a plan. Live collection is disabled."}
            </span>
            {metrics.syncFailures > 0 && (
              <button onClick={() => switchView("attention")} className="font-semibold underline">
                {metrics.syncFailures} awaiting reconciliation
              </button>
            )}
          </div>
          {metrics.readiness && <TeamCheckout flags={metrics.readiness} />}
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {[
              [
                "Collected after refunds",
                inr(metrics.total.gross - metrics.total.refunded),
                inr(metrics.total.refunded) + " refunded",
              ],
              ["Captured this month", inr(metrics.month.gross), metrics.month.count + " payments · IST"],
              ["Monthly recurring revenue", inr(metrics.mrr), metrics.active + " active plans · before GST"],
              ["Needs attention", String(metrics.attention), metrics.open + " open plan requests"],
            ].map(([name, value, detail], i) => (
              <div
                className={
                  "rounded-2xl border p-5 " + (i === 0 ? "border-[#084734] bg-[#084734] text-white" : "bg-card")
                }
                key={name}
              >
                <p className="text-xs font-medium">{name}</p>
                <p className="my-2 break-words text-2xl font-semibold tabular-nums tracking-tight">{value}</p>
                <p className="text-xs opacity-80">{detail}</p>
              </div>
            ))}
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Live INR subscription invoices recorded since setup. Captures include GST and any invoiced extras. Bank
            settlements, fees, standalone usage links, test payments and merchant sales are excluded. Recurring
            revenue uses active plans at current list prices.
          </p>
          <div className="overflow-hidden rounded-2xl border bg-card">
            <nav aria-label="Subscription reports" className="flex flex-wrap gap-1 border-b p-3">
              {(Object.keys(tabs) as View[]).map((v) => (
                <Button
                  key={v}
                  variant={view === v ? "default" : "ghost"}
                  size="sm"
                  aria-pressed={view === v}
                  onClick={() => switchView(v)}
                >
                  {tabs[v]}
                </Button>
              ))}
            </nav>
            <div className="flex flex-wrap items-center justify-between gap-3 p-4">
              <form
                className="flex min-w-0 flex-1 gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  setPage(1);
                  setSearch(draft.trim());
                }}
              >
                <input
                  className="w-full min-w-0 max-w-sm rounded-lg border bg-background px-3 text-sm"
                  value={draft}
                  maxLength={96}
                  aria-label="Search billing records"
                  placeholder="Workspace, owner email or reference"
                  onChange={(e) => setDraft(e.target.value)}
                />
                <Button variant="outline" type="submit" size="sm">
                  Search
                </Button>
              </form>
              {view === "payments" && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!data.items.length}
                  onClick={() => downloadPage(data.items)}
                >
                  <ArrowDownToLine />
                  Export page
                </Button>
              )}
            </div>
            {view === "payments" && (
              <p className="px-4 pb-3 text-xs text-muted-foreground">
                CSV includes an estimated GST split at 18% on gross payments. Reconcile refunds and tax invoices
                before filing.
              </p>
            )}
            {note && (
              <p role="status" className="border-y bg-muted px-4 py-2 text-sm">
                {note}
              </p>
            )}
            {data.items.length === 0 ? (
              <div className="border-t px-5 py-12 text-center text-sm text-muted-foreground">
                {search
                  ? "No matches. Try the full payment or subscription ID."
                  : view === "payments"
                    ? "No verified live payments yet."
                    : "No records in this view."}
              </div>
            ) : (
              <div className="divide-y border-t">
                {data.items.map((row) => {
                  const email = row.organization?.members?.[0]?.user.email;
                  return (
                    <div
                      key={row.id}
                      className="grid gap-3 p-4 text-sm md:grid-cols-[1.2fr_1fr_1.3fr_auto] md:items-center"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-semibold">{row.organization?.name ?? "Closed workspace"}</p>
                        {email && <p className="break-all text-xs text-muted-foreground">{email}</p>}
                        <p className="text-xs text-muted-foreground">{row.organization?.slug}</p>
                      </div>
                      <div>
                        <span className="font-medium capitalize">{text(row.plan)}</span>
                        <p className="text-xs text-muted-foreground">
                          {date(row.paidAt ?? row.requestedAt ?? row.createdAt)}
                        </p>
                      </div>
                      {view === "payments" ? (
                        <>
                          <div className="break-all text-xs text-muted-foreground">
                            {row.invoiceId}
                            <br />
                            {row.id}
                            <br />
                            {row.contractId}
                          </div>
                          <div className="tabular-nums md:text-right">
                            <b>{inr(row.amount)}</b>
                            {!!row.refunded && <p className="text-xs">Refunded {inr(row.refunded)}</p>}
                          </div>
                        </>
                      ) : view === "requests" ? (
                        <>
                          <p className="capitalize">{text(row.status)}</p>
                          <div className="flex flex-wrap gap-1">
                            {row.status !== "CONVERTED" && (
                              <>
                                {row.status === "NEW" && (
                                  <Button
                                    size="sm"
                                    disabled={working}
                                    onClick={() => void change(row, "CONTACTED")}
                                  >
                                    Mark contacted
                                  </Button>
                                )}
                                <Button
                                  variant="outline"
                                  size="sm"
                                  disabled={working}
                                  onClick={() => void change(row, row.status === "CLOSED" ? "NEW" : "CLOSED")}
                                >
                                  {row.status === "CLOSED" ? "Reopen" : "Close request"}
                                </Button>
                              </>
                            )}
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="space-y-0.5">
                            <p className="font-medium capitalize">
                              {text(row.status)} · {row.paidCycles} paid
                            </p>
                            <p className="break-all text-xs text-muted-foreground">{row.id}</p>
                            {row.nextCharge && <p className="text-xs">Next attempt {date(row.nextCharge)}</p>}
                            <p className="text-xs text-muted-foreground">
                              {row.failures
                                ? "Check payment records"
                                : row.syncedAt
                                  ? "Checked " + date(row.syncedAt)
                                  : "Awaiting sync"}
                            </p>
                          </div>
                          <Button size="sm" variant="outline" disabled={working} onClick={() => void change(row)}>
                            Recheck
                          </Button>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            <footer className="flex items-center justify-between gap-2 border-t p-3 text-sm">
              <span>
                {data.count} records · Page {page}
              </span>
              <div className="flex gap-1">
                <Button size="sm" variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>
                  Previous
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={page * 25 >= data.count}
                  onClick={() => setPage(page + 1)}
                >
                  Next
                </Button>
              </div>
            </footer>
          </div>
        </>
      )}
    </div>
  );
}
