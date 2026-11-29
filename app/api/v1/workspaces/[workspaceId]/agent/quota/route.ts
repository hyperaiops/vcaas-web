// GET /api/v1/workspaces/[workspaceId]/agent/quota
//
// Returns the caller's disk usage and ceiling for this workspace so the chat
// panel can show "available space" without computing anything client-side.
// Usage is read from the workspace's Longhorn volume (the agent pod's PVC);
// the web app holds no workspace volume of its own.

import { requireOwnedWorkspace } from "@/app/lib/auth/access";
import { jsonResponse } from "@/app/lib/workspace/api-helpers";
import { getUserQuotas } from "@/app/lib/workspace/usage";
import { longhornWorkspaceUsage } from "@/app/lib/bridge/k8s";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ workspaceId: string }> };

export async function GET(request: Request, { params }: Context) {
  const { workspaceId } = await params;
  const auth = await requireOwnedWorkspace(workspaceId, request);
  if (!auth.ok) return auth.response;
  const { maxAgentBytes } = getUserQuotas();
  const usedBytes = await longhornWorkspaceUsage(workspaceId).catch(() => null);
  return jsonResponse({
    apiVersion: "v1",
    workspaceId,
    usedBytes,
    // Display ceiling only — the hard limit is the PVC's Longhorn capacity.
    maxBytes: maxAgentBytes,
    remainingBytes: usedBytes === null ? null : Math.max(0, maxAgentBytes - usedBytes),
    overQuota: usedBytes !== null && usedBytes > maxAgentBytes,
  });
}
