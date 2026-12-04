import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { handleMutationError } from "~/lib/handle-mutation-error";
import { adminService, type AccessFreeMonths } from "~/services/admin.service";
import type { AccessRequestStatus, EntitlementOverrides } from "~/types/api";
import { useAuthStore } from "~/stores/auth.store";

export const adminKeys = {
    all: ["admin"] as const,
    users: (params: { page: number; limit?: number; search?: string }) =>
        [...adminKeys.all, "users", params] as const,
    user: (userId: string) => [...adminKeys.all, "user", userId] as const,
    accessRequests: () => [...adminKeys.all, "access-requests"] as const,
};

/** Paginated + searchable list of every registered user. */
export function useAdminUsers(params: { page: number; limit?: number; search?: string }) {
    return useQuery({
        queryKey: adminKeys.users(params),
        queryFn: () => adminService.listUsers(params),
        // The previous page stays on screen, dimmed, while the next one loads.
        placeholderData: keepPreviousData,
    });
}

/** Single user detail with memberships. */
export function useAdminUserDetail(userId: string | undefined) {
    return useQuery({
        queryKey: adminKeys.user(userId ?? ""),
        queryFn: () => adminService.getUser(userId!),
        enabled: !!userId,
    });
}

/**
 * Start an impersonation session. Swaps the JWT for the target user's, then
 * hard-reloads to /dashboard so every React Query cache + memo is flushed.
 */
export function useImpersonate() {
    const { setAuth, setCurrentOrg, setImpersonation } = useAuthStore();

    return useMutation({
        mutationFn: ({ userId, orgId }: { userId: string; orgId?: string }) =>
            adminService.impersonate(userId, orgId),
        onSuccess: (data) => {
            setAuth(data.user, data.accessToken, data.refreshToken, data.organizations);
            if (data.currentOrganization) setCurrentOrg(data.currentOrganization.id);
            setImpersonation(data.impersonatedBy);
            toast.success(`Now impersonating ${data.user.firstName} ${data.user.lastName}.`);
            window.location.href = "/dashboard";
        },
        onError: (error) => handleMutationError(error, "Failed to start impersonation."),
    });
}

/** Terminate impersonation and restore the super admin's own token. */
export function useStopImpersonating() {
    const { setAuth, setCurrentOrg, setImpersonation } = useAuthStore();

    return useMutation({
        mutationFn: () => adminService.stopImpersonating(),
        onSuccess: (data) => {
            setAuth(data.user, data.accessToken, data.refreshToken, data.organizations);
            if (data.currentOrganization) setCurrentOrg(data.currentOrganization.id);
            else if (data.organizations[0]) setCurrentOrg(data.organizations[0].id);
            setImpersonation(null);
            toast.success("Switched back to your account.");
            window.location.href = "/admin/users";
        },
        onError: (error) =>
            handleMutationError(error, "Failed to switch back. Try logging out and back in."),
    });
}

/** Soft-delete / reactivate / force-verify / force-logout — bundled per-user. */
export function useUserModerationMutations(userId: string) {
    const queryClient = useQueryClient();
    const invalidate = () => {
        queryClient.invalidateQueries({ queryKey: adminKeys.user(userId) });
        queryClient.invalidateQueries({ queryKey: [...adminKeys.all, "users"] });
    };

    return {
        softDelete: useMutation({
            mutationFn: () => adminService.softDelete(userId),
            onSuccess: () => {
                toast.success("User soft-deleted.");
                invalidate();
            },
            onError: (error) => handleMutationError(error, "Failed to soft-delete user."),
        }),
        reactivate: useMutation({
            mutationFn: () => adminService.reactivate(userId),
            onSuccess: () => {
                toast.success("User reactivated.");
                invalidate();
            },
            onError: (error) => handleMutationError(error, "Failed to reactivate user."),
        }),
        forceVerify: useMutation({
            mutationFn: () => adminService.forceVerifyEmail(userId),
            onSuccess: () => {
                toast.success("Email marked verified.");
                invalidate();
            },
            onError: (error) => handleMutationError(error, "Failed to force-verify email."),
        }),
        forceLogout: useMutation({
            mutationFn: () => adminService.forceLogout(userId),
            onSuccess: () => {
                toast.success("All sessions revoked.");
                invalidate();
            },
            onError: (error) => handleMutationError(error, "Failed to revoke sessions."),
        }),
    };
}

