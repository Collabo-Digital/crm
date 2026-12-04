import { Link } from "react-router";
import { CalendarClock, Lock } from "lucide-react";

import { Button } from "~/components/ui/button";
import { useEntitlements } from "~/hooks/use-billing";
import { useCurrentRole } from "~/hooks/use-current-role";
import { formatDate } from "~/lib/format-date";
import { cn } from "~/lib/utils";
import { useAuthStore } from "~/stores/auth.store";

/**
 * Shown at the top of the app when the workspace has no plan paying for it.
 *
 *   read-only   its subscription ended or failed, or it never subscribed and
 *               its subscribe-by date has passed: the server refuses every
 *               change. Everyone sees it.
 *   warning     it never subscribed and the date is still ahead. Only the
 *               owner and admins see it: they are the ones who can act.
 *
 * The owner gets the way to pay; everyone else is told who can. Renders
 * nothing for a workspace that is paid for, or has no deadline.
 */
export function ReadOnlyBanner() {
  const currentOrgId = useAuthStore((state) => state.currentOrgId);
  const { data: entitlements } = useEntitlements(currentOrgId);
  const { role } = useCurrentRole();

  const isOwner = role === "OWNER";
  const isReadOnly = entitlements?.isReadOnly === true;
  const subscribeBy = entitlements?.subscribeBy ?? null;
  const showsWarning = !isReadOnly && !!subscribeBy && (isOwner || role === "ADMIN");
  if (!isReadOnly && !showsWarning) return null;

  const BannerIcon = isReadOnly ? Lock : CalendarClock;
  return (
    <div
      role="status"
      className={cn("w-full shrink-0 border-b text-gray-900", isReadOnly ? "border-amber-600 bg-amber-100" : "border-amber-300 bg-amber-50")}
    >
      <div className="mx-auto flex min-h-10 max-w-screen-xl flex-wrap items-center justify-between gap-x-4 gap-y-1 px-6 py-1.5 text-sm">
        <div className="flex items-center gap-2">
          <BannerIcon className="size-4 shrink-0" aria-hidden />
          <span>
            {isReadOnly ? (
              <>
                <strong>This workspace is read-only.</strong> It has no active plan, so nothing can be changed or sent.
              </>
            ) : (
              <>
                <strong>Choose a plan by {formatDate(subscribeBy)}</strong> to keep using Collabo. After that, this workspace becomes
                read-only.
              </>
            )}
            {isOwner ? "" : " Ask the workspace owner to choose a plan."}
          </span>
        </div>
        {isOwner && (
          <Button size="sm" asChild>
            <Link to="/settings/billing">Choose a plan</Link>
          </Button>
        )}
      </div>
    </div>
  );
}
