import { apiClient } from "~/lib/api-client";
import type { AccessRequestStatus, AuthOrganization, BillingPlan, EntitlementOverrides, PaginatedResponse, SubscriptionStatus, User } from "~/types/api";

// ─── Types mirroring the NestJS AdminController responses ──────────────────

export interface AdminUserListItem {
    id: string;
    email: string;
    firstName: string;
    lastName: string;
    avatarUrl: string | null;
    emailVerified: boolean;
    lastLoginAt: string | null;
    createdAt: string;
    deletedAt: string | null;
    isSuperAdmin: boolean;
    organizationCount: number;
}

export interface AdminUserMembership {
    organizationId: string;
    orgName: string;
    orgSlug: string;
    orgType: "PERSONAL" | "ORGANIZATION";
    role: "OWNER" | "ADMIN" | "MANAGER" | "AGENT" | "VIEWER";
    isActive: boolean;
    billingPlan: BillingPlan;
    subscriptionStatus: SubscriptionStatus | null;
    currentPeriodEnd: string | null;
    /** Free months: the date of the first charge. */
    trialEndsAt: string | null;
    /** A workspace that never subscribed must choose a plan by this date, or it becomes read-only. Null: no deadline, or subscribed. */
    subscribeBy: string | null;
    /** The Collabo team's exceptions to the plan for this workspace. Null: none. */
    entitlementOverrides: EntitlementOverrides | null;
    /** A subscription Razorpay may still charge: the one Cancel subscription ends. */
    hasLiveSubscription: boolean;
}

export interface AdminUserDetail {
    id: string;
    email: string;
    firstName: string;
    lastName: string;
    avatarUrl: string | null;
    emailVerified: boolean;
    emailVerifiedAt: string | null;
    twoFactorEnabled: boolean;
    lastLoginAt: string | null;
    createdAt: string;
    updatedAt: string;
    deletedAt: string | null;
    isSuperAdmin: boolean;
    memberships: AdminUserMembership[];
}

/** One row of the waitlist (Admin › Access requests). */
export interface AdminAccessRequest {
    id: string;
    email: string;
    firstName: string;
    lastName: string;
    phone: string;
    companyName: string;
    website: string | null;
    status: AccessRequestStatus;
    activationExpiresAt: string | null;
    reviewedAt: string | null;
    createdAt: string;
}

/** Free months to give with an approval. */
export interface AccessFreeMonths {
    freePlan: BillingPlan;
    freeMonths: number;
}

export interface ImpersonationResponse {
    accessToken: string;
    refreshToken: string;
    user: User;
    organizations: AuthOrganization[];
    currentOrganization: AuthOrganization | null;
    impersonatedBy: string;
}

export interface StopImpersonationResponse {
    accessToken: string;
    refreshToken: string;
    user: User;
    organizations: AuthOrganization[];
    currentOrganization: AuthOrganization | null;
}

// ─── Service ────────────────────────────────────────────────────────────────

/**
 * Super-admin-only API surface. Every endpoint 403s unless the caller's JWT
 * carries `isSuperAdmin: true` (or an active `impersonatedBy` claim — used only
 * by `stopImpersonating`).
 */
export const adminService = {
    listUsers: (params: { page?: number; limit?: number; search?: string }) =>
        apiClient
            .get<PaginatedResponse<AdminUserListItem>>("/admin/users", { params })
            .then((r) => r.data),

    getUser: (userId: string) =>
        apiClient.get<AdminUserDetail>(`/admin/users/${userId}`).then((r) => r.data),

    impersonate: (userId: string, orgId?: string) =>
        apiClient
            .post<ImpersonationResponse>(`/admin/users/${userId}/impersonate`, { orgId })
            .then((r) => r.data),

    stopImpersonating: () =>
        apiClient
            .post<StopImpersonationResponse>("/admin/stop-impersonating", {})
            .then((r) => r.data),

    softDelete: (userId: string) =>
        apiClient.patch<{ ok: true }>(`/admin/users/${userId}/soft-delete`, {}).then((r) => r.data),

    reactivate: (userId: string) =>
        apiClient.patch<{ ok: true }>(`/admin/users/${userId}/reactivate`, {}).then((r) => r.data),

    forceVerifyEmail: (userId: string) =>
        apiClient
            .post<{ ok: true }>(`/admin/users/${userId}/force-verify-email`, {})
            .then((r) => r.data),

    forceLogout: (userId: string) =>
        apiClient.post<{ ok: true }>(`/admin/users/${userId}/force-logout`, {}).then((r) => r.data),

    /** Ends a workspace's subscription now. No refund; the workspace keeps working. */
    /** Move a workspace's subscribe-by date (an ISO date), or clear it with null so the workspace has no deadline. */
    setSubscribeBy: (organizationId: string, subscribeBy: string | null) =>
        apiClient
            .put<{ subscribeBy: string | null }>(`/billing/organizations/${organizationId}/subscribe-by`, { subscribeBy })
            .then((r) => r.data),

    /** Replace a workspace's exceptions to its plan; null clears them all. */
    setEntitlementOverrides: (organizationId: string, overrides: EntitlementOverrides | null) =>
        apiClient.put(`/billing/organizations/${organizationId}/entitlement-overrides`, { overrides }).then((r) => r.data),

    cancelSubscription: (organizationId: string) =>
        apiClient
            .post<{ cancelled: true }>(`/billing/organizations/${organizationId}/cancel-subscription`, {})
            .then((r) => r.data),

    listAccessRequests: (params: { page: number; limit?: number; search?: string; status: AccessRequestStatus }) =>
        apiClient
            .get<PaginatedResponse<AdminAccessRequest>>("/admin/access-requests", { params })
            .then((r) => r.data),

    /** Approves and emails the sign-up link; free months, when given, become a free-months grant. */
    approveAccessRequest: (requestId: string, freeMonths: AccessFreeMonths | null) =>
        apiClient.post(`/admin/access-requests/${requestId}/approve`, freeMonths ?? {}).then((r) => r.data),

    rejectAccessRequest: (requestId: string) =>
        apiClient.post(`/admin/access-requests/${requestId}/reject`, {}).then((r) => r.data),

    /** A new sign-up link for an approved request; the old link stops working. */
    resendAccessLink: (requestId: string) =>
        apiClient.post(`/admin/access-requests/${requestId}/resend`, {}).then((r) => r.data),
};
