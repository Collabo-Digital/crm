import { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { ShieldCheck, UserPlus } from "lucide-react";
import { useAccessRequestActions, useAdminAccessRequests } from "~/hooks/use-admin-queries";
import { useListUrlState } from "~/hooks/use-list-url-state";
import { useAuthStore } from "~/stores/auth.store";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { EmptyState } from "~/components/app/empty-state";
import { DataTable, DateCell, TextCell, useDataTableState, type ColumnDef } from "~/components/app/data-table";
import type { AccessFreeMonths, AdminAccessRequest } from "~/services/admin.service";
import type { AccessRequestStatus, BillingPlan } from "~/types/api";

export function meta() {
    return [{ title: "Super Admin · Access requests | Collabo CRM" }];
}

const STATUS_TABS: ReadonlyArray<AccessRequestStatus> = ["PENDING", "APPROVED", "REJECTED", "ACTIVATED"];
const STATUS_LABEL: Record<AccessRequestStatus, string> = {
    PENDING: "Pending",
    APPROVED: "Approved",
    REJECTED: "Rejected",
    ACTIVATED: "Activated",
};
const FREE_PLANS: ReadonlyArray<{ id: BillingPlan; name: string }> = [
    { id: "GROWTH", name: "Growth" },
    { id: "BASIC", name: "Basic" },
];
const MAX_FREE_MONTHS = 24;
const SELECT_CLASS = "h-9 w-full rounded-lg border border-input bg-background px-2 text-sm";

/** Super-admin waitlist: approve (with optional free months), reject, or resend a sign-up link. */
export default function AdminAccessRequestsPage() {
    const { user, impersonatedBy } = useAuthStore();
    const navigate = useNavigate();

    if (!user?.isSuperAdmin || impersonatedBy) {
        return (
            <EmptyState
                icon={ShieldCheck}
                title="Not authorized"
                description="This area is only available to the Collabo team."
                action={<Button onClick={() => navigate("/dashboard")}>Back to dashboard</Button>}
            />
        );
    }

    return <AccessRequestsList />;
}

function AccessRequestsList() {
    const navigate = useNavigate();
    const actions = useAccessRequestActions();
    const [requestToApprove, setRequestToApprove] = useState<AdminAccessRequest | null>(null);
    const isRowActionPending = actions.reject.isPending || actions.resend.isPending;

    const columns = useMemo<ColumnDef<AdminAccessRequest>[]>(
        () => [
            {
                key: "name",
                label: "Name",
                width: 180,
                locked: true,
                cell: (accessRequest) => <TextCell className="font-medium text-foreground">{accessRequest.firstName} {accessRequest.lastName}</TextCell>,
            },
            { key: "company", label: "Company", width: 170, cell: (accessRequest) => <TextCell>{accessRequest.companyName}</TextCell> },
            { key: "email", label: "Email", width: 220, cell: (accessRequest) => <TextCell title={accessRequest.email}>{accessRequest.email}</TextCell> },
            { key: "phone", label: "Phone", width: 150, cell: (accessRequest) => <TextCell muted>{accessRequest.phone}</TextCell> },
            { key: "website", label: "Website", width: 160, cell: (accessRequest) => <TextCell muted>{accessRequest.website ?? "—"}</TextCell> },
            { key: "requested", label: "Requested", width: 120, cell: (accessRequest) => <DateCell value={accessRequest.createdAt} /> },
            {
                key: "actions",
                label: "",
                width: 210,
                cell: (accessRequest) =>
                    accessRequest.status === "PENDING" ? (
                        <span className="flex gap-2">
                            <Button size="sm" onClick={() => setRequestToApprove(accessRequest)}>Approve</Button>
                            <Button size="sm" variant="outline" disabled={isRowActionPending} onClick={() => actions.reject.mutate(accessRequest.id)}>
                                Reject
                            </Button>
                        </span>
                    ) : accessRequest.status === "APPROVED" ? (
                        <Button size="sm" variant="outline" disabled={isRowActionPending} onClick={() => actions.resend.mutate(accessRequest.id)}>
                            Resend link
                        </Button>
                    ) : null,
            },
        ],
        [actions.reject, actions.resend, isRowActionPending],
    );

    const list = useListUrlState("admin-access-requests");
    const table = useDataTableState({
        key: "admin-access-requests",
        list,
        columns,
        tab: { param: "status", default: "PENDING", values: STATUS_TABS },
    });
    const { data, isLoading, isError, isPlaceholderData, refetch } = useAdminAccessRequests({
        page: table.page,
        limit: table.limit,
        search: table.debouncedSearch || undefined,
        status: table.tab as AccessRequestStatus,
    });

    return (
        <div className="space-y-4">
            <header className="flex items-center gap-2">
                <ShieldCheck className="size-5 text-amber-600" />
                <h1 className="text-2xl font-bold">Access requests</h1>
                <Button variant="outline" size="sm" className="ml-auto" onClick={() => navigate("/admin/users")}>
                    All users
                </Button>
            </header>

            <DataTable
                state={table}
                rows={data?.data ?? []}
                rowKey={(accessRequest) => accessRequest.id}
                meta={data?.meta}
                status={{ isLoading, isError, isPlaceholderData, refetch }}
                noun="requests"
                tabs={{ ariaLabel: "Filter by status", items: STATUS_TABS.map((value) => ({ value, label: STATUS_LABEL[value] })) }}
                searchPlaceholder="Search by name, email or company"
                emptyState={{
                    icon: UserPlus,
                    title: `No ${STATUS_LABEL[table.tab as AccessRequestStatus].toLowerCase()} requests`,
                    description: "Requests from the sign-up page appear here while sign-up is closed.",
                }}
            />

            {requestToApprove && (
                <ApproveDialog
                    request={requestToApprove}
                    isSaving={actions.approve.isPending}
                    onApprove={(freeMonths) =>
                        actions.approve.mutate(
                            { requestId: requestToApprove.id, freeMonths },
                            // Closed only once approved, so a refusal keeps the choices for another try.
                            { onSuccess: () => setRequestToApprove(null) },
                        )
                    }
                    onClose={() => setRequestToApprove(null)}
                />
            )}
        </div>
    );
}

function ApproveDialog({
    request,
    isSaving,
    onApprove,
    onClose,
}: {
    request: AdminAccessRequest;
    isSaving: boolean;
    onApprove: (freeMonths: AccessFreeMonths | null) => void;
    onClose: () => void;
}) {
    const [isGivingFreeMonths, setIsGivingFreeMonths] = useState(false);
    const [freePlan, setFreePlan] = useState<BillingPlan>("GROWTH");
    const [typedMonths, setTypedMonths] = useState("3");
    const freeMonths = Number(typedMonths);
    const isMonthsValid = /^\d+$/.test(typedMonths.trim()) && freeMonths >= 1 && freeMonths <= MAX_FREE_MONTHS;

    return (
        <Dialog open onOpenChange={(isOpen) => !isOpen && onClose()}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>Approve {request.firstName} {request.lastName}?</DialogTitle>
                    <DialogDescription>
                        {request.email} gets a one-time link to set a password. The link expires in 7 days.
                    </DialogDescription>
                </DialogHeader>

                <div className="space-y-3 text-sm">
                    <label className="flex items-center gap-2 font-medium">
                        <input type="checkbox" checked={isGivingFreeMonths} onChange={(event) => setIsGivingFreeMonths(event.target.checked)} />
                        Give free months
                    </label>
                    {isGivingFreeMonths && (
                        <div className="grid grid-cols-2 gap-3">
                            <label className="space-y-1">
                                <span className="text-xs text-muted-foreground">Plan</span>
                                <select className={SELECT_CLASS} value={freePlan} onChange={(event) => setFreePlan(event.target.value as BillingPlan)}>
                                    {FREE_PLANS.map((plan) => (
                                        <option key={plan.id} value={plan.id}>{plan.name}</option>
                                    ))}
                                </select>
                            </label>
                            <label className="space-y-1">
                                <span className="text-xs text-muted-foreground">Months (1–{MAX_FREE_MONTHS})</span>
                                <Input inputMode="numeric" value={typedMonths} onChange={(event) => setTypedMonths(event.target.value)} />
                            </label>
                        </div>
                    )}
                </div>

                <DialogFooter>
                    <Button variant="outline" onClick={onClose}>Cancel</Button>
                    <Button
                        disabled={isSaving || (isGivingFreeMonths && !isMonthsValid)}
                        onClick={() => onApprove(isGivingFreeMonths ? { freePlan, freeMonths } : null)}
                    >
                        Approve and email link
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