/** Cancel the subscription of one of the user's workspaces, then reload the user so the row updates. */
export function useCancelSubscriptionMutation(userId: string) {
    const queryClient = useQueryClient();
    return useMutation({
        mutationFn: (organizationId: string) => adminService.cancelSubscription(organizationId),
        onSuccess: () => toast.success("Subscription cancelled."),
        onError: (error) => handleMutationError(error, "The subscription could not be cancelled."),
        // Reload after a refusal too: the row may be out of date, e.g. the subscription was already cancelled elsewhere.
        onSettled: () => queryClient.invalidateQueries({ queryKey: adminKeys.user(userId) }),
    });
}

/** Move the subscribe-by date of one of the user's workspaces, or clear it, then reload the user so the row updates. */
export function useSetSubscribeByMutation(userId: string) {
    const queryClient = useQueryClient();
    return useMutation({
        mutationFn: ({ organizationId, subscribeBy }: { organizationId: string; subscribeBy: string | null }) =>
            adminService.setSubscribeBy(organizationId, subscribeBy),
        onSuccess: ({ subscribeBy }) =>
            toast.success(subscribeBy ? "Subscribe-by date saved." : "This workspace has no deadline now."),
        onError: (error) => handleMutationError(error, "The date could not be saved."),
        onSettled: () => queryClient.invalidateQueries({ queryKey: adminKeys.user(userId) }),
    });
}

/** Save, or clear, one workspace's exceptions to its plan, then reload the user so the row updates. */
export function useSetEntitlementOverridesMutation(userId: string) {
    const queryClient = useQueryClient();
    return useMutation({
        mutationFn: ({ organizationId, overrides }: { organizationId: string; overrides: EntitlementOverrides | null }) =>
            adminService.setEntitlementOverrides(organizationId, overrides),
        onSuccess: (_result, { overrides }) => toast.success(overrides ? "Plan exceptions saved." : "Plan exceptions cleared."),
        onError: (error) => handleMutationError(error, "The plan exceptions could not be saved."),
        onSettled: () => queryClient.invalidateQueries({ queryKey: adminKeys.user(userId) }),
    });
}

/** The waitlist, one status tab at a time. */
export function useAdminAccessRequests(params: { page: number; limit?: number; search?: string; status: AccessRequestStatus }) {
    return useQuery({
        queryKey: [...adminKeys.accessRequests(), params],
        queryFn: () => adminService.listAccessRequests(params),
        placeholderData: keepPreviousData,
    });
}

/** Approve, reject and resend on the waitlist; each reloads the list. */
export function useAccessRequestActions() {
    const queryClient = useQueryClient();
    const reloadList = () => queryClient.invalidateQueries({ queryKey: adminKeys.accessRequests() });
    return {
        approve: useMutation({
            mutationFn: ({ requestId, freeMonths }: { requestId: string; freeMonths: AccessFreeMonths | null }) =>
                adminService.approveAccessRequest(requestId, freeMonths),
            onSuccess: () => toast.success("Approved. The sign-up link is on its way."),
            onError: (error) => handleMutationError(error, "The request could not be approved."),
            onSettled: reloadList,
        }),
        reject: useMutation({
            mutationFn: (requestId: string) => adminService.rejectAccessRequest(requestId),
            onSuccess: () => toast.success("Request rejected."),
            onError: (error) => handleMutationError(error, "The request could not be rejected."),
            onSettled: reloadList,
        }),
        resend: useMutation({
            mutationFn: (requestId: string) => adminService.resendAccessLink(requestId),
            onSuccess: () => toast.success("A new sign-up link is on its way."),
            onError: (error) => handleMutationError(error, "The link could not be sent."),
            onSettled: reloadList,
        }),
    };
}
