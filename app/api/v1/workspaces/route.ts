import { randomBytes } from "node:crypto";
import { jsonResponse, errorResponse } from "@/app/lib/workspace/api-helpers";
import { listWorkspaces, countWorkspaces, createWorkspace, workspaceIdUsed, deleteWorkspace, WorkspaceError } from "@/app/lib/db";
import { requireUser } from "@/app/lib/auth/access";
import { getUserQuotas } from "@/app/lib/workspace/usage";
import { isValidWorkspaceId, type WorkspaceRow } from "@/app/lib/workspace/types";
import { ensurePiWorker, deletePiWorker, deleteWorkspaceVolume, uploadTemplate, fetchTreeEntries, longhornWorkspaceUsage, cloudComputerState } from "@/app/lib/bridge/k8s";
import { getTemplateTarball } from "@/app/lib/workspace/template";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function publicWorkspace(row: WorkspaceRow) {
  return { id: row.id, name: row.name, revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt };
}

export async function GET() {
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const rows = await listWorkspaces(auth.user.id);
  // Disk usage comes from each workspace's Longhorn Volume CR — one K8s read
  // per workspace, issued concurrently. Per-user workspace count is capped
  // (default 3), so this stays cheap; individual failures degrade to "unknown"
  // rather than failing the list.
  const { maxWorkspaces } = getUserQuotas();
  const [usages, states] = await Promise.all([
    Promise.all(rows.map((row) => longhornWorkspaceUsage(row.id).catch(() => ({ usedBytes: null, capacityBytes: null })))),
    Promise.all(rows.map((row) => cloudComputerState(row.id))),
  ]);
  return jsonResponse({
    apiVersion: "v1",
    quota: { maxWorkspaces, usedWorkspaces: rows.length },
    workspaces: rows.map((row, index) => ({ ...publicWorkspace(row), usage: usages[index], cloudComputer: states[index] })),
  });
}

export async function POST(request: Request) {
  const auth = await requireUser(request);
  if (!auth.ok) return auth.response;
  let body: { name?: unknown; id?: unknown };
  try { body = await request.json(); } catch {
    return errorResponse(400, "INVALID_REQUEST", "请求正文必须是有效的 JSON。", { messageKey: "request.invalidJson" });
  }
  if (!body || typeof body !== "object") return errorResponse(400, "INVALID_REQUEST", "请求正文必须是一个对象。", { messageKey: "request.bodyNotObject" });
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!name) return errorResponse(400, "INVALID_REQUEST", "必须提供非空的 name 字段。", { messageKey: "request.nameRequired" });
  if (id && !isValidWorkspaceId(id)) return errorResponse(400, "INVALID_WORKSPACE_ID", "工作区 ID 只能包含小写字母、数字和连字符。", { messageKey: "workspace.invalidId" });
  const { maxWorkspaces } = getUserQuotas();
  if ((await countWorkspaces(auth.user.id)) >= maxWorkspaces) {
    return errorResponse(429, "WORKSPACE_LIMIT", `最多只能创建 ${maxWorkspaces} 个项目，请先删除不再需要的项目。`, { messageKey: "workspace.limitReached", args: { max: maxWorkspaces } });
  }
  // Workspaces live on the agent pod's Longhorn PVC, not on local disk: the
  // DB row reserves the identity, the PiWorker is ensured, and the template
  // tarball initialises the empty volume through the bridge.
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "") || "workspace";
  for (let attempt = 0; attempt < 10; attempt++) {
    const finalId = id || `${slug}-${randomBytes(6).toString("hex")}`;
    if (await workspaceIdUsed(finalId)) {
      if (!id) continue;
      return errorResponse(409, "WORKSPACE_EXISTS", "该 ID 的工作区已存在。", { messageKey: "workspace.exists" });
    }
    // Logical identifier only — no local directory backs this workspace.
    const rootPath = `piworker://${finalId}`;
    let row: WorkspaceRow;
    try {
      row = await createWorkspace({ id: finalId, name, rootPath, ownerId: auth.user.id });
    } catch (error) {
      if (error instanceof WorkspaceError) {
        if (error.code === "WORKSPACE_EXISTS" && !id) continue;
        return errorResponse(409, error.code, error.message,
          error.messageKey ? { messageKey: error.messageKey, args: error.args } : undefined);
      }
      return errorResponse(500, "WORKSPACE_CREATE_FAILED", "无法初始化工作区。", { messageKey: "workspace.initFailed" });
    }
    try {
      const handle = await ensurePiWorker(finalId);
      await uploadTemplate(handle, await getTemplateTarball());
      return jsonResponse({ apiVersion: "v1", workspace: publicWorkspace(row) }, 201);
    } catch (error) {
      // Diagnose template refusal: when the bridge claims the fresh volume is
      // "not empty", log what its own tree endpoint actually sees so the
      // offending entries are visible in the server log.
      if (error instanceof Error && error.message.includes("非空")) {
        try {
          const handle = await ensurePiWorker(finalId);
          const entries = await fetchTreeEntries(handle);
          console.error(`[workspaces] bridge reported non-empty for ${finalId}; tree entries:`, entries.map((e) => `${e.dir ? "d" : "f"} ${e.path}`).slice(0, 50));
        } catch (diagErr) {
          console.error(`[workspaces] non-empty diagnosis failed for ${finalId}:`, diagErr);
        }
      }
      // Roll back: the PiWorker CR goes first, then the Longhorn claim it
      // provisioned (the operator keeps no ownerRef on it — without this the
      // claim leaks and a retried create hits "workspace not empty").
      await deletePiWorker(finalId).catch(() => {});
      await deleteWorkspaceVolume(finalId).catch(() => {});
      await deleteWorkspace(finalId, auth.user.id).catch(() => {});
      if (error instanceof WorkspaceError) {
        return errorResponse(409, error.code, error.message,
          error.messageKey ? { messageKey: error.messageKey, args: error.args } : undefined);
      }
      // Surface the cause server-side and in the response detail — a bare
      // "无法初始化工作区" hides actionable failures (kubectl missing, port
      // in use, reconcile timeouts, bridge 4xx/5xx).
      console.error(`[workspaces] create ${finalId} failed:`, error);
      const detail = error instanceof Error ? error.message : String(error);
      return errorResponse(500, "WORKSPACE_CREATE_FAILED", `无法初始化工作区。${detail}`, { messageKey: "workspace.initFailed" });
    }
  }
  return errorResponse(409, "WORKSPACE_EXISTS", "无法分配工作区 ID。", { messageKey: "workspace.idAllocationFailed" });
}
