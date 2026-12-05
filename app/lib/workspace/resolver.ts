// Shared resolver for the per-workspace GET endpoints (manifest, tree,
// snapshot). Builds the tree from the PiWorker bridge's file endpoints (the
// workspace lives on the agent pod's Longhorn PVC — this app holds no volume),
// updates the stored revision, and returns it — or an error Response if the
// workspace doesn't exist or its files can't be represented.

import { WorkspaceTreeError, type BuiltTree } from "./builder";
import { buildRemoteTree } from "./remote-builder";
import { ensurePiWorker, fetchTreeEntries } from "../bridge/k8s";
import { touchWorkspaceActivity } from "../bridge/session";
import { updateWorkspaceRevision } from "../db";
import { requireOwnedWorkspace } from "../auth/access";
import { errorResponse } from "./api-helpers";
import type { WorkspaceLimits, WorkspaceRow } from "./types";

export type ResolveResult =
  | { ok: true; workspace: WorkspaceRow; tree: BuiltTree }
  | { ok: false; response: Response };

export async function resolveWorkspaceTree(
  workspaceId: string,
  limits?: WorkspaceLimits,
): Promise<ResolveResult> {
  const auth = await requireOwnedWorkspace(workspaceId);
  if (!auth.ok) return auth;
  const { workspace } = auth;
  touchWorkspaceActivity(workspaceId);
  try {
    const handle = await ensurePiWorker(workspace.id);
    const entries = await fetchTreeEntries(handle);
    const tree = await buildRemoteTree(handle, entries, limits);
    if (workspace.revision !== tree.revision) {
      await updateWorkspaceRevision(workspace.id, tree.revision, auth.user.id);
    }
    return { ok: true, workspace, tree };
  } catch (error) {
    if (error instanceof WorkspaceTreeError) {
      return {
        ok: false,
        response: errorResponse(422, error.code, error.message,
          error.messageKey ? { messageKey: error.messageKey, args: error.args } : undefined),
      };
    }
    return { ok: false, response: errorResponse(500, "WORKSPACE_INVALID", "无法检查工作区。", { messageKey: "workspace.invalid" }) };
  }
}
