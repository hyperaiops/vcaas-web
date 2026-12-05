import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import * as db from "../app/lib/db";
import { useTestDatabase } from "./support/environment";

test("MySQL migrations support workspace and session-summary persistence", async (t) => {
  useTestDatabase();
  const prisma = await db.getPrisma();
  const id = `db-test-${randomUUID()}`;
  const ownerId = randomUUID();
  const sessionId = randomUUID();
  let created = false;
  t.after(async () => {
    try {
      if (created) {
        await prisma.agentSession.deleteMany({ where: { workspaceId: id } });
        await prisma.workspace.deleteMany({ where: { id, ownerId } });
        await prisma.workspaceId.deleteMany({ where: { id } });
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  const tables = await prisma.$queryRaw<{ TABLE_NAME: string }[]>`
    SELECT TABLE_NAME FROM information_schema.tables
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'
  `;
  for (const name of ["workspaces", "workspace_ids", "auth_users", "auth_sessions", "auth_transactions", "agent_sessions"]) {
    assert.ok(tables.some((table) => table.TABLE_NAME.toLowerCase() === name), `Missing migrated table: ${name}`);
  }

  const workspace = await db.createWorkspace({ id, name: "Database smoke test", rootPath: `piworker://${id}`, ownerId });
  created = true;
  assert.deepEqual(await db.getOwnedWorkspace(id, ownerId), workspace);
  assert.equal(await db.getOwnedWorkspace(id, randomUUID()), null);

  await db.recordAgentSessionPrompt(id, sessionId, "Build a landing page");
  await db.recordAgentSessionPrompt(id, sessionId, "Continue the same conversation");
  const summaries = await db.listAgentSessionSummaries(id);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].summary, "Build a landing page");
  await db.recordAgentSessionPrompt(id, sessionId, "History replay", { touchActivity: false });
  assert.deepEqual(await db.listAgentSessionSummaries(id), summaries, "Reading history must not rename or reorder a session");

  assert.equal(await db.deleteWorkspace(id, randomUUID()), false);
  assert.equal((await db.listAgentSessionSummaries(id)).length, 1);
  assert.equal(await db.deleteWorkspace(id, ownerId), true);
  assert.equal(await db.getWorkspace(id), null);
  assert.deepEqual(await db.listAgentSessionSummaries(id), []);
  assert.equal(await db.workspaceIdUsed(id), true, "Deleted workspace identities remain reserved");
});
