import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { requireUser } from "@/app/lib/auth/access";
import { getPrisma } from "@/app/lib/db";
import { DeploymentInputError, deploymentServerHost, deploymentString, readDeploymentJson } from "@/app/lib/deployment/inputs";
import { generateDeploymentSshKey } from "@/app/lib/deployment/ssh-key";
import { errorResponse, jsonResponse } from "@/app/lib/workspace/api-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const publicFields = {
  id: true, name: true, host: true, port: true, sshUser: true, publicKey: true, hostKey: true,
} as const;

export async function GET() {
  const auth = await requireUser().catch(() => null);
  if (!auth) return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "服务器设置暂时不可用。");
  if (!auth.ok) return auth.response;
  try {
    const servers = await (await getPrisma()).server.findMany({
      where: { ownerId: auth.user.id }, select: publicFields, orderBy: { createdAt: "asc" },
    });
    return jsonResponse({ servers });
  } catch {
    return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "服务器设置暂时不可用。");
  }
}

export async function POST(request: Request) {
  const auth = await requireUser(request).catch(() => null);
  if (!auth) return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "服务器设置暂时不可用。");
  if (!auth.ok) return auth.response;
  try {
    const body = await readDeploymentJson(request);
    const name = deploymentString(body.name, "服务器名称", 191);
    const host = deploymentServerHost(body.host);
    const sshUser = deploymentString(body.sshUser, "SSH 用户名", 32);
    if (!/^[a-z_][a-z0-9_-]*$/.test(sshUser)) throw new DeploymentInputError("SSH 用户名无效。");
    const port = body.port;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new DeploymentInputError("SSH 端口必须在 1 到 65535 之间。");
    }
    const id = randomUUID();
    const keys = generateDeploymentSshKey();
    const now = new Date().toISOString();
    const db = await getPrisma();
    const server = await db.$transaction(async (tx) => {
      // Serialize the per-user quota check so concurrent requests cannot bypass it.
      const users = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM auth_users WHERE id = ${auth.user.id} FOR UPDATE`;
      if (!users.length) throw new DeploymentInputError("用户不存在。", 404);
      if (await tx.server.count({ where: { ownerId: auth.user.id } }) >= 10) {
        throw new DeploymentInputError("最多可添加 10 台服务器。", 429);
      }
      const created = await tx.server.create({
        data: { id, ownerId: auth.user.id, name, host, port, sshUser, publicKey: keys.publicKey, createdAt: now, updatedAt: now },
        select: publicFields,
      });
      await tx.serverSecret.create({
        data: { ownerId: auth.user.id, serverId: id, purpose: "ssh-private-key", value: keys.privateKey, createdAt: now, updatedAt: now },
      });
      return created;
    });
    return jsonResponse({ server }, 201);
  } catch (error) {
    if (error instanceof DeploymentInputError) return errorResponse(error.status, "INVALID_DEPLOYMENT_INPUT", error.message);
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return errorResponse(409, "SERVER_EXISTS", "已存在同名服务器。");
    }
    return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "无法保存服务器。请检查数据库连接和迁移。");
  }
}
