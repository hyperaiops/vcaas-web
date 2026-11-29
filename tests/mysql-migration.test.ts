import assert from "node:assert/strict";
import { createCipheriv, createHash } from "node:crypto";
import { test } from "node:test";
import * as db from "../app/lib/db";
import * as auth from "../app/lib/auth/store";

// Verifies the Prisma-managed MySQL schema (prisma/migrations/) against a real
// MySQL 8.0 database: expected tables/columns exist, rows are readable, and the
// workspace + auth data-layer functions behave correctly.
//
// Requires DATABASE_URL pointing at a dedicated test database with the
// migrations applied, e.g.:
//   docker compose -f deploy/local/compose.envoy.yaml up -d mysql
//   DATABASE_URL=mysql://webcontainer:webcontainer@127.0.0.1:3306/webcontainer_test \
//     npx prisma migrate deploy
//   DATABASE_URL=... pnpm test
//
// The suite uses only unique keys and cleans up its own rows, so it runs safely
// in parallel with the other DB-backed suites sharing the same database.
const databaseUrl = (process.env.DATABASE_URL ?? "").replace(/\/+$/, "");
const skip = !databaseUrl.startsWith("mysql://")
  ? "DATABASE_URL must point at a MySQL test database (mysql://...) to run schema tests"
  : false;

process.env.AUTH_ORIGIN ??= "https://app.example.test";
process.env.AUTH_ISSUER ??= "https://issuer.example.test/oidc";
process.env.AUTH_CLIENT_SECRET ??= "test-client-secret";
process.env.AUTH_SESSION_KEY ??= "42".repeat(32);

// Rows are stored under authConfig().issuer (openid-client normalizes the raw
// env value, e.g. appends a trailing slash).
import { authConfig } from "../app/lib/auth/config";
const issuer = authConfig().issuer;
const sessionKey = process.env.AUTH_SESSION_KEY;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const encrypt = (value: string): string => {
  const iv = Buffer.alloc(12, 7);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(sessionKey, "hex"), iv);
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
};

