import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { isAxiosError } from "axios";
import { authService } from "~/services/auth.service";
import { useAuthStore } from "~/stores/auth.store";
import { handleMutationError } from "~/lib/handle-mutation-error";
import { readTokenOrgId } from "~/lib/jwt";
import { getLandingPath } from "~/lib/sections";
import { defaultGrantsForRole } from "~/lib/permissions";
import { safeNext, withNext } from "~/lib/return-path";
import type {
  SignupRequest,
  LoginRequest,
  VerifyEmailRequest,
  ResendVerificationRequest,
  ForgotPasswordRequest,
  ResetPasswordRequest,
  AcceptInviteRequest,
  RequestAccessRequest,
  ActivateAccountRequest,
  VerifyEmailResponse,
} from "~/types/api";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function resolvePostAuthRoute(nextStep: string | null): string {
  // The member's first accessible section — /dashboard unless it is locked.
  if (nextStep !== "choose-plan") return getLandingPath();
  // Users who pick a plan but close the tab before creating their org can log
  // back in without re-picking — skip ahead to the setup wizard.
  const { pendingPlan } = useAuthStore.getState();
  return pendingPlan ? "/onboarding" : "/onboarding/choose-plan";
}

/**
 * The org to select right after sign-in: the one the access token was minted
 * for, since that is the tenant the server will answer for. `organizations[0]`
 * is only a fallback — picking it by position could show one org's name over
 * another org's data.
 */
function initialOrgId(
  accessToken: string,
  organizations: { id: string }[],
): string | null {
  const tokenOrgId = readTokenOrgId(accessToken);
  const fromToken = organizations.find((o) => o.id === tokenOrgId);
  return (fromToken ?? organizations[0])?.id ?? null;
}

// ─── Signup ──────────────────────────────────────────────────────────────────

/** The verification page for `userId`, keeping the page to return to after it. */
function verifyEmailPath(userId: string, next: string | null | undefined) {
  return withNext(`/auth/verify-email?userId=${encodeURIComponent(userId)}`, next);
}

/** Mutation hook for new user registration. Navigates to email verification on success. */
export function useSignupMutation(next?: string | null) {
  const navigate = useNavigate();

  return useMutation({
    mutationFn: (data: SignupRequest) => authService.signup(data),
    onSuccess: (data) => {
      toast.success("Account created! Please verify your email.");
      navigate(verifyEmailPath(data.userId, next));
    },
    onError: (error) => handleMutationError(error),
  });
}

// ─── Login ───────────────────────────────────────────────────────────────────

/** Mutation hook for user login. Sets auth state and navigates to the appropriate post-auth route. */
export function useLoginMutation(next?: string | null) {
  const navigate = useNavigate();
  const setAuth = useAuthStore((s) => s.setAuth);

  return useMutation({
    mutationFn: (data: LoginRequest) => authService.login(data),
    onSuccess: (data) => {
      setAuth(data.user, data.accessToken, data.refreshToken, data.organizations);
      // Backend returns flat orgs: { id, name, slug, type, role }
      // setAuth normalizes them — use the org id directly
      const orgId = initialOrgId(data.accessToken, data.organizations);
      if (orgId) useAuthStore.getState().setCurrentOrg(orgId);
      // An invitation sends people here to prove who they are, then expects
      // them back. Without this the token is lost at the login screen and the
      // invitation looks broken.
      navigate(safeNext(next) ?? resolvePostAuthRoute(data.nextStep));
    },
    onError: (error) => {
      if (isAxiosError(error)) {
        // 403 = email not verified → redirect to OTP page
        if (error.response?.status === 403) {
          const userId = error.response.data?.userId;
          if (userId) {
            toast.info("Please verify your email first.");
            navigate(verifyEmailPath(userId, next));
            return;
          }
        }
        // Show server error message (e.g. "Invalid email or password")
        const msg = error.response?.data?.message;
        if (msg) {
          toast.error(msg);
        }
      } else {
        toast.error("Something went wrong. Please try again.");
      }
    },
  });
}

// ─── Email Verification ─────────────────────────────────────────────────────

/** Mutation hook for email verification via OTP code. Sets auth state on success. */
/** Puts a verified account's session in the store and opens where it goes next. */
function useSignInVerified(next?: string | null) {
  const navigate = useNavigate();
  const setAuth = useAuthStore((s) => s.setAuth);

  return (data: VerifyEmailResponse, message: string) => {
    setAuth(data.user, data.accessToken, data.refreshToken, data.organizations);
    // Backend returns flat orgs: { id, name, slug, type, role }
    const orgId = initialOrgId(data.accessToken, data.organizations);
    if (orgId) useAuthStore.getState().setCurrentOrg(orgId);
    toast.success(message);
    // Without a workspace yet, AuthGuard sends them through onboarding and
    // opens this page after it.
    navigate(safeNext(next) ?? resolvePostAuthRoute(data.nextStep));
  };
}

export function useVerifyEmailMutation(next?: string | null) {
  const signInVerified = useSignInVerified(next);

  return useMutation({
    mutationFn: (data: VerifyEmailRequest) => authService.verifyEmail(data),
    onSuccess: (data) => signInVerified(data, "Email verified successfully!"),
    onError: (error) => handleMutationError(error),
  });
}

