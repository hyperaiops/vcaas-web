import { requireUser } from "@/app/lib/auth/access";
import { authConfig } from "@/app/lib/auth/config";
import { getPrisma } from "@/app/lib/db";
import { serverSetupCommand } from "@/app/lib/deployment/setup-command";
import { issueHostEnrollment } from "@/app/lib/deployment/host-enrollment";
import { sshSetupScript } from "@/app/lib/deployment/ssh-setup";
import { createSetupToken } from "@/app/lib/deployment/ssh-setup-token";
import { errorResponse, jsonResponse } from "@/app/lib/workspace/api-helpers";
import { serverCheckSnapshot } from "../connection/state";
import { KeypairError } from "../keypair/shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ serverId: string }> };

export async function POST(request: Request, { params }: Context) {
  const auth = await requireUser(request).catch(() => null);
  if (!auth) return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "服务器设置暂时不可用。");
  if (!auth.ok) return auth.response;
  const { serverId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(serverId)) return errorResponse(404, "SERVER_NOT_FOUND", "未找到服务器。");
  try {
    const db = await getPrisma();
    const server = await serverCheckSnapshot(db, serverId, auth.user.id);
    if (!sshSetupScript(server.sshUser, server.publicKey)) return errorResponse(409, "KEYPAIR_INVALID", "服务器密钥无效。");
    const origin = authConfig().origin;
    if (!origin.startsWith("https://")) return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "设置脚本需要 HTTPS 地址。");
    const url = new URL("/api/v1/deployment/setup.sh", origin);
    const setupToken = createSetupToken(serverId, auth.user.id, server.sshUser, server.publicKey);
    const enrollment = await issueHostEnrollment(db, serverId, auth.user.id, server, setupToken);
    url.searchParams.set("token", setupToken);
    if (enrollment) url.searchParams.set("enrollment", enrollment);
    return jsonResponse({ command: serverSetupCommand(url.href), expiresInSeconds: 900 });
  } catch (error) {
    if (error instanceof KeypairError) return errorResponse(error.status, error.code, error.message);
    return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "无法生成服务器设置命令。");
  }
}
