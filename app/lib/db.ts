// Server-only SQLite layer for workspace metadata.
//
// SQLite is the index: it stores workspace rows (id, name, root path,
// timestamps, last computed revision). The actual files for each workspace
// live on disk under {WORKSPACE_FILES_ROOT}/{id}/ and are walked at request
// time by the tree builder — same model as the Go API, generalised to many
// workspaces.
//
// This server-only module initializes the existing SQLite schema and uses
// Prisma for application queries. Workspace files remain on disk.

import "server-only";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { Prisma, PrismaClient } from "@prisma/client";
import { isValidWorkspaceId, type WorkspaceRow } from "./workspace/types";
import type { ApiMessageArgs, ApiMessageKey } from "./i18n/api-messages";

export type NewWorkspace = {
  id?: string;
  name: string;
  rootPath: string;
  ownerId: string;
  // Logto organization the workspace belongs to; null = the owner's personal space.
  orgId?: string | null;
};

// Organization roles (Logto role names) allowed to delete any team workspace.
// Other members may only delete workspaces they created.
export const ORG_ADMIN_ROLES = ["owner", "admin"];

let prismaInstance: Promise<PrismaClient> | null = null;

function dbPath(): string {
  return path.resolve(/* turbopackIgnore: true */ process.env.WORKSPACE_DB_PATH ?? path.join(process.cwd(), ".data", "workspaces.db"));
}

export function getPrisma(): Promise<PrismaClient> {
  if (prismaInstance) return prismaInstance;
  const file = dbPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });

  // Prisma's SQLite connector expects an existing file. Opening in append mode
  // creates a new empty database without truncating an existing one.
  fs.closeSync(fs.openSync(/* turbopackIgnore: true */ file, "a"));
  const prisma = new PrismaClient({ datasources: { db: { url: pathToFileURL(file).href } } });
  const initializing = (async () => {
    await prisma.$connect();
    await prisma.$queryRaw`PRAGMA journal_mode = WAL`;
    await prisma.$executeRaw`PRAGMA foreign_keys = ON`;
    await prisma.$queryRaw`PRAGMA busy_timeout = 5000`;
    await migrate(prisma);
    return prisma;
  })().catch(async (error: unknown) => {
    if (prismaInstance === initializing) prismaInstance = null;
    await prisma.$disconnect().catch(() => {});
    throw error;
  });
  prismaInstance = initializing;
  return initializing;
}