/** Whether sign-up is open, or the page shows the Request access form. */
export function useAuthConfig() {
  return useQuery({ queryKey: ["auth", "config"], queryFn: authService.getConfig, staleTime: 5 * 60_000 });
}

export function useRequestAccessMutation() {
  return useMutation({
    mutationFn: (data: RequestAccessRequest) => authService.requestAccess(data),
    onError: (error) => handleMutationError(error, "Your request could not be sent. Try again."),
  });
}

/** Sets the password from an approved access link, then signs the new account in. */
export function useActivateMutation() {
  const signInVerified = useSignInVerified();

  return useMutation({
    mutationFn: (data: ActivateAccountRequest) => authService.activate(data),
    onSuccess: (data) => signInVerified(data, "Your account is ready."),
    onError: (error) => handleMutationError(error, "Your account could not be created. Try again."),
  });
}

/** Mutation hook for resending the email verification code. */
export function useResendVerificationMutation() {
  return useMutation({
    mutationFn: (data: ResendVerificationRequest) =>
      authService.resendVerification(data),
    onSuccess: () => {
      toast.success("Verification code resent to your email.");
    },
    onError: (error) => handleMutationError(error, "Failed to resend code."),
  });
}

// ─── Password Reset ─────────────────────────────────────────────────────────

/** Mutation hook for requesting a password reset email. */
export function useForgotPasswordMutation() {
  return useMutation({
    mutationFn: (data: ForgotPasswordRequest) =>
      authService.forgotPassword(data),
    onError: (error) => handleMutationError(error),
  });
}

/** Mutation hook for setting a new password via reset token. Navigates to login on success. */
export function useResetPasswordMutation() {
  const navigate = useNavigate();

  return useMutation({
    mutationFn: (data: ResetPasswordRequest) =>
      authService.resetPassword(data),
    onSuccess: () => {
      toast.success("Password reset successfully. You can now sign in.");
      navigate("/auth/login");
    },
    onError: (error) => handleMutationError(error),
  });
}

// ─── Invite Accept ──────────────────────────────────────────────────────────

/** Mutation hook for accepting a team invitation. Creates a session and navigates to dashboard. */
export function useAcceptInviteMutation() {
  const navigate = useNavigate();
  const setAuth = useAuthStore((s) => s.setAuth);
  const existingOrgs = useAuthStore((s) => s.organizations);
  const existingUser = useAuthStore((s) => s.user);

  return useMutation({
    mutationFn: (data: AcceptInviteRequest) =>
      authService.acceptInvite(data),
    onSuccess: (data) => {
      // The session now belongs to the invitee. Another account's profile and
      // workspaces (left signed in on this browser) must not carry over.
      const sameUser = existingUser?.id === data.user.id;
      // Build user from response (use existing user data if available for richer profile)
      const user = sameUser && existingUser
        ? { ...existingUser, ...data.user }
        : {
            id: data.user.id,
            email: data.user.email,
            firstName: data.user.firstName,
            lastName: data.user.lastName,
            avatarUrl: null,
            emailVerified: true,
            twoFactorEnabled: false,
            lastLoginAt: new Date().toISOString(),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };

      // Build org membership from the invite response.
      //
      // The role comes from the response, not a guess. It was hardcoded to
      // AGENT, so an accepted invitation to any other role put the wrong one in
      // the store and every role check downstream — the navigation, the
      // channels page, the route guards — read it until the next full reload.
      const invitedOrgMembership = {
        id: crypto.randomUUID(),
        organizationId: data.organization.id,
        role: data.role,
        vendorScope: data.organization.vendorScope ?? null,
        permissions: data.organization.permissions ?? defaultGrantsForRole(data.role),
        isActive: true,
        organization: {
          id: data.organization.id,
          name: data.organization.name,
          slug: data.organization.slug,
          type: "ORGANIZATION" as const,
          logo: null,
          timezone: "UTC",
          currency: "USD",
          industry: null,
          website: null,
          billingPlan: "BASIC" as const,
          billingInterval: null,
          onboardingStatus: "COMPLETED" as const,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      };

      // Merge with the same user's orgs (don't replace — they may already
      // belong to others).
      const ownOrgs = sameUser ? existingOrgs : [];
      const alreadyHasOrg = ownOrgs.some(
        (o) => o.organization.id === data.organization.id,
      );
      const mergedOrgs = alreadyHasOrg
        ? ownOrgs
        : [...ownOrgs, invitedOrgMembership];

      setAuth(user, data.accessToken, data.refreshToken, mergedOrgs);
      if (!sameUser) useAuthStore.getState().setImpersonation(null);
      useAuthStore.getState().setCurrentOrg(data.organization.id);
      toast.success(`Joined ${data.organization.name} successfully!`);
      // An influencer has no dashboard: it is one of the sections their role
      // cannot reach, so landing there would bounce them straight out again.
      // Send them where their work actually starts.
      navigate(data.role === "INFLUENCER" ? "/settings/channels" : getLandingPath());
    },
    onError: (error) => handleMutationError(error),
  });
}
