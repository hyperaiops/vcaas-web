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
type Variable = { name: string; value: string; source?: string };

function parseVariables(value: unknown): Variable[] {
  if (!Array.isArray(value) || value.length > 48) throw new DeploymentInputError("环境变量数量无效。");
  const names = new Set<string>();
  const sources = new Set<string>();
  return value.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new DeploymentInputError("环境变量无效。");
    const item = entry as Record<string, unknown>;
    const name = environmentName(item.name);
    const normalized = name.toUpperCase();
    if (names.has(normalized)) throw new DeploymentInputError("环境变量名称不能重复（不区分大小写）。");
    names.add(normalized);
    const variableValue = environmentValue(item.value);
    if ("source" in item) {
      if (typeof item.source !== "string" || !managedEnvironmentPurpose(item.source) || sources.has(item.source)) {
        throw new DeploymentInputError("环境变量来源无效或重复，请重新打开设置。");
      }
      sources.add(item.source);
      return { name, value: variableValue, source: item.source };
    }
    return { name, value: variableValue };
  });
}

export async function PUT(request: Request, { params }: Context) {
  const { workspaceId } = await params;
  const auth = await requireOwnedWorkspace(workspaceId, request).catch(() => null);
  if (!auth) return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "项目部署设置暂时不可用。");
  if (!auth.ok) return auth.response;
  try {
    // 48 values of 32 KiB may expand sixfold when encoded as JSON escapes.
    const body = await readDeploymentJson(request, 10 * 1024 * 1024);
    const { serverId, version: expectedVersion, domain, acmeEmail, mode } = deploymentSettingsFields(body);
    const appName = deploymentAppName(domain.split(".")[0]);
    const variables = parseVariables(body.environment);
    const ownerId = auth.user.id;
    const now = new Date().toISOString();
    const db = await getPrisma();
    await db.$transaction(async (tx) => {
      // Same lock order as the legacy writer; also serializes workspace deletion.
      const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM workspaces WHERE id = ${workspaceId} AND owner_id = ${ownerId} FOR UPDATE`;
      if (!rows.length) throw new DeploymentInputError("未找到工作区。", 404);
      const servers = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM servers WHERE id = ${serverId} AND owner_id = ${ownerId} FOR UPDATE`;
      if (!servers.length) throw new DeploymentInputError("未找到服务器。", 404);
      const existing = await tx.workspaceDeployment.findFirst({ where: { workspaceId, ownerId }, select: { id: true, version: true, mode: true } });
      if ((existing?.version ?? null) !== expectedVersion) {
        throw new DeploymentInputError("部署设置已在其他页面更改，请重新打开后再保存。", 409);
      }
      const deploymentId = existing?.id ?? randomUUID();
      const previous = existing ? await tx.deploymentSecret.findMany({
        where: { deploymentId, ownerId }, select: { purpose: true },
      }) : [];
      const managed = previous.filter((entry) => managedEnvironmentPurpose(entry.purpose));
      const previousPurposes = new Set(managed.map((entry) => entry.purpose));
      const resolved = variables.map((variable) => {
        if (variable.source !== undefined && !previousPurposes.has(variable.source)) {
          throw new DeploymentInputError("环境变量来源已更改，请重新打开设置。", 409);
        }
        const kind = variable.source ? managedEnvironmentPurpose(variable.source)!.kind : "build";
        return { ...variable, purpose: `env:${kind}:${variable.name}` };
      });
      // Only exact, unchanged sources are updated in place. Removed or renamed
      // managed rows are explicitly deleted; unknown purposes are untouched.
      const unchanged = new Set(resolved.filter((item) => item.source === item.purpose).map((item) => item.purpose));
      const removed = managed.filter((entry) => !unchanged.has(entry.purpose)).map((entry) => entry.purpose);
      const data = { serverId, appName, domain, mode: mode ?? existing?.mode ?? "SSR", acmeEmail, updatedAt: now } as const;
      if (existing) {
        await tx.workspaceDeployment.update({ where: { id: deploymentId }, data: { ...data, version: { increment: 1 } } });
      } else {
        await tx.workspaceDeployment.create({ data: { id: deploymentId, ownerId, workspaceId, ...data, createdAt: now } });
      }
      if (removed.length) await tx.deploymentSecret.deleteMany({ where: { deploymentId, ownerId, purpose: { in: removed } } });
      for (const variable of resolved) {
        if (variable.source === variable.purpose) {
          await tx.deploymentSecret.update({
            where: { deploymentId_ownerId_purpose: { deploymentId, ownerId, purpose: variable.purpose } },
            data: { value: variable.value, updatedAt: now },
          });
        } else {
          // Never upsert: MySQL's case/accent-insensitive collation could cause
          // it to overwrite an unrecognized row. A collision rolls back instead.
          await tx.deploymentSecret.create({
            data: { ownerId, deploymentId, purpose: variable.purpose, value: variable.value, createdAt: now, updatedAt: now },
          });
        }
      }
    });
    return jsonResponse({ saved: true, version: (expectedVersion ?? 0) + 1, appName });
  } catch (error) {
    if (error instanceof DeploymentInputError) return errorResponse(error.status, "INVALID_DEPLOYMENT_INPUT", error.message);
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return errorResponse(409, "DEPLOYMENT_CONFLICT", "部署设置与现有记录冲突，请检查应用名或环境变量。");
    }
    return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "无法保存项目设置。请检查数据库连接和迁移。");
  }
}
