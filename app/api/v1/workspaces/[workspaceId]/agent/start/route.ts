// POST /api/v1/workspaces/[workspaceId]/agent/start
//
// Ensures a PiWorker CR is Ready and opens a server-side WebSocket from this
// Next.js server to the agent's selected Service or public /v1/rpc endpoint.
// Credentials remain server-side; the browser POSTs prompts and reads an SSE
// event stream rather than connecting to the agent directly.

import { requireOwnedWorkspace } from "@/app/lib/auth/access";
import { ensureAgentSession } from "@/app/lib/bridge/session";
import { agentError, isClientId, parseLease, readAgentBody } from "../lease";
import { jsonResponse, errorResponse } from "@/app/lib/workspace/api-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ workspaceId: string }> };

export async function POST(_request: Request, { params }: Context) {
  const { workspaceId } = await params;
  const auth = await requireOwnedWorkspace(workspaceId, _request);
  if (!auth.ok) return auth.response;
  const body = await readAgentBody(_request);
  const lease = parseLease(body);
  if (!lease) return errorResponse(400, "INVALID_AGENT_LEASE", "请提供有效的页面租约。", { messageKey: "agent.invalidLease" });
  const recoveringTurnId = body.recoveringTurnId;
  if (recoveringTurnId !== undefined && !isClientId(recoveringTurnId)) {
    return errorResponse(400, "INVALID_AGENT_TURN", "页面版本已更新，请刷新后重试。", { messageKey: "agent.staleTurn" });
  }
  try {
    const recovery = await ensureAgentSession(workspaceId, lease, { existingOnly: body.existingOnly === true, recoveringTurnId });
    return jsonResponse({ apiVersion: "v1", connected: true, ...recovery });
  } catch (error) {
    return agentError(error, 503, "AGENT_START_FAILED", "无法启动工作区智能助手。", "agent.startFailed");
  }
}