test("MySQL schema matches Prisma migrations and serves workspaces and auth", { skip }, async (t) => {
  const prisma = await db.getPrisma();
  const run = `${process.pid}-${Date.now().toString(36)}`;
  const key = (name: string) => `${name}-${run}`;
  const seeded = { workspaces: [] as string[], workspaceIds: [] as string[], users: [] as string[] };
  t.after(async () => {
    await prisma.authSession.deleteMany({ where: { userId: { in: seeded.users } } });
    await prisma.authUser.deleteMany({ where: { id: { in: seeded.users } } });
    await prisma.workspace.deleteMany({ where: { id: { in: seeded.workspaces } } });
    await prisma.workspaceId.deleteMany({ where: { id: { in: seeded.workspaceIds } } });
    await prisma.$disconnect();
  });

  // Schema: every table and the owner_id column must exist.
  // information_schema stores identifiers in upper case on MySQL.
  const tables = await prisma.$queryRaw<{ TABLE_NAME: string }[]>`
    SELECT TABLE_NAME FROM information_schema.tables
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'
  `;
  for (const name of ["workspaces", "workspace_ids", "auth_users", "auth_sessions", "auth_transactions"]) {
    assert.ok(tables.some((table) => table.TABLE_NAME.toLowerCase() === name), `missing ${name}`);
  }
  const columns = await prisma.$queryRaw<{ COLUMN_NAME: string; DATA_TYPE: string }[]>`
    SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.columns
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'workspaces'
  `;
  assert.ok(columns.some((column) => column.COLUMN_NAME.toLowerCase() === "owner_id"));
  const expiryColumn = await prisma.$queryRaw<{ DATA_TYPE: string }[]>`
    SELECT DATA_TYPE FROM information_schema.columns
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auth_sessions' AND COLUMN_NAME = 'expires_at'
  `;
  assert.equal(expiryColumn[0]?.DATA_TYPE.toLowerCase(), "bigint");

  // Seed rows through Prisma (what the app writes), all under unique keys.
  const created = "2022-02-03T04:05:06.007Z";
  const updated = "2023-03-04T05:06:07.008Z";
  const oldId = key("old-workspace");
  const oldRoot = `/old/root/${run}`;
  const owner = key("owner");
  await prisma.workspace.create({
    data: { id: oldId, name: "Old", rootPath: oldRoot, createdAt: created, updatedAt: updated, revision: "old-revision", ownerId: owner },
  });
  seeded.workspaces.push(oldId);
  const deletedId = key("deleted-workspace");
  await prisma.workspaceId.createMany({ data: [{ id: oldId }, { id: deletedId }] });
  seeded.workspaceIds.push(oldId, deletedId);
  const userId = key("user");
  const subject = key("subject");
  await prisma.authUser.create({ data: { id: userId, issuer, subject, name: "Existing User" } });
  seeded.users.push(userId);
  const activeToken = key("active-token");
  const expiredToken = key("expired-token");
  const activeIdToken = key("active-id-token");
  await prisma.authSession.createMany({
    data: [
      { tokenHash: digest(activeToken), userId, expiresAt: BigInt(Date.now() + 3_600_000), idToken: encrypt(activeIdToken) },
      { tokenHash: digest(expiredToken), userId, expiresAt: BigInt(Date.now() - 10_000), idToken: encrypt("expired-id-token") },
    ],
  });
  const activeLogin = key("active-login");
  const expiredLogin = key("expired-login");
  await prisma.authTransaction.createMany({
    data: [
      { tokenHash: digest(activeLogin), state: "old-state", nonce: "old-nonce", verifier: "old-verifier", returnTo: "/old", expiresAt: BigInt(Date.now() + 600_000) },
      { tokenHash: digest(expiredLogin), state: "expired", nonce: "expired", verifier: "expired", returnTo: "/", expiresAt: BigInt(Date.now() - 10_000) },
    ],
  });

  const old = { id: oldId, name: "Old", rootPath: oldRoot, createdAt: created, updatedAt: updated, revision: "old-revision" };
  assert.deepEqual(await db.getWorkspace(oldId), old);
  assert.deepEqual(await db.getWorkspaceByRoot(oldRoot), old);
  assert.equal(await db.workspaceIdUsed(oldId), true);
  assert.equal(await db.workspaceIdUsed(deletedId), true);
  assert.deepEqual(await db.getOwnedWorkspace(oldId, owner), old);
  assert.deepEqual(await db.listWorkspaces(owner), [old]);
  assert.equal(await db.countWorkspaces(owner), 1);

  assert.deepEqual(await auth.sessionUser(activeToken), { id: userId, name: "Existing User" });
  assert.equal(await auth.sessionUser(expiredToken), null);
  assert.deepEqual(await auth.consumeLogin(activeLogin), {
    state: "old-state", nonce: "old-nonce", verifier: "old-verifier", returnTo: "/old",
  });
  assert.equal(await auth.consumeLogin(activeLogin), null);
  assert.equal(await auth.consumeLogin(expiredLogin), null);
  assert.equal(await auth.revokeSession(activeToken), activeIdToken);
  assert.equal(await auth.sessionUser(activeToken), null);

  // Workspace lifecycle: create / revision / uniqueness / delete / id retention.
  const newId = key("new-workspace");
  const newRoot = `/new/root/${run}`;
  const workspace = await db.createWorkspace({ id: newId, name: "New", rootPath: newRoot, ownerId: owner });
  seeded.workspaces.push(newId);
  seeded.workspaceIds.push(newId);
  assert.equal(workspace.id, newId);
  assert.equal(workspace.revision, null);
  assert.ok(Number.isFinite(Date.parse(workspace.createdAt)));
  assert.equal(workspace.updatedAt, workspace.createdAt);
  assert.deepEqual(await db.getOwnedWorkspace(newId, owner), workspace);
  assert.equal(await db.getOwnedWorkspace(newId, key("other-owner")), null);

  await db.updateWorkspaceRevision(newId, "unauthorized", key("other-owner"));
  assert.equal((await db.getWorkspace(newId))?.revision, null);
  await db.updateWorkspaceRevision(newId, "new-revision", owner);
  assert.equal((await db.getWorkspace(newId))?.revision, "new-revision");

  const existsError = (error: unknown) => error instanceof db.WorkspaceError && error.code === "WORKSPACE_EXISTS";
  await assert.rejects(db.createWorkspace({ id: newId, name: "Duplicate", rootPath: `/other/root/${run}`, ownerId: owner }), existsError);
  const unusedId = key("unused-id");
  await assert.rejects(db.createWorkspace({ id: unusedId, name: "Duplicate", rootPath: newRoot, ownerId: owner }), existsError);
  assert.equal(await db.workspaceIdUsed(unusedId), false, "failed creation must roll back its ID reservation");
  assert.equal(await db.deleteWorkspace(newId, key("other-owner")), false);
  assert.equal(await db.deleteWorkspace(newId, owner), true);
  assert.equal(await db.getWorkspace(newId), null);
  assert.equal(await db.workspaceIdUsed(newId), true);
  await assert.rejects(db.createWorkspace({ id: newId, name: "Reused", rootPath: newRoot, ownerId: owner }), existsError);
  await assert.rejects(db.createWorkspace({ id: deletedId, name: "Reused", rootPath: `/deleted/root/${run}`, ownerId: owner }), existsError);

  const raceId = key("race-id");
  seeded.workspaceIds.push(raceId);
  const races = await Promise.allSettled([
    db.createWorkspace({ id: raceId, name: "One", rootPath: `/race/one/${run}`, ownerId: owner }),
    db.createWorkspace({ id: raceId, name: "Two", rootPath: `/race/two/${run}`, ownerId: owner }),
  ]);
  assert.equal(races.filter((result) => result.status === "fulfilled").length, 1);
  const rejected = races.find((result) => result.status === "rejected");
  assert.ok(rejected && rejected.status === "rejected" && existsError(rejected.reason));
  // Clean up the race winner's workspace row (its id stays reserved).
  await prisma.workspace.deleteMany({ where: { id: raceId } });
});
