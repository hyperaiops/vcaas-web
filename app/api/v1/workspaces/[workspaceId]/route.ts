import { resolveWorkspaceTree } from "@/app/lib/workspace/resolver";
import { jsonResponse, errorResponse } from "@/app/lib/workspace/api-helpers";
import { deleteWorkspace, renameWorkspace } from "@/app/lib/db";
import { DeploymentInputError, readDeploymentJson } from "@/app/lib/deployment/inputs";
import { requireOwnedWorkspace } from "@/app/lib/auth/access";
import { forceShutdown } from "@/app/lib/bridge/session";
import { deleteWorkspaceVolume } from "@/app/lib/bridge/k8s";
import { getWorkspaceLimits } from "@/app/lib/workspace/limits";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ workspaceId: string }> };

export async function GET(_request: Request, { params }: Context) {
  const { workspaceId } = await params;
  const resolved = await resolveWorkspaceTree(workspaceId);
  if (!resolved.ok) return resolved.response;
  const { workspace, tree } = resolved;

  return jsonResponse({
    apiVersion: "v1",
    workspace: { id: workspace.id, revision: tree.revision },
    limits: getWorkspaceLimits(),
  });
}

// PATCH — update the display name without changing the workspace identity.
export async function PATCH(request: Request, { params }: Context) {
  const { workspaceId } = await params;
  const auth = await requireOwnedWorkspace(workspaceId, request).catch(() => null);
  if (!auth) return errorResponse(503, "WORKSPACE_UNAVAILABLE", "工作区暂时不可用，请稍后重试。");
  if (!auth.ok) return auth.response;

  let body: Record<string, unknown>;
  try { body = await readDeploymentJson(request, 4096); } catch (error) {
    if (error instanceof DeploymentInputError) return errorResponse(error.status, "INVALID_REQUEST", error.message);
    return errorResponse(400, "INVALID_REQUEST", "请求正文必须是有效的 JSON。");
  }
  if (typeof body.name !== "string") return errorResponse(400, "INVALID_REQUEST", "必须提供有效的工作区名称。");
  const name = body.name.trim();
  if (!name || name.length > 255 || /[\x00-\x1f\x7f]/.test(name)) {
    return errorResponse(400, "INVALID_REQUEST", "工作区名称不能为空或超过 255 个字符，且不能包含控制字符。");
  }
  try {
    if (!await renameWorkspace(workspaceId, auth.user.id, name)) {
      return errorResponse(404, "WORKSPACE_NOT_FOUND", "未找到该工作区。", { messageKey: "workspace.notFound" });
    }
    return jsonResponse({ apiVersion: "v1", workspace: { id: workspaceId, name } });
  } catch {
    return errorResponse(503, "WORKSPACE_UNAVAILABLE", "无法保存工作区名称，请稍后重试。");
  }
}

// DELETE — remove a workspace: shutting down the agent deletes the PiWorker
// CR; the Longhorn claim is removed explicitly (the operator keeps no ownerRef
// on it, so CR deletion alone would leak the volume); the DB row is removed
// last. Deleting the agent first means a crash between the two leaves an
// orphaned DB row (re-deletable) rather than orphaned resources.
export async function DELETE(_request: Request, { params }: Context) {
  const { workspaceId } = await params;
  const auth = await requireOwnedWorkspace(workspaceId, _request);
  if (!auth.ok) return auth.response;
  try {
    await forceShutdown(workspaceId);
  } catch {
    return errorResponse(503, "WORKSPACE_AGENT_SHUTDOWN_FAILED", "无法停止工作区智能助手，请稍后重试删除。", { messageKey: "workspace.agentShutdownFailed" });
  }
  await deleteWorkspaceVolume(workspaceId).catch(() => {});
  await deleteWorkspace(workspaceId, auth.user.id);
  return jsonResponse({ apiVersion: "v1", deleted: workspaceId });
}

