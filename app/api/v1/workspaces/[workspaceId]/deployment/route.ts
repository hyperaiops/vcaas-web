import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { requireOwnedWorkspace } from "@/app/lib/auth/access";
import { getPrisma } from "@/app/lib/db";
import { DeploymentInputError, deploymentAppName, readDeploymentJson } from "@/app/lib/deployment/inputs";
import { deploymentSettingsFields, environmentName, environmentValue, managedEnvironmentPurpose } from "@/app/lib/deployment/settings";
import { errorResponse, jsonResponse } from "@/app/lib/workspace/api-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ workspaceId: string }> };
type Variable = { name: string; kind: "runtime" | "build"; purpose: string; value?: string };

function parseVariables(value: unknown): Variable[] {
  if (!Array.isArray(value) || value.length > 48) throw new DeploymentInputError("环境变量数量无效。");
  const names = new Set<string>();
  return value.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new DeploymentInputError("环境变量无效。");
    const item = entry as Record<string, unknown>;
    const name = environmentName(item.name);
    const normalized = name.toUpperCase();
    if (names.has(normalized)) throw new DeploymentInputError("环境变量名称不能重复（不区分大小写）。");
    names.add(normalized);
    const kind = item.kind;
    if (kind !== "runtime" && kind !== "build") throw new DeploymentInputError("环境变量类型无效。");
    const value = "value" in item ? environmentValue(item.value) : undefined;
    return { name, kind, purpose: `env:${kind}:${name}`, ...(value !== undefined ? { value } : {}) };
  });
}

function publicConfiguration(config: {
  serverId: string; appName: string; domain: string; mode: "STATIC" | "SSR"; acmeEmail: string; version: number;
  secrets: { purpose: string }[];
}) {
  const environment = config.secrets.flatMap(({ purpose }) => {
    const match = managedEnvironmentPurpose(purpose);
    return match ? [{ name: match.name, kind: match.kind }] : [];
  });
  return { serverId: config.serverId, appName: config.appName, domain: config.domain, mode: config.mode, letsencryptEmail: config.acmeEmail, version: config.version, environment };
}

export async function GET(request: Request, { params }: Context) {
  const { workspaceId } = await params;
  const auth = await requireOwnedWorkspace(workspaceId, request).catch(() => null);
  if (!auth) return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "项目部署设置暂时不可用。");
  if (!auth.ok) return auth.response;
  try {
    const configuration = await (await getPrisma()).workspaceDeployment.findFirst({
      where: { workspaceId, ownerId: auth.user.id },
      select: { serverId: true, appName: true, domain: true, mode: true, acmeEmail: true, version: true, secrets: { select: { purpose: true }, orderBy: { purpose: "asc" } } },
    });
    return jsonResponse({ configuration: configuration ? publicConfiguration(configuration) : null });
  } catch {
    return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "项目部署设置暂时不可用。");
  }
}

export async function PUT(request: Request, { params }: Context) {
  const { workspaceId } = await params;
  const auth = await requireOwnedWorkspace(workspaceId, request).catch(() => null);
  if (!auth) return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "项目部署设置暂时不可用。");
  if (!auth.ok) return auth.response;
  try {
    const body = await readDeploymentJson(request);
    const { serverId, version: expectedVersion, domain, acmeEmail, mode } = deploymentSettingsFields(body);
    const appName = deploymentAppName(body.appName);
    if (domain.split(".")[0] !== appName) {
      throw new DeploymentInputError("应用名必须与域名的第一段一致。");
    }
    const variables = parseVariables(body.environment);
    const now = new Date().toISOString();
    const ownerId = auth.user.id;
    const db = await getPrisma();
    await db.$transaction(async (tx) => {
      // Serialize config updates and workspace deletion, including first creation.
      const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM workspaces WHERE id = ${workspaceId} AND owner_id = ${ownerId} FOR UPDATE`;
      if (!rows.length) throw new DeploymentInputError("未找到工作区。", 404);
      const servers = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM servers WHERE id = ${serverId} AND owner_id = ${ownerId} FOR UPDATE`;
      if (!servers.length) throw new DeploymentInputError("未找到服务器。", 404);
      const existing = await tx.workspaceDeployment.findFirst({ where: { workspaceId, ownerId }, select: { id: true, version: true, mode: true } });
      if ((existing?.version ?? null) !== expectedVersion) {
        throw new DeploymentInputError("部署设置已在其他页面更改，请重新打开后再保存。", 409);
      }
      const deploymentId = existing?.id ?? randomUUID();
      const allPrevious = existing ? await tx.deploymentSecret.findMany({
        where: { deploymentId, ownerId }, select: { purpose: true },
      }) : [];
      const previous = allPrevious.filter((entry) => managedEnvironmentPurpose(entry.purpose));
      // The legacy API has no source identifier and cannot safely resolve these.
      const previousLogicalNames = new Set<string>();
      for (const entry of previous) {
        const name = managedEnvironmentPurpose(entry.purpose)!.name.toUpperCase();
        if (previousLogicalNames.has(name)) {
          throw new DeploymentInputError("存在重复的环境变量，请在部署设置中解决后再保存。", 409);
        }
        previousLogicalNames.add(name);
      }
      const previousNames = new Set(previous.map((entry) => entry.purpose));
      for (const variable of variables) {
        if (variable.value === undefined && !previousNames.has(variable.purpose)) {
          throw new DeploymentInputError("新建或更改类型的环境变量必须填写值。");
        }
      }
      const data = { serverId, appName, domain, mode: mode ?? existing?.mode ?? "SSR", acmeEmail, updatedAt: now } as const;
      if (existing) {
        await tx.workspaceDeployment.update({ where: { id: deploymentId }, data: { ...data, version: { increment: 1 } } });
      } else {
        await tx.workspaceDeployment.create({ data: { id: deploymentId, ownerId, workspaceId, ...data, createdAt: now } });
      }
      const wanted = new Set(variables.map((item) => item.purpose));
      const removed = previous.filter((item) => !wanted.has(item.purpose)).map((item) => item.purpose);
      if (removed.length) await tx.deploymentSecret.deleteMany({ where: { deploymentId, ownerId, purpose: { in: removed } } });
      for (const variable of variables) {
        if (variable.value === undefined) continue;
        // A case-insensitive database upsert could overwrite an unknown purpose.
        // Update only an exactly matched managed row; otherwise insert and let a
        // database collision abort the whole transaction without losing data.
        if (previousNames.has(variable.purpose)) {
          await tx.deploymentSecret.update({
            where: { deploymentId_ownerId_purpose: { deploymentId, ownerId, purpose: variable.purpose } },
            data: { value: variable.value, updatedAt: now },
          });
        } else {
          await tx.deploymentSecret.create({
            data: { ownerId, deploymentId, purpose: variable.purpose, value: variable.value, createdAt: now, updatedAt: now },
          });
        }
      }
    });
    return jsonResponse({ saved: true, version: (expectedVersion ?? 0) + 1 });
  } catch (error) {
    if (error instanceof DeploymentInputError) return errorResponse(error.status, "INVALID_DEPLOYMENT_INPUT", error.message);
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return errorResponse(409, "DEPLOYMENT_CONFLICT", "部署设置与现有记录冲突，请检查应用名或环境变量。");
    }
    return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "无法保存项目设置。请检查数据库连接和迁移。");
  }
}
