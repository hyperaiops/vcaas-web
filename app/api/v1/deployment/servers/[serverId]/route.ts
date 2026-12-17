import { Prisma } from "@prisma/client";
import { requireUser } from "@/app/lib/auth/access";
import { getPrisma } from "@/app/lib/db";
import { errorResponse, jsonResponse } from "@/app/lib/workspace/api-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ serverId: string }> };

/** Unregister only. This never connects to or modifies the remote server. */
export async function DELETE(request: Request, { params }: Context) {
  const auth = await requireUser(request).catch(() => null);
  if (!auth) return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "服务器设置暂时不可用。");
  if (!auth.ok) return auth.response;
  const { serverId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(serverId)) return errorResponse(404, "SERVER_NOT_FOUND", "未找到服务器。");
  try {
    const db = await getPrisma();
    const result = await db.server.deleteMany({ where: { id: serverId, ownerId: auth.user.id } });
    if (!result.count) return errorResponse(404, "SERVER_NOT_FOUND", "未找到服务器。");
    return jsonResponse({ deleted: true });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") {
      return errorResponse(409, "SERVER_IN_USE", "该服务器仍被项目使用，请先解除关联。");
    }
    return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "无法删除服务器设置。");
  }
}
