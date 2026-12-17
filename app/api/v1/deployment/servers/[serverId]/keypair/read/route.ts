import { requireUser } from "@/app/lib/auth/access";
import { getPrisma } from "@/app/lib/db";
import { errorResponse, jsonResponse } from "@/app/lib/workspace/api-helpers";
import { assertValidKeypair, KeypairError, lockedKeypair } from "../shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ serverId: string }> };

/** Read only: never replace an existing key or contact the remote server. */
export async function POST(request: Request, { params }: Context) {
  const auth = await requireUser(request).catch(() => null);
  if (!auth) return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "服务器设置暂时不可用。");
  if (!auth.ok) return auth.response;
  const { serverId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(serverId)) return errorResponse(404, "SERVER_NOT_FOUND", "未找到服务器。");
  try {
    const db = await getPrisma();
    const pair = await db.$transaction(async (tx) => {
      const current = await lockedKeypair(tx, serverId, auth.user.id);
      assertValidKeypair(current);
      return { publicKey: current.publicKey };
    });
    return jsonResponse(pair, 200, { "x-content-type-options": "nosniff" });
  } catch (error) {
    if (error instanceof KeypairError) return errorResponse(error.status, error.code, error.message);
    return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "无法读取服务器密钥。");
  }
}
