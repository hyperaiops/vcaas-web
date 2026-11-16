// GET /api/v1/workspaces/[workspaceId]/agent/quota
//
// Returns the caller's disk usage and ceiling for this workspace so the chat
// panel can show "available space" without computing anything client-side.

import { requireWorkspaceAccess } from "@/app/lib/auth/access";
import { getAccessibleWorkspace } from "@/app/lib/db";
import { jsonResponse, errorResponse } from "@/app/lib/workspace/api-helpers";
import { getUserQuotas, workspaceDiskUsage } from "@/app/lib/workspace/usage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ workspaceId: string }> };

export async function GET(request: Request, { params }: Context) {
  const { workspaceId } = await params;
  const auth = await requireWorkspaceAccess(workspaceId, request);
  if (!auth.ok) return auth.response;
  const row = await getAccessibleWorkspace(workspaceId, auth.user.id);
  if (!row) return errorResponse(404, "WORKSPACE_NOT_FOUND", "未找到该工作区。", { messageKey: "workspace.notFound" });
  const { maxAgentBytes } = getUserQuotas();
  const usedBytes = await workspaceDiskUsage(row.rootPath).catch(() => null);
  return jsonResponse({
    apiVersion: "v1",
    workspaceId,
    usedBytes,
    maxBytes: maxAgentBytes,
    remainingBytes: usedBytes === null ? null : Math.max(0, maxAgentBytes - usedBytes),
    overQuota: usedBytes !== null && usedBytes > maxAgentBytes,
  });
}
