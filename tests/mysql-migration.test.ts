import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import * as db from "../app/lib/db";
import { acceptHostEnrollment, getHostEnrollmentForScript, issueHostEnrollment } from "../app/lib/deployment/host-enrollment";
import { generateDeploymentSshKey } from "../app/lib/deployment/ssh-key";
import { createSetupToken } from "../app/lib/deployment/ssh-setup-token";
import { confirmServerFingerprint, serverCheckSnapshot } from "../app/api/v1/deployment/servers/[serverId]/connection/state";
import { useTestDatabase } from "./support/environment";

test("MySQL migrations support workspace, session-summary and deployment-secret persistence", async (t) => {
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
      await prisma.server.deleteMany({ where: { ownerId } });
      await prisma.authUser.deleteMany({ where: { id: ownerId } });
    } finally {
      await prisma.$disconnect();
    }
  });

  const tables = await prisma.$queryRaw<{ TABLE_NAME: string }[]>`
    SELECT TABLE_NAME FROM information_schema.tables
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'
  `;
  for (const name of ["workspaces", "workspace_ids", "auth_users", "auth_sessions", "auth_transactions", "agent_sessions", "servers", "workspace_deployments", "deployment_jobs", "deployment_leases", "deployment_artifacts", "server_secrets", "deployment_secrets"]) {
    assert.ok(tables.some((table) => table.TABLE_NAME.toLowerCase() === name), `Missing migrated table: ${name}`);
  }

  await prisma.authUser.create({ data: { id: ownerId, issuer: `https://test.invalid/${ownerId}`, subject: ownerId, name: "Database smoke owner" } });
  const workspace = await db.createWorkspace({ id, name: "Database smoke test", rootPath: `piworker://${id}`, ownerId });
  created = true;
  assert.deepEqual(await db.getOwnedWorkspace(id, ownerId), workspace);
  assert.equal(await db.getOwnedWorkspace(id, randomUUID()), null);

  const now = new Date().toISOString();
  const serverId = randomUUID();
  const deploymentId = randomUUID();
  const jobId = randomUUID();
  const keypair = generateDeploymentSshKey();
  await prisma.server.create({ data: { id: serverId, ownerId, name: "Test server", host: "server.example.com", sshUser: "deploy", publicKey: keypair.publicKey, createdAt: now, updatedAt: now } });
  await prisma.serverSecret.create({ data: { ownerId, serverId, purpose: "ssh-private-key", value: keypair.privateKey, createdAt: now, updatedAt: now } });

  // Only an enrolled host key can be promoted, and stale snapshots cannot change it.
  const fingerprint = `SHA256:${createHash("sha256").update("host-one").digest("base64").replace(/=+$/, "")}`;
  const replacementFingerprint = `SHA256:${createHash("sha256").update("host-two").digest("base64").replace(/=+$/, "")}`;
  const signal = () => new AbortController().signal;
  const snapshot = await serverCheckSnapshot(prisma, serverId, ownerId);
  await assert.rejects(serverCheckSnapshot(prisma, serverId, randomUUID()), /未找到服务器/);
  assert.equal(await confirmServerFingerprint(prisma, serverId, ownerId, snapshot, fingerprint, signal()), false);
  const setupToken = createSetupToken(serverId, ownerId, "deploy", keypair.publicKey);
  const enrollmentId = await issueHostEnrollment(prisma, serverId, ownerId, snapshot, setupToken);
  assert.ok(enrollmentId);
  const enrollment = await getHostEnrollmentForScript(prisma, setupToken, enrollmentId);
  assert.ok(enrollment);
  assert.equal(await acceptHostEnrollment(prisma, enrollment.token, [fingerprint]), true);
  const pending = await serverCheckSnapshot(prisma, serverId, ownerId);
  assert.equal(await confirmServerFingerprint(prisma, serverId, ownerId, snapshot, fingerprint, signal()), false);
  assert.equal(await confirmServerFingerprint(prisma, serverId, ownerId, pending, replacementFingerprint, signal()), false);
  assert.equal(await confirmServerFingerprint(prisma, serverId, ownerId, pending, fingerprint, signal()), true);
  assert.equal((await prisma.server.findUniqueOrThrow({ where: { id: serverId } })).hostKey, fingerprint);
  const trusted = await serverCheckSnapshot(prisma, serverId, ownerId);
  assert.equal(await confirmServerFingerprint(prisma, serverId, ownerId, trusted, replacementFingerprint, signal()), false);
  await prisma.server.update({ where: { id: serverId }, data: { sshUser: "changed" } });
  assert.equal(await confirmServerFingerprint(prisma, serverId, ownerId, trusted, fingerprint, signal()), false);
  await prisma.server.update({ where: { id: serverId }, data: { sshUser: "deploy" } });

  await prisma.workspaceDeployment.create({ data: { id: deploymentId, ownerId, workspaceId: id, serverId, appName: "test-app", domain: "test-app.example.com", mode: "STATIC", acmeEmail: "admin@example.com", createdAt: now, updatedAt: now } });
  await prisma.deploymentSecret.create({ data: { ownerId, deploymentId, purpose: "env:runtime:TEST", value: "test-environment-value", createdAt: now, updatedAt: now } });
  assert.match(keypair.privateKey, /^-----BEGIN PRIVATE KEY-----/);
  assert.equal((await prisma.serverSecret.findFirst({ where: { ownerId, serverId, purpose: "ssh-private-key" } }))?.value, keypair.privateKey);
  assert.equal((await prisma.deploymentSecret.findFirst({ where: { ownerId, deploymentId, purpose: "env:runtime:TEST" } }))?.value, "test-environment-value");
  await prisma.deploymentJob.create({ data: { id: jobId, ownerId, deploymentId, serverId, appName: "test-app", domain: "test-app.example.com", mode: "STATIC", acmeEmail: "admin@example.com", status: "queued", createdAt: now, updatedAt: now } });
  await prisma.deploymentLease.create({ data: { ownerId, deploymentId, updatedAt: now } });
  await prisma.deploymentArtifact.create({ data: { id: randomUUID(), ownerId, deploymentId, jobId, storageKey: "test-object", sha256: "0".repeat(64), sizeBytes: BigInt(1), createdAt: now } });
  assert.equal(await prisma.workspaceDeployment.findFirst({ where: { workspaceId: id, ownerId: randomUUID() } }), null);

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
  assert.equal(await prisma.workspaceDeployment.count({ where: { id: deploymentId } }), 0);
  assert.equal(await prisma.deploymentJob.count({ where: { id: jobId } }), 0);
  assert.equal(await prisma.deploymentLease.count({ where: { deploymentId } }), 0);
  assert.equal(await prisma.deploymentArtifact.count({ where: { jobId } }), 0);
  assert.equal(await prisma.deploymentSecret.count({ where: { deploymentId } }), 0);
  assert.equal(await prisma.server.count({ where: { id: serverId } }), 1, "Deleting a workspace must not delete its server");
  assert.equal(await prisma.serverSecret.count({ where: { serverId, ownerId } }), 1, "The server key must survive workspace deletion");
  await prisma.server.delete({ where: { id: serverId } });
  assert.equal(await prisma.serverSecret.count({ where: { serverId, ownerId } }), 0, "Deleting the server must cascade to its secrets");
  assert.equal(await db.workspaceIdUsed(id), true, "Deleted workspace identities remain reserved");
});
