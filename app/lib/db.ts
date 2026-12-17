// Server-only MySQL layer for workspace metadata.
//
// MySQL is the index: it stores workspace rows (id, name, root path,
// timestamps, last computed revision) plus the auth tables. The actual files
// for each workspace live on the workspace's agent volume and are served by
// the bridge — the web app holds no workspace files of its own.
//
// This server-only module connects Prisma to the MySQL 8.0 database via
// DATABASE_URL (mysql://user:pass@host:3306/dbname). The schema is managed by
// Prisma Migrate (prisma/migrations/); this module never runs DDL at startup.

import "server-only";
import crypto from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { sessionTimestamp, summarizeSessionPrompt } from "./bridge/session-metadata";
import { isValidWorkspaceId, type WorkspaceRow, type AgentSessionSummary } from "./workspace/types";
import type { ApiMessageArgs, ApiMessageKey } from "./i18n/api-messages";

export type NewWorkspace = {
  id?: string;
  name: string;
  rootPath: string;
  ownerId: string;
};

let prismaInstance: Promise<PrismaClient> | null = null;

export function getPrisma(): Promise<PrismaClient> {
  if (prismaInstance) return prismaInstance;
  // Reads DATABASE_URL via prisma/schema.prisma's datasource block.
  const prisma = new PrismaClient();
  const initializing = (async () => {
    await prisma.$connect();
    return prisma;
  })().catch(async (error: unknown) => {
    if (prismaInstance === initializing) prismaInstance = null;
    await prisma.$disconnect().catch(() => {});
    throw error;
  });
  prismaInstance = initializing;
  return initializing;
}

const workspaceFields = {
  id: true,
  name: true,
  rootPath: true,
  createdAt: true,
  updatedAt: true,
  revision: true,
  lastAgentAt: true,
} as const;

export async function listWorkspaces(ownerId: string): Promise<WorkspaceRow[]> {
  return (await getPrisma()).workspace.findMany({
    where: { ownerId }, select: workspaceFields, orderBy: { createdAt: "asc" },
  });
}

export async function countWorkspaces(ownerId: string): Promise<number> {
  return (await getPrisma()).workspace.count({ where: { ownerId } });
}

export async function getWorkspace(id: string): Promise<WorkspaceRow | null> {
  return (await getPrisma()).workspace.findUnique({ where: { id }, select: workspaceFields });
}

export async function getOwnedWorkspace(id: string, ownerId: string): Promise<WorkspaceRow | null> {
  return (await getPrisma()).workspace.findFirst({ where: { id, ownerId }, select: workspaceFields });
}

export async function getWorkspaceByRoot(rootPath: string): Promise<WorkspaceRow | null> {
  return (await getPrisma()).workspace.findUnique({ where: { rootPath }, select: workspaceFields });
}

// Never recycle a project identity: lingering agent sessions/CRs use this ID too.
export async function workspaceIdUsed(id: string): Promise<boolean> {
  return !!(await (await getPrisma()).workspaceId.findUnique({ where: { id }, select: { id: true } }));
}

export async function createWorkspace({ id, name, rootPath, ownerId }: NewWorkspace): Promise<WorkspaceRow> {
  const workspaceId = id ?? generateId(name);
  if (!isValidWorkspaceId(workspaceId)) {
    throw new WorkspaceError("INVALID_WORKSPACE_ID", "工作区 ID 只能包含小写字母、数字和连字符。", { messageKey: "workspace.invalidId" });
  }
  const db = await getPrisma();
  if (await workspaceIdUsed(workspaceId)) {
    throw new WorkspaceError("WORKSPACE_EXISTS", "该 ID 的工作区已存在。", { messageKey: "workspace.exists" });
  }
  if (await db.workspace.findUnique({ where: { rootPath }, select: { id: true } })) {
    throw new WorkspaceError("WORKSPACE_EXISTS", "该目录已被其他工作区使用。", { messageKey: "workspace.rootPathInUse" });
  }
  const now = new Date().toISOString();
  try {
    return await db.$transaction(async (tx) => {
      await tx.workspaceId.create({ data: { id: workspaceId } });
      return tx.workspace.create({
        data: { id: workspaceId, name, rootPath, createdAt: now, updatedAt: now, revision: null, ownerId },
        select: workspaceFields,
      });
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new WorkspaceError("WORKSPACE_EXISTS", "该 ID 或目录的工作区已存在。", { messageKey: "workspace.idOrRootPathInUse" });
    }
    throw error;
  }
}

export async function renameWorkspace(id: string, ownerId: string, name: string): Promise<boolean> {
  const result = await (await getPrisma()).workspace.updateMany({
    where: { id, ownerId }, data: { name, updatedAt: new Date().toISOString() },
  });
  return result.count === 1;
}

export async function updateWorkspaceRevision(id: string, revision: string, ownerId: string): Promise<void> {
  await (await getPrisma()).workspace.updateMany({
    where: { id, ownerId }, data: { revision, updatedAt: new Date().toISOString() },
  });
}

/** Stamp the last agent activity time (drives the auto-resume window). */
export async function touchWorkspaceAgentActivity(id: string): Promise<void> {
  await (await getPrisma()).workspace.updateMany({
    where: { id }, data: { lastAgentAt: new Date().toISOString() },
  });
}

export async function listAgentSessionSummaries(workspaceId: string): Promise<AgentSessionSummary[]> {
  return (await getPrisma()).agentSession.findMany({
    where: { workspaceId },
    select: { sessionId: true, summary: true, createdAt: true, lastActiveAt: true },
    orderBy: { lastActiveAt: "desc" },
  });
}

/** Existing summaries are preserved on resume. Backfilling from a transcript
 * must not count as new agent activity or reorder the session index. */
export async function recordAgentSessionPrompt(workspaceId: string, sessionId: string, prompt: string, { touchActivity = true, startedAt }: { touchActivity?: boolean; startedAt?: string } = {}): Promise<void> {
  const summary = summarizeSessionPrompt(prompt);
  if (!summary) return;
  const now = new Date().toISOString();
  const started = startedAt ? Date.parse(sessionTimestamp(startedAt)) : NaN;
  const createdAt = Number.isFinite(started) ? new Date(started).toISOString() : now;
  await (await getPrisma()).agentSession.upsert({
    where: { workspaceId_sessionId: { workspaceId, sessionId: sessionId.toLowerCase() } },
    create: { workspaceId, sessionId: sessionId.toLowerCase(), summary, createdAt, lastActiveAt: touchActivity ? now : createdAt },
    update: touchActivity ? { lastActiveAt: now } : {},
  });
}

export async function deleteWorkspace(id: string, ownerId: string): Promise<boolean> {
  const db = await getPrisma();
  const deleted = await db.$transaction(async (tx) => {
    const result = await tx.workspace.deleteMany({ where: { id, ownerId } });
    if (result.count === 0) return false;
    await tx.agentSession.deleteMany({ where: { workspaceId: id } });
    return true;
  });
  return deleted;
}

function generateId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = slug || "workspace";
  // Deterministic suffix (Math.random is fine here — this only runs on a
  // server request, not in a build/prerender).
  const suffix = crypto.randomBytes(3).toString("hex");
  return `${base}-${suffix}`;
}

export class WorkspaceError extends Error {
  code: string;
  messageKey?: ApiMessageKey;
  args?: ApiMessageArgs;
  constructor(code: string, message: string, localization?: { messageKey: ApiMessageKey; args?: ApiMessageArgs }) {
    super(message);
    this.code = code;
    this.name = "WorkspaceError";
    if (localization) {
      this.messageKey = localization.messageKey;
      this.args = localization.args;
    }
  }
}
