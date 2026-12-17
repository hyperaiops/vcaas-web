// Release only this page's lease; navigation can keep the worker warm.
import { requireOwnedWorkspace } from "@/app/lib/auth/access";
import { releaseAgentLease } from "@/app/lib/bridge/session";
import { jsonResponse, errorResponse } from "@/app/lib/workspace/api-helpers";
import { agentError, parseLease, readAgentBody } from "../lease";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ workspaceId: string }> };

export async function POST(request: Request, { params }: Context) {
  const { workspaceId } = await params;
  const auth = await requireOwnedWorkspace(workspaceId, request);
  if (!auth.ok) return auth.response;
  const body = await readAgentBody(request);
  const lease = parseLease(body);
  if (!lease) return errorResponse(400, "INVALID_AGENT_LEASE", "请提供有效的页面租约。", { messageKey: "agent.invalidLease" });
  try {
    const keepWarm = body.keepWarm === true;
    await releaseAgentLease(workspaceId, lease, keepWarm);
    return jsonResponse(keepWarm ? { apiVersion: "v1", released: workspaceId } : { apiVersion: "v1", stopped: workspaceId });
  } catch (error) {
    return agentError(error, 500, "AGENT_STOP_FAILED", "无法停止工作区智能助手。", "agent.stopFailed");
  }
}
