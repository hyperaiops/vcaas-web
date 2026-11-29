import { resolveWorkspaceTree } from "@/app/lib/workspace/resolver";
import { jsonResponse, errorResponse } from "@/app/lib/workspace/api-helpers";
import { deleteWorkspace } from "@/app/lib/db";
import { requireOwnedWorkspace } from "@/app/lib/auth/access";
import { forceShutdown } from "@/app/lib/bridge/session";
import { getWorkspaceLimits } from "@/app/lib/workspace/limits";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ workspaceId: string }> };

export async function GET(_request: Request, { params }: Context) {
  const { workspaceId } = await params;
  const resolved = await resolveWorkspaceTree(workspaceId);
  if (!resolved.ok) return resolved.response;
  const { workspace, tree } = resolved;

  const base = `/api/v1/workspaces/${workspace.id}`;
  return jsonResponse({
    apiVersion: "v1",
    workspace: { id: workspace.id, revision: tree.revision },
    limits: getWorkspaceLimits(),
    // The tree is served by the PiWorker bridge; no snapshot mount source.
    defaultMountSource: "tree",
    mountSources: {
      tree: { status: "ready", href: `${base}/tree`, mediaType: "application/vnd.webcontainer.tree+json", sizeBytes: tree.sizeBytes },
      snapshot: { status: "unavailable" },
    },
  });
}

// DELETE — remove a workspace: shutting down the agent deletes the PiWorker
// CR, and the operator's finalizer garbage-collects the workspace volume; the
// DB row is removed last. Deleting the agent first means a crash between the
// two leaves an orphaned DB row (re-deletable) rather than orphaned resources.
export async function DELETE(_request: Request, { params }: Context) {
  const { workspaceId } = await params;
  const auth = await requireOwnedWorkspace(workspaceId, _request);
  if (!auth.ok) return auth.response;
  try {
    await forceShutdown(workspaceId);
  } catch {
    return errorResponse(503, "WORKSPACE_AGENT_SHUTDOWN_FAILED", "无法停止工作区智能助手，请稍后重试删除。", { messageKey: "workspace.agentShutdownFailed" });
  }
  await deleteWorkspace(workspaceId, auth.user.id);
  return jsonResponse({ apiVersion: "v1", deleted: workspaceId });
}