async function migrate(db: PrismaClient): Promise<void> {
  // Retain the previous idempotent bootstrap for both new and legacy databases.
  // Prisma raw queries execute one SQL statement at a time.
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, root_path TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, revision TEXT
    )`;
    const columns = await tx.$queryRaw<{ name: string }[]>`PRAGMA table_info(workspaces)`;
    if (!columns.some((column) => column.name === "owner_id")) {
      await tx.$executeRaw`ALTER TABLE workspaces ADD COLUMN owner_id TEXT`;
    }
    if (!columns.some((column) => column.name === "org_id")) {
      await tx.$executeRaw`ALTER TABLE workspaces ADD COLUMN org_id TEXT`;
    }
    await tx.$executeRaw`CREATE INDEX IF NOT EXISTS workspaces_owner ON workspaces(owner_id)`;
    await tx.$executeRaw`CREATE INDEX IF NOT EXISTS workspaces_org ON workspaces(org_id)`;
    await tx.$executeRaw`CREATE TABLE IF NOT EXISTS workspace_ids (id TEXT PRIMARY KEY)`;
    await tx.$executeRaw`INSERT OR IGNORE INTO workspace_ids SELECT id FROM workspaces`;
    await tx.$executeRaw`CREATE TABLE IF NOT EXISTS auth_users (
      id TEXT PRIMARY KEY, issuer TEXT NOT NULL, subject TEXT NOT NULL,
      name TEXT NOT NULL, UNIQUE(issuer, subject)
    )`;
    await tx.$executeRaw`CREATE TABLE IF NOT EXISTS auth_sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES auth_users(id),
      expires_at INTEGER NOT NULL, id_token TEXT NOT NULL
    )`;
    await tx.$executeRaw`CREATE TABLE IF NOT EXISTS auth_transactions (
      token_hash TEXT PRIMARY KEY, state TEXT NOT NULL, nonce TEXT NOT NULL,
      verifier TEXT NOT NULL, return_to TEXT NOT NULL, expires_at INTEGER NOT NULL
    )`;
    const sessionColumns = await tx.$queryRaw<{ name: string }[]>`PRAGMA table_info(auth_sessions)`;
    if (!sessionColumns.some((column) => column.name === "active_org_id")) {
      await tx.$executeRaw`ALTER TABLE auth_sessions ADD COLUMN active_org_id TEXT`;
    }
    await tx.$executeRaw`CREATE TABLE IF NOT EXISTS auth_memberships (
      user_id TEXT NOT NULL REFERENCES auth_users(id), org_id TEXT NOT NULL,
      org_name TEXT NOT NULL, roles TEXT NOT NULL, PRIMARY KEY (user_id, org_id)
    )`;
  });
}

const workspaceFields = {
  id: true,
  name: true,
  rootPath: true,
  createdAt: true,
  updatedAt: true,
  revision: true,
  ownerId: true,
  orgId: true,
} as const;

type Membership = { orgId: string; roles: string[] };

async function memberships(db: PrismaClient, userId: string): Promise<Membership[]> {
  const rows = await db.authMembership.findMany({ where: { userId }, select: { orgId: true, roles: true } });
  return rows.map((row) => {
    let roles: unknown;
    try { roles = JSON.parse(row.roles); } catch { roles = []; }
    return { orgId: row.orgId, roles: Array.isArray(roles) ? roles.filter((r): r is string => typeof r === "string") : [] };
  });
}

// A user can reach a workspace when it is in their personal space, or when it
// belongs to an organization they are currently a member of.
function accessibleWhere(userId: string, orgIds: string[]): Prisma.WorkspaceWhereInput {
  return { OR: [{ orgId: null, ownerId: userId }, { orgId: { in: orgIds } }] };
}

// Personal workspaces: the owner. Team workspaces: the creator while still a
// member, or any member holding an organization admin role.
function canManage(row: Pick<WorkspaceRow, "ownerId" | "orgId">, userId: string, member: Membership[]): boolean {
  if (row.orgId === null) return row.ownerId === userId;
  const membership = member.find((m) => m.orgId === row.orgId);
  if (!membership) return false;
  return row.ownerId === userId || membership.roles.some((role) => ORG_ADMIN_ROLES.includes(role));
}

// orgId null lists the user's personal space; otherwise the team's workspaces,
// and only while the user is a member of that team.
export async function listWorkspaces(userId: string, orgId: string | null = null): Promise<(WorkspaceRow & { canDelete: boolean })[]> {
  const db = await getPrisma();
  const member = await memberships(db, userId);
  if (orgId !== null && !member.some((m) => m.orgId === orgId)) return [];
  const rows = await db.workspace.findMany({
    where: orgId === null ? { orgId: null, ownerId: userId } : { orgId },
    select: workspaceFields, orderBy: { createdAt: "asc" },
  });
  return rows.map((row) => ({ ...row, canDelete: canManage(row, userId, member) }));
}

export async function countWorkspaces(ownerId: string): Promise<number> {
  return (await getPrisma()).workspace.count({ where: { ownerId } });
}

export async function getWorkspace(id: string): Promise<WorkspaceRow | null> {
  return (await getPrisma()).workspace.findUnique({ where: { id }, select: workspaceFields });
}

export async function getAccessibleWorkspace(id: string, userId: string): Promise<WorkspaceRow | null> {
  const db = await getPrisma();
  const orgIds = (await memberships(db, userId)).map((m) => m.orgId);
  return db.workspace.findFirst({ where: { id, ...accessibleWhere(userId, orgIds) }, select: workspaceFields });
}

export async function canManageWorkspace(id: string, userId: string): Promise<boolean> {
  const db = await getPrisma();
  const row = await db.workspace.findUnique({ where: { id }, select: { ownerId: true, orgId: true } });
  return !!row && canManage(row, userId, await memberships(db, userId));
}

export async function getWorkspaceByRoot(rootPath: string): Promise<WorkspaceRow | null> {
  return (await getPrisma()).workspace.findUnique({ where: { rootPath }, select: workspaceFields });
}

// Never recycle a project identity: lingering agent sessions/CRs use this ID too.
export async function workspaceIdUsed(id: string): Promise<boolean> {
  return !!(await (await getPrisma()).workspaceId.findUnique({ where: { id }, select: { id: true } }));
}

export async function createWorkspace({ id, name, rootPath, ownerId, orgId = null }: NewWorkspace): Promise<WorkspaceRow> {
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
        data: { id: workspaceId, name, rootPath, createdAt: now, updatedAt: now, revision: null, ownerId, orgId },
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

export async function updateWorkspaceRevision(id: string, revision: string, userId: string): Promise<void> {
  const db = await getPrisma();
  const orgIds = (await memberships(db, userId)).map((m) => m.orgId);
  await db.workspace.updateMany({
    where: { id, ...accessibleWhere(userId, orgIds) }, data: { revision, updatedAt: new Date().toISOString() },
  });
}

// Deletes only when the user may manage the workspace (see canManage).
export async function deleteWorkspace(id: string, userId: string): Promise<boolean> {
  if (!(await canManageWorkspace(id, userId))) return false;
  const result = await (await getPrisma()).workspace.deleteMany({ where: { id } });
  return result.count > 0;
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
