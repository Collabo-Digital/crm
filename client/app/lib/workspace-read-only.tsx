import { createContext, useContext } from "react";

/**
 * True while the workspace is read-only for the person using the app (no plan
 * pays for it): lime and red buttons are greyed out, since the server would
 * refuse what they do. Off by default, so screens outside the app layout are
 * never affected.
 */
const WorkspaceReadOnlyContext = createContext(false);

export const WorkspaceReadOnlyProvider = WorkspaceReadOnlyContext.Provider;

export function useIsWorkspaceReadOnly(): boolean {
  return useContext(WorkspaceReadOnlyContext);
}

/**
 * Areas that still work in a read-only workspace, because the server allows
 * them: paying (Billing), the person's own account, and leaving or deleting
 * the workspace.
 */
export function ReadOnlyExempt({ children }: { children: React.ReactNode }) {
  return <WorkspaceReadOnlyContext.Provider value={false}>{children}</WorkspaceReadOnlyContext.Provider>;
}
