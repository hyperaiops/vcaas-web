import { requireUser } from "@/app/lib/auth/access";
import { getPrisma } from "@/app/lib/db";
import { DeploymentInputError, readDeploymentJson } from "@/app/lib/deployment/inputs";
import { errorResponse } from "@/app/lib/workspace/api-helpers";
import { KeypairError, rejectUnsafeKeypairReset } from "../shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ serverId: string }> };

/** Fail closed until remote revocation and interrupted-operation recovery are safe. */
export async function POST(request: Request, { params }: Context) {
  const auth = await requireUser(request).catch(() => null);
  if (!auth) return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "服务器设置暂时不可用。");
  if (!auth.ok) return auth.response;
  const { serverId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(serverId)) return errorResponse(404, "SERVER_NOT_FOUND", "未找到服务器。");
  try {
    const body = await readDeploymentJson(request, 4096);
    const expectedPublicKey = body.expectedPublicKey;
    if (typeof expectedPublicKey !== "string" || !expectedPublicKey || expectedPublicKey.length > 512 || /[\x00-\x1f\x7f]/.test(expectedPublicKey)) {
      throw new DeploymentInputError("当前公钥无效。");
    }
    const db = await getPrisma();
    await db.$transaction((tx) => rejectUnsafeKeypairReset(tx, serverId, auth.user.id, expectedPublicKey));
    // The rejection is unconditional; retain a fail-closed response even if a
    // future implementation accidentally resolves without revoking remotely.
    return errorResponse(503, "KEYPAIR_RESET_UNAVAILABLE", "未重置密钥；无法确认远程密钥已撤销。");
  } catch (error) {
    if (error instanceof DeploymentInputError) return errorResponse(error.status, "INVALID_DEPLOYMENT_INPUT", error.message);
    if (error instanceof KeypairError) return errorResponse(error.status, error.code, error.message);
    return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "无法重置服务器密钥。");
  }
}
