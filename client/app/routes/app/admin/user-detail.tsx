import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import {
    ArrowLeft,
    Building2,
    ChevronDown,
    LogIn,
    Mail,
    ShieldCheck,
    ShieldOff,
    UserCheck,
    UserX,
} from "lucide-react";
import {
    useAdminUserDetail,
    useCancelSubscriptionMutation,
    useImpersonate,
    useSetEntitlementOverridesMutation,
    useSetSubscribeByMutation,
    useUserModerationMutations,
} from "~/hooks/use-admin-queries";
import { formatDate } from "~/lib/format-date";
import type { AdminUserMembership } from "~/services/admin.service";
import { useAuthStore } from "~/stores/auth.store";
import { Avatar, AvatarFallback, AvatarImage } from "~/components/ui/avatar";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "~/components/ui/dialog";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { Input } from "~/components/ui/input";
import { LIMIT_NAME, PlanExceptionsDialog } from "~/components/app/admin/plan-exceptions-dialog";
import { PLAN_FEATURE_NAME } from "~/lib/plan-features";
import type { PlanFeature } from "~/types/api";
import { EmptyState } from "~/components/app/empty-state";

export function meta() {
    return [{ title: "Super Admin · User | Collabo CRM" }];
}

type ConfirmKind = "softDelete" | "reactivate" | "forceVerify" | "forceLogout";

const CONFIRM_LABELS: Record<
    ConfirmKind,
    { title: string; description: string; cta: string; destructive?: boolean }
> = {
    softDelete: {
        title: "Soft-delete this user?",
        description:
            "The user will no longer be able to log in. Their data is preserved and can be restored later.",
        cta: "Soft-delete",
        destructive: true,
    },
    reactivate: {
        title: "Reactivate this user?",
        description: "The user will be able to log in again.",
        cta: "Reactivate",
    },
    forceVerify: {
        title: "Force-verify this user's email?",
        description:
            "Marks the email as verified without an OTP. Use only when you can confirm the email is genuinely theirs.",
        cta: "Verify email",
    },
    forceLogout: {
        title: "Force-logout this user?",
        description:
            "Revokes every active session and refresh token. They'll need to log in again on every device.",
        cta: "Force-logout",
        destructive: true,
    },
};

const PLAN_NAME: Record<AdminUserMembership["billingPlan"], string> = {
    BASIC: "Basic",
    GROWTH: "Growth",
    ADVANCE: "Enterprise",
};

/** One line on what the workspace pays for: "Growth · renews 18 Dec 2026", or that it pays for nothing. */
function billingLine(membership: AdminUserMembership): string {
    if (!membership.subscriptionStatus) {
        return membership.subscribeBy ? `No subscription · must choose a plan by ${formatDate(membership.subscribeBy)}` : "No subscription · no deadline";
    }
    const planName = PLAN_NAME[membership.billingPlan];
    if (!membership.hasLiveSubscription) return `${planName} · subscription ended`;
    const isInFreeMonths = !!membership.trialEndsAt && new Date(membership.trialEndsAt).getTime() > Date.now();
    if (isInFreeMonths) return `${planName} · free until ${formatDate(membership.trialEndsAt)}`;
    if (membership.subscriptionStatus === "ACTIVE" && membership.currentPeriodEnd) {
        return `${planName} · renews ${formatDate(membership.currentPeriodEnd)}`;
    }
    return `${planName} · ${membership.subscriptionStatus.toLowerCase()}`;
}

/** "Exceptions: Team seats: 8 · Broadcasts on", or null when the workspace follows its plan. */
function exceptionsLine(membership: AdminUserMembership): string | null {
    const overrides = membership.entitlementOverrides;
    if (!overrides) return null;
    const limitParts = Object.entries(overrides.limits ?? {}).map(
        ([limitKey, limitValue]) => `${LIMIT_NAME[limitKey as keyof typeof LIMIT_NAME]}: ${limitValue === null ? "unlimited" : limitValue}`,
    );
    const featureParts = Object.entries(overrides.features ?? {}).map(
        ([feature, isOn]) => `${PLAN_FEATURE_NAME[feature as PlanFeature]} ${isOn ? "on" : "off"}`,
    );
    return `Exceptions: ${[...limitParts, ...featureParts].join(" · ")}`;
}

