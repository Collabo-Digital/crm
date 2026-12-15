import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuthStore } from "~/stores/auth.store";
import { apiClient } from "~/lib/api-client";
import { Button } from "~/components/ui/button";
import { formatMinor } from "./plan-cards";
import type { BillingPlansResponse } from "~/types/api";

type Choice = "BASIC" | "GROWTH";
type RequestInfo = { plan: Choice; status: "NEW" | "CONTACTED" | "CLOSED" | "CONVERTED" };
type Payment = {
  id: string;
  invoiceId: string;
  paidAt: string;
  amount: number;
  refunded: number;
  contract: { plan: Choice };
};
type Collections = { mode: string; request: RequestInfo | null; receipts: Payment[] };
const label = (p: Choice) => (p === "BASIC" ? "Basic" : "Growth");

export function OwnerCollections({
  orgId,
  catalog,
  canRequest,
}: {
  orgId: string;
  catalog: BillingPlansResponse;
  canRequest: boolean;
}) {
  const userId = useAuthStore((s) => s.user?.id);
  const [selected, setChoice] = useState<Choice>();
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const { data, isError, refetch } = useQuery({
    queryKey: ["workspace-receipts", userId, orgId],
    queryFn: async () => (await apiClient.get<Collections>("/billing/collections")).data,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const current = data?.request;
  const open = current && ["NEW", "CONTACTED"].includes(current.status);
  const choice = selected ?? (open ? current.plan : "BASIC");
  const plan = catalog.plans.find((x) => x.id === choice);
  const total = plan?.price && Math.round(plan.price.INR * (100 + catalog.gstPercent));
  const submit = async () => {
    const state = useAuthStore.getState();
    if (saving || state.currentOrgId !== orgId || state.impersonatedBy || state.user?.id !== userId) return;
    setSaving(true);
    setMessage("");
    try {
      await apiClient.post("/billing/collections/request", { plan: choice });
      await refetch();
      setMessage("Request saved. No money has been taken.");
    } catch {
      setMessage("We couldn't confirm your request. Refresh billing or contact support.");
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      {canRequest && total && (
        <section className="mt-4 space-y-3 rounded-2xl border bg-card p-5 text-sm" aria-label="Payment request">
          <h3 className="font-semibold">Request a subscription</h3>
          <p className="text-muted-foreground">
            Online checkout is currently unavailable. Request a plan and our team can contact you at your verified
            email when payment is available. No charge or automatic enrolment.
          </p>
          {open && (
            <p role="status" className="rounded-lg bg-muted p-3 font-medium">
              {label(current.plan)} requested ·{" "}
              {current.status === "CONTACTED" ? "Follow-up started" : "Awaiting follow-up"}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <select
              aria-label="Requested plan"
              disabled={saving}
              className="rounded-lg border bg-background px-3 py-2"
              value={choice}
              onChange={(e) => {
                setChoice(e.target.value as Choice);
                setMessage("");
              }}
            >
              <option value="BASIC">Basic</option>
              <option value="GROWTH">Growth</option>
            </select>
            <span className="tabular-nums">{formatMinor(total, "INR")} monthly including GST</span>
            <Button
              type="button"
              onClick={() => void submit()}
              disabled={!data || isError || saving || !!(open && current.plan === choice)}
            >
              {saving
                ? "Saving…"
                : open
                  ? current.plan === choice
                    ? "Requested"
                    : "Change request"
                  : "Request payment access"}
            </Button>
          </div>
          <p role="status">{message}</p>
          <a href="/contact" className="underline underline-offset-4">
            Contact billing support
          </a>
        </section>
      )}
      {isError && (
        <p className="text-sm" role="alert">
          Billing records could not load.{" "}
          <button type="button" className="underline" onClick={() => void refetch()}>
            Try again
          </button>
        </p>
      )}
      {!isError && !!data?.receipts?.length && (
        <section className="mt-4 rounded-2xl border bg-card p-5 text-sm">
          <h3 className="font-semibold">
            {data.mode === "test" ? "Test payments" : "Recent subscription payments"}
          </h3>
          <div className="divide-y">
            {data.receipts.map((r) => (
              <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                <div>
                  <p className="font-medium">
                    {label(r.contract.plan)} ·{" "}
                    {new Date(r.paidAt).toLocaleDateString("en-IN", {
                      dateStyle: "medium",
                      timeZone: "Asia/Kolkata",
                    })}
                  </p>
                  <p className="break-all text-xs text-muted-foreground">
                    {r.invoiceId} · {r.id}
                  </p>
                </div>
                <div className="text-right tabular-nums">
                  {formatMinor(r.amount, "INR")}
                  {r.refunded > 0 && <p className="text-xs">Refunded {formatMinor(r.refunded, "INR")}</p>}
                </div>
              </div>
            ))}
          </div>
          <button type="button" className="underline" onClick={() => void refetch()}>
            Refresh payments
          </button>
        </section>
      )}
    </>
  );
}
