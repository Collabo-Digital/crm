import { useState } from "react";
import { Loader2 } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { useOrgMembers } from "~/hooks/use-org-queries";
import type { OrgMember, UserRole } from "~/types/api";

/** Roles that hold a seat on the plan, in the order seats are kept. Same list as the server's BILLED_ROLES. */
export const SEAT_ROLES: UserRole[] = ["OWNER", "ADMIN", "MANAGER", "AGENT"];

const ROLE_NAME: Partial<Record<UserRole, string>> = { OWNER: "Owner", ADMIN: "Admin", MANAGER: "Manager", AGENT: "Agent" };

/** The order the server keeps seats in when nobody chooses: by role, then by who joined first. */
function inSeatOrder(members: OrgMember[]): OrgMember[] {
  return members
    .filter((member) => SEAT_ROLES.includes(member.role))
    .sort(
      (member, otherMember) =>
        SEAT_ROLES.indexOf(member.role) - SEAT_ROLES.indexOf(otherMember.role) || member.joinedAt.localeCompare(otherMember.joinedAt),
    );
}

/**
 * A downgrade to a plan smaller than the team: the owner chooses who keeps a
 * seat. Everyone else becomes a viewer when the new plan starts; nobody is
 * removed and nobody is billed for.
 */
export function KeepSeatsDialog({
  orgId,
  title,
  points,
  maxTeamMembers,
  startsWhen,
  confirmLabel,
  onConfirm,
  onCancel,
}: {
  orgId: string;
  title: string;
  /** What else the change does, one sentence each. */
  points: string[];
  maxTeamMembers: number;
  /** When the plan starts, to finish "The others become viewers …": "on 5 Dec 2026", "when you subscribe". */
  startsWhen: string;
  confirmLabel: string;
  onConfirm: (keepMemberIds: string[]) => void;
  onCancel: () => void;
}) {
  const { data: members, isLoading } = useOrgMembers(orgId);
  const seatedMembers = inSeatOrder(members ?? []);
  // Until the owner changes a tick, the seats go to the first in seat order.
  const [pickedMemberIds, setPickedMemberIds] = useState<string[] | null>(null);
  const keepMemberIds = pickedMemberIds ?? seatedMembers.slice(0, maxTeamMembers).map((member) => member.id);
  const membersBecomingViewers = seatedMembers.filter((member) => !keepMemberIds.includes(member.id));
  const hasTooManyChosen = keepMemberIds.length > maxTeamMembers;

  function setKeepsSeat(memberId: string, keepsSeat: boolean) {
    setPickedMemberIds(keepsSeat ? [...keepMemberIds, memberId] : keepMemberIds.filter((keptMemberId) => keptMemberId !== memberId));
  }

  return (
    <Dialog open onOpenChange={(isOpen) => !isOpen && onCancel()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            This plan allows {maxTeamMembers} team members. Choose who keeps a seat. The others become viewers {startsWhen}: they can
            still sign in and see everything, but not change it. Nobody is removed.
          </DialogDescription>
        </DialogHeader>

        {isLoading ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden /> Loading your team…
          </p>
        ) : (
          <ul className="max-h-64 divide-y overflow-y-auto rounded-lg border">
            {seatedMembers.map((member) => {
              const isOwner = member.role === "OWNER";
              const checkboxId = `keep-seat-${member.id}`;
              return (
                <li key={member.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                  <Checkbox
                    id={checkboxId}
                    checked={keepMemberIds.includes(member.id)}
                    // The owner always keeps a seat.
                    disabled={isOwner}
                    onCheckedChange={(checkedState) => setKeepsSeat(member.id, checkedState === true)}
                  />
                  <label htmlFor={checkboxId} className="min-w-0 flex-1 truncate text-foreground">
                    {member.user.firstName} {member.user.lastName}
                  </label>
                  <span className="shrink-0 text-xs text-muted-foreground">{ROLE_NAME[member.role]}</span>
                </li>
              );
            })}
          </ul>
        )}

        <p className={hasTooManyChosen ? "text-xs text-destructive" : "text-xs text-muted-foreground"} aria-live="polite">
          {keepMemberIds.length} of {maxTeamMembers} seats chosen.
          {hasTooManyChosen
            ? ` Untick ${keepMemberIds.length - maxTeamMembers} more.`
            : membersBecomingViewers.length > 0
              ? ` Becoming viewers: ${membersBecomingViewers.map((member) => member.user.firstName).join(", ")}.`
              : ""}
        </p>

        <ul className="list-disc space-y-1.5 pl-5 text-body">
          {points.map((point) => (
            <li key={point}>{point}</li>
          ))}
          <li>Open invitations that no longer fit the plan are cancelled.</li>
        </ul>

        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button disabled={isLoading || hasTooManyChosen} onClick={() => onConfirm(keepMemberIds)}>
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