/**
 * Super-admin user detail page.
 *
 * - Profile snapshot + memberships, each with its plan and a Cancel subscription action
 * - "Log in as this user" → org picker → impersonation start
 * - Moderation actions behind a confirm dialog
 */
export default function UserDetailPage() {
    const { userId = "" } = useParams();
    const { user: me, impersonatedBy } = useAuthStore();
    const navigate = useNavigate();

    const { data: user, isLoading } = useAdminUserDetail(userId);
    const impersonate = useImpersonate();
    const moderation = useUserModerationMutations(userId);
    const [confirm, setConfirm] = useState<ConfirmKind | null>(null);
    const cancelSubscription = useCancelSubscriptionMutation(userId);
    const [membershipToCancel, setMembershipToCancel] = useState<AdminUserMembership | null>(null);
    // A workspace that never subscribed: the date it must choose a plan by.
    const setSubscribeBy = useSetSubscribeByMutation(userId);
    const [membershipToSetDateFor, setMembershipToSetDateFor] = useState<AdminUserMembership | null>(null);
    const [typedSubscribeByDate, setTypedSubscribeByDate] = useState("");
    const setEntitlementOverrides = useSetEntitlementOverridesMutation(userId);
    // The workspace whose exceptions to its plan are being edited.
    const [membershipToEditExceptionsFor, setMembershipToEditExceptionsFor] = useState<AdminUserMembership | null>(null);

    function openSubscribeByDialog(membership: AdminUserMembership) {
        // The date field speaks YYYY-MM-DD in the browser's own time zone.
        setTypedSubscribeByDate(membership.subscribeBy ? new Date(membership.subscribeBy).toLocaleDateString("en-CA") : "");
        setMembershipToSetDateFor(membership);
    }

    function saveSubscribeBy(subscribeByDate: string | null) {
        if (!membershipToSetDateFor) return;
        setSubscribeBy.mutate({
            organizationId: membershipToSetDateFor.organizationId,
            // The workspace has until the end of that day.
            subscribeBy: subscribeByDate ? new Date(`${subscribeByDate}T23:59:59`).toISOString() : null,
        });
        setMembershipToSetDateFor(null);
    }

    // A date before today locks the workspace as soon as it is saved, so the super admin confirms it.
    const todayInBrowser = new Date().toLocaleDateString("en-CA");
    const isSubscribeByInPast = !!typedSubscribeByDate && typedSubscribeByDate < todayInBrowser;

    if (!me?.isSuperAdmin || impersonatedBy) {
        return (
            <EmptyState
                icon={ShieldCheck}
                title="Not authorized"
                description="This area is only available to the Collabo team."
                action={<Button onClick={() => navigate("/dashboard")}>Back to dashboard</Button>}
            />
        );
    }

    if (isLoading) {
        return <div className="p-8 text-center text-gray-500">Loading user...</div>;
    }
    if (!user) {
        return (
            <EmptyState
                title="User not found"
                action={<Button onClick={() => navigate("/admin/users")}>Back to users</Button>}
            />
        );
    }

    const canImpersonate = !user.deletedAt && !user.isSuperAdmin;

    /** Type-safe dispatcher: maps a confirm kind to the matching mutation. */
    const runConfirm = () => {
        if (!confirm) return;
        moderation[confirm].mutate();
        setConfirm(null);
    };

    return (
        <div className="space-y-6">
            <Button variant="ghost" size="sm" asChild>
                <Link to="/admin/users" className="flex items-center gap-1">
                    <ArrowLeft className="size-4" />
                    Back
                </Link>
            </Button>

            {/* Profile */}
            <section className="rounded-xl border bg-white p-6 shadow-sm">
                <div className="flex items-start justify-between">
                    <div className="flex items-center gap-4">
                        <Avatar size="lg">
                            <AvatarImage src={user.avatarUrl ?? ""} />
                            <AvatarFallback className="bg-[#CEF17B] text-base font-bold text-gray-900">
                                {user.firstName[0]}
                                {user.lastName[0]}
                            </AvatarFallback>
                        </Avatar>
                        <div>
                            <h1 className="text-2xl font-bold">
                                {user.firstName} {user.lastName}
                            </h1>
                            <p className="text-gray-500">{user.email}</p>
                            <div className="mt-2 flex items-center gap-2">
                                {user.deletedAt ? (
                                    <Badge variant="destructive">Deleted</Badge>
                                ) : (
                                    <Badge className="bg-green-100 text-green-800 hover:bg-green-100">
                                        Active
                                    </Badge>
                                )}
                                {user.isSuperAdmin && (
                                    <Badge className="bg-purple-100 text-purple-800 hover:bg-purple-100">
                                        Super Admin
                                    </Badge>
                                )}
                                {user.emailVerified ? (
                                    <Badge variant="secondary">Email verified</Badge>
                                ) : (
                                    <Badge variant="outline">Email pending</Badge>
                                )}
                            </div>
                        </div>
                    </div>

                    <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                            <Button disabled={!canImpersonate || impersonate.isPending}>
                                <LogIn className="size-4" />
                                {impersonate.isPending ? "Starting..." : "Log in as this user"}
                                <ChevronDown className="size-3.5" />
                            </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-72">
                            <DropdownMenuLabel className="text-xs text-muted-foreground">
                                Choose organization to enter
                            </DropdownMenuLabel>
                            <DropdownMenuSeparator />
                            {user.memberships.length === 0 ? (
                                <DropdownMenuItem
                                    onClick={() => impersonate.mutate({ userId: user.id })}
                                >
                                    No organization (user-only session)
                                </DropdownMenuItem>
                            ) : (
                                user.memberships.map((m) => (
                                    <DropdownMenuItem
                                        key={m.organizationId}
                                        onClick={() =>
                                            impersonate.mutate({
                                                userId: user.id,
                                                orgId: m.organizationId,
                                            })
                                        }
                                        disabled={!m.isActive}
                                    >
                                        <div className="flex w-full items-center justify-between gap-2">
                                            <span>{m.orgName}</span>
                                            <Badge variant="outline" className="text-[10px]">
                                                {m.role}
                                            </Badge>
                                        </div>
                                    </DropdownMenuItem>
                                ))
                            )}
                        </DropdownMenuContent>
                    </DropdownMenu>
                </div>

                {!canImpersonate && (
                    <p className="mt-4 text-xs text-gray-500">
                        {user.deletedAt
                            ? "Impersonation is disabled for soft-deleted users."
                            : "Impersonation is disabled for super admin accounts."}
                    </p>
                )}

                <dl className="mt-6 grid grid-cols-2 gap-x-8 gap-y-3 border-t pt-4 text-sm md:grid-cols-4">
                    <div>
                        <dt className="text-xs text-gray-500">2FA</dt>
                        <dd className="font-medium">
                            {user.twoFactorEnabled ? "Enabled" : "Disabled"}
                        </dd>
                    </div>
                    <div>
                        <dt className="text-xs text-gray-500">Last login</dt>
                        <dd className="font-medium">
                            {user.lastLoginAt
                                ? new Date(user.lastLoginAt).toLocaleString()
                                : "Never"}
                        </dd>
                    </div>
                    <div>
                        <dt className="text-xs text-gray-500">Joined</dt>
                        <dd className="font-medium">
                            {new Date(user.createdAt).toLocaleDateString()}
                        </dd>
                    </div>
                    <div>
                        <dt className="text-xs text-gray-500">Email verified at</dt>
                        <dd className="font-medium">
                            {user.emailVerifiedAt
                                ? new Date(user.emailVerifiedAt).toLocaleDateString()
                                : "—"}
                        </dd>
                    </div>
                </dl>
            </section>

            {/* Organizations */}
            <section className="rounded-xl border bg-white p-6 shadow-sm">
                <h2 className="mb-4 text-lg font-semibold">
                    Organizations ({user.memberships.length})
                </h2>
                {user.memberships.length === 0 ? (
                    <EmptyState
                        icon={Building2}
                        title="No organizations"
                        description="This user hasn't joined any workspace yet."
                    />
                ) : (
                    <ul className="divide-y">
                        {user.memberships.map((membership) => (
                            <li
                                key={membership.organizationId}
                                className="flex items-center justify-between py-3 text-sm"
                            >
                                <div>
                                    <p className="font-medium">{membership.orgName}</p>
                                    <p className="text-xs text-gray-500">
                                        {membership.orgSlug} · {membership.orgType}
                                    </p>
                                    <p className="text-xs text-gray-500">{billingLine(membership)}</p>
                                    {membership.entitlementOverrides && (
                                        <p className="text-xs text-gray-500">{exceptionsLine(membership)}</p>
                                    )}
                                </div>
                                <div className="flex items-center gap-2">
                                    {membership.hasLiveSubscription && (
                                        <Button
                                            variant="outline"
                                            size="sm"
                                            disabled={cancelSubscription.isPending}
                                            onClick={() => setMembershipToCancel(membership)}
                                        >
                                            Cancel subscription
                                        </Button>
                                    )}
                                    {!membership.subscriptionStatus && (
                                        <Button
                                            variant="outline"
                                            size="sm"
                                            disabled={setSubscribeBy.isPending}
                                            onClick={() => openSubscribeByDialog(membership)}
                                        >
                                            Subscribe-by date
                                        </Button>
                                    )}
                                    <Button variant="outline" size="sm" onClick={() => setMembershipToEditExceptionsFor(membership)}>
                                        Plan exceptions
                                    </Button>
                                    <Badge variant="outline">{membership.role}</Badge>
                                    {!membership.isActive && (
                                        <Badge variant="secondary" className="text-[10px]">
                                            inactive
                                        </Badge>
                                    )}
                                </div>
                            </li>
                        ))}
                    </ul>
                )}
            </section>

            {/* Moderation */}
            <section className="rounded-xl border bg-white p-6 shadow-sm">
                <h2 className="mb-1 text-lg font-semibold">Moderation</h2>
                <p className="mb-4 text-xs text-gray-500">
                    These actions affect the live user. Each one requires confirmation.
                </p>
                <div className="flex flex-wrap gap-2">
                    {user.deletedAt ? (
                        <Button variant="outline" onClick={() => setConfirm("reactivate")}>
                            <UserCheck className="size-4" />
                            Reactivate
                        </Button>
                    ) : (
                        <Button variant="destructive" onClick={() => setConfirm("softDelete")}>
                            <UserX className="size-4" />
                            Soft-delete
                        </Button>
                    )}
                    {!user.emailVerified && (
                        <Button variant="outline" onClick={() => setConfirm("forceVerify")}>
                            <Mail className="size-4" />
                            Force-verify email
                        </Button>
                    )}
                    <Button variant="outline" onClick={() => setConfirm("forceLogout")}>
                        <ShieldOff className="size-4" />
                        Force-logout
                    </Button>
                </div>
            </section>

            <Dialog open={!!confirm} onOpenChange={(open) => !open && setConfirm(null)}>
                <DialogContent>
                    {confirm && (
                        <>
                            <DialogHeader>
                                <DialogTitle>{CONFIRM_LABELS[confirm].title}</DialogTitle>
                                <DialogDescription>
                                    {CONFIRM_LABELS[confirm].description}
                                </DialogDescription>
                            </DialogHeader>
                            <DialogFooter>
                                <Button variant="outline" onClick={() => setConfirm(null)}>
                                    Cancel
                                </Button>
                                <Button
                                    variant={
                                        CONFIRM_LABELS[confirm].destructive ? "destructive" : "default"
                                    }
                                    onClick={runConfirm}
                                    disabled={moderation[confirm].isPending}
                                >
                                    {moderation[confirm].isPending
                                        ? "Working..."
                                        : CONFIRM_LABELS[confirm].cta}
                                </Button>
                            </DialogFooter>
                        </>
                    )}
                </DialogContent>
            </Dialog>

            <Dialog open={!!membershipToSetDateFor} onOpenChange={(open) => !open && setMembershipToSetDateFor(null)}>
                <DialogContent>
                    {membershipToSetDateFor && (
                        <>
                            <DialogHeader>
                                <DialogTitle>Subscribe-by date for {membershipToSetDateFor.orgName}</DialogTitle>
                                <DialogDescription>
                                    This workspace has not subscribed. Until this date its owner and admins see a
                                    reminder; after it the workspace is read-only until its owner chooses a plan.
                                    With no deadline it stays open and sees no reminder.
                                </DialogDescription>
                            </DialogHeader>
                            <Input
                                type="date"
                                value={typedSubscribeByDate}
                                onChange={(event) => setTypedSubscribeByDate(event.target.value)}
                                aria-label="Subscribe-by date"
                            />
                            {isSubscribeByInPast && (
                                <p className="text-sm text-amber-700 dark:text-amber-400">
                                    This date has already passed. Saving it makes the workspace read-only at once, until its owner chooses a plan.
                                </p>
                            )}
                            <DialogFooter>
                                <Button variant="outline" onClick={() => setMembershipToSetDateFor(null)}>
                                    Cancel
                                </Button>
                                {membershipToSetDateFor.subscribeBy && (
                                    <Button variant="outline" onClick={() => saveSubscribeBy(null)}>
                                        No deadline
                                    </Button>
                                )}
                                <Button
                                    variant={isSubscribeByInPast ? "destructive" : "default"}
                                    disabled={!typedSubscribeByDate}
                                    onClick={() => saveSubscribeBy(typedSubscribeByDate)}
                                >
                                    {isSubscribeByInPast ? "Save and lock now" : "Save date"}
                                </Button>
                            </DialogFooter>
                        </>
                    )}
                </DialogContent>
            </Dialog>

            {membershipToEditExceptionsFor && (
                <PlanExceptionsDialog
                    membership={membershipToEditExceptionsFor}
                    isSaving={setEntitlementOverrides.isPending}
                    onSave={(overrides) =>
                        setEntitlementOverrides.mutate(
                            { organizationId: membershipToEditExceptionsFor.organizationId, overrides },
                            // Closed only once saved, so a refusal keeps the choices for another try.
                            { onSuccess: () => setMembershipToEditExceptionsFor(null) },
                        )
                    }
                    onClose={() => setMembershipToEditExceptionsFor(null)}
                />
            )}

            <Dialog open={!!membershipToCancel} onOpenChange={(open) => !open && setMembershipToCancel(null)}>
                <DialogContent>
                    {membershipToCancel && (
                        <>
                            <DialogHeader>
                                <DialogTitle>Cancel this subscription?</DialogTitle>
                                <DialogDescription>
                                    The {PLAN_NAME[membershipToCancel.billingPlan]} subscription of{" "}
                                    {membershipToCancel.orgName} ends now and is not charged again. Nothing is
                                    refunded for the days left, and a plan change in progress is cancelled with
                                    it. The workspace keeps working. This cannot be undone.
                                </DialogDescription>
                            </DialogHeader>
                            <DialogFooter>
                                <Button variant="outline" onClick={() => setMembershipToCancel(null)}>
                                    Keep subscription
                                </Button>
                                <Button
                                    variant="destructive"
                                    onClick={() => {
                                        cancelSubscription.mutate(membershipToCancel.organizationId);
                                        setMembershipToCancel(null);
                                    }}
                                >
                                    Cancel subscription
                                </Button>
                            </DialogFooter>
                        </>
                    )}
                </DialogContent>
            </Dialog>
        </div>
    );
}
