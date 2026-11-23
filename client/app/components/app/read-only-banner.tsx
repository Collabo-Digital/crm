import { Link } from "react-router";
import { Lock } from "lucide-react";

import { Button } from "~/components/ui/button";
import { useEntitlements } from "~/hooks/use-billing";
import { useCurrentRole } from "~/hooks/use-current-role";
import { useAuthStore } from "~/stores/auth.store";

/**
 * Shown at the top of the app while the workspace is read-only: its
 * subscription ended or its payment failed, so the server refuses every
 * change. The owner gets the way to pay; everyone else is told who can.
 *
 * Renders nothing for a workspace that is paid for (the normal case).
 */
export function ReadOnlyBanner() {
  const currentOrgId = useAuthStore((state) => state.currentOrgId);
  const { data: entitlements } = useEntitlements(currentOrgId);
  const { role } = useCurrentRole();

  if (!entitlements?.isReadOnly) return null;

  return (
    <div role="status" className="w-full shrink-0 border-b border-amber-600 bg-amber-100 text-gray-900">
      <div className="mx-auto flex min-h-10 max-w-screen-xl flex-wrap items-center justify-between gap-x-4 gap-y-1 px-6 py-1.5 text-sm">
        <div className="flex items-center gap-2">
          <Lock className="size-4 shrink-0" aria-hidden />
          <span>
            <strong>This workspace is read-only.</strong> Its plan has ended, so nothing can be changed or sent.
            {role === "OWNER" ? "" : " Ask the workspace owner to choose a plan."}
          </span>
        </div>
        {role === "OWNER" && (
          <Button size="sm" asChild>
            <Link to="/settings/billing">Choose a plan</Link>
          </Button>
        )}
      </div>
    </div>
  );
}
