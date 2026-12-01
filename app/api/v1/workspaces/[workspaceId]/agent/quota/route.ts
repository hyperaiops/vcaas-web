// GET /api/v1/workspaces/[workspaceId]/agent/quota
//
// Returns this workspace's disk usage and provisioned capacity so the chat
// panel can show "used / total" without computing anything client-side.
// Both numbers come from the workspace's Longhorn volume (the agent pod's
// PVC); the web app holds no workspace volume of its own. There is no soft
// quota enforcement — the PVC capacity is the hard limit (writes fail with
// ENOSPC), so these numbers are display-only.

import { requireOwnedWorkspace } from "@/app/lib/auth/access";
import { jsonResponse } from "@/app/lib/workspace/api-helpers";
import { longhornWorkspaceUsage } from "@/app/lib/bridge/k8s";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ workspaceId: string }> };

export async function GET(request: Request, { params }: Context) {
  const { workspaceId } = await params;
  const auth = await requireOwnedWorkspace(workspaceId, request);
  if (!auth.ok) return auth.response;
  const { usedBytes, capacityBytes } = await longhornWorkspaceUsage(workspaceId).catch(() => ({ usedBytes: null, capacityBytes: null }));
  return jsonResponse({
    apiVersion: "v1",
    workspaceId,
    usedBytes,
    // The real provisioned capacity of the Longhorn PVC — the hard limit.
    maxBytes: capacityBytes,
    remainingBytes: usedBytes === null || capacityBytes === null ? null : Math.max(0, capacityBytes - usedBytes),
  });
}
