import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { PrismaClient } from "@prisma/client";
import { acceptHostEnrollment, getHostEnrollmentForScript, issueHostEnrollment, validHostFingerprints } from "../app/lib/deployment/host-enrollment";
import { createSetupToken } from "../app/lib/deployment/ssh-setup-token";
import { generateDeploymentSshKey } from "../app/lib/deployment/ssh-key";
import { confirmServerFingerprint, serverCheckSnapshot } from "../app/api/v1/deployment/servers/[serverId]/connection/state";

// A transaction-serialized in-memory Prisma stand-in exercises the state machine
// without requiring MySQL. Actual InnoDB lock behavior still needs integration testing.
function fixture() {
  const serverId = "12345678-1234-1234-1234-123456789abc";
  const ownerId = "owner-1";
  const keys = generateDeploymentSshKey();
  const server = { host: "example.com", port: 22, sshUser: "tester", publicKey: keys.publicKey, hostKey: null as string | null, hostKeyConfirmedAt: null as string | null };
  let secret: string | undefined;
  let queue = Promise.resolve();
  const tx = {
    async $queryRaw(parts: TemplateStringsArray, ...values: string[]) {
      if (values[0] !== serverId || values[1] !== ownerId) return [];
      return parts.join("?").includes("FROM servers") ? [{ publicKey: server.publicKey }] : [{ value: keys.privateKey }];
    },
    server: {
      async findFirst({ where }: { where: { id: string; ownerId: string } }) { return where.id === serverId && where.ownerId === ownerId ? { ...server } : null; },
      async update({ data }: { data: { hostKey: string; hostKeyConfirmedAt: string } }) { Object.assign(server, data); },
    },
    serverSecret: {
      async findUnique() { return secret === undefined ? null : { value: secret }; },
      async upsert(args: { create: { value: string }; update: { value: string } }) { secret = secret === undefined ? args.create.value : args.update.value; },
      async deleteMany() { secret = undefined; },
    },
  };
  const db = { $transaction<T>(fn: (value: typeof tx) => Promise<T>): Promise<T> {
    const result = queue.then(() => fn(tx));
    queue = result.then(() => {}, () => {});
    return result;
  } } as unknown as PrismaClient;
  const setup = () => createSetupToken(serverId, ownerId, server.sshUser, server.publicKey);
  return { db, server, serverId, ownerId, setup, secret: () => secret };
}
const fingerprint = (text: string) => `SHA256:${createHash("sha256").update(text).digest("base64").replace(/=+$/, "")}`;

process.env.AUTH_CLIENT_SECRET ||= "test-client-secret";
process.env.AUTH_SESSION_KEY ||= "a".repeat(64);

test("single-use callback, retriable script and negotiated-key promotion", async () => {
  const f = fixture();
  const setup = f.setup();
  const initial = await serverCheckSnapshot(f.db, f.serverId, f.ownerId);
  const id = await issueHostEnrollment(f.db, f.serverId, f.ownerId, initial, setup);
  assert.ok(id);
  assert.equal(await getHostEnrollmentForScript(f.db, setup, "A".repeat(22)), null);
  const a = await getHostEnrollmentForScript(f.db, setup, id);
  const b = await getHostEnrollmentForScript(f.db, setup, id);
  assert.ok(a && b);
  assert.deepEqual(a, b);
  assert.equal(await acceptHostEnrollment(f.db, a.token + "x", [fingerprint("one")]), false);
  const keys = [fingerprint("one"), fingerprint("two")];
  assert.deepEqual((await Promise.all([
    acceptHostEnrollment(f.db, a.token, keys), acceptHostEnrollment(f.db, a.token, keys),
  ])).sort(), [false, true]);
  assert.ok(!f.secret()?.includes(a.token));
  assert.equal(await getHostEnrollmentForScript(f.db, setup, id), null);
  const pending = await serverCheckSnapshot(f.db, f.serverId, f.ownerId);
  assert.deepEqual(pending.pending?.fingerprints, keys);
  assert.equal(await confirmServerFingerprint(f.db, f.serverId, f.ownerId, pending, fingerprint("other"), new AbortController().signal), false);
  assert.equal(await confirmServerFingerprint(f.db, f.serverId, f.ownerId, pending, keys[1], new AbortController().signal), true);
  assert.equal(f.server.hostKey, keys[1]);
  assert.ok(f.server.hostKeyConfirmedAt);
  assert.equal(f.secret(), undefined);
  assert.equal(await acceptHostEnrollment(f.db, a.token, keys), false);
  const trusted = await serverCheckSnapshot(f.db, f.serverId, f.ownerId);
  assert.equal(await issueHostEnrollment(f.db, f.serverId, f.ownerId, trusted, setup), null);
});

test("new setup, changed config and expiry invalidate old capabilities", async () => {
  const f = fixture();
  let initial = await serverCheckSnapshot(f.db, f.serverId, f.ownerId);
  const setup = f.setup();
  const first = await issueHostEnrollment(f.db, f.serverId, f.ownerId, initial, setup);
  assert.ok(first);
  const token = (await getHostEnrollmentForScript(f.db, setup, first))!.token;
  const second = await issueHostEnrollment(f.db, f.serverId, f.ownerId, initial, setup);
  assert.ok(second && second !== first);
  assert.equal(await getHostEnrollmentForScript(f.db, setup, first), null);
  assert.equal(await acceptHostEnrollment(f.db, token, [fingerprint("one")]), false);
  const secondToken = (await getHostEnrollmentForScript(f.db, setup, second))!.token;
  f.server.port = 2222;
  assert.equal(await acceptHostEnrollment(f.db, secondToken, [fingerprint("one")]), false);
  assert.equal(await getHostEnrollmentForScript(f.db, setup, second), null);
  f.server.port = 22;
  assert.equal(await acceptHostEnrollment(f.db, secondToken, [fingerprint("one")]), true);
  initial = await serverCheckSnapshot(f.db, f.serverId, f.ownerId);
  const third = await issueHostEnrollment(f.db, f.serverId, f.ownerId, initial, setup);
  assert.ok(third);
  assert.equal(await confirmServerFingerprint(f.db, f.serverId, f.ownerId, initial, fingerprint("one"), new AbortController().signal), false);
  const thirdToken = (await getHostEnrollmentForScript(f.db, setup, third))!.token;
  const originalNow = Date.now;
  try {
    Date.now = () => originalNow() + 16 * 60_000;
    assert.equal(await acceptHostEnrollment(f.db, thirdToken, [fingerprint("one")]), false);
    assert.equal(await getHostEnrollmentForScript(f.db, setup, third), null);
  } finally { Date.now = originalNow; }
});

test("enrolled host keys remain available after the setup link expires", async () => {
  const f = fixture();
  const setup = f.setup();
  const initial = await serverCheckSnapshot(f.db, f.serverId, f.ownerId);
  const id = await issueHostEnrollment(f.db, f.serverId, f.ownerId, initial, setup);
  assert.ok(id);
  const enrollment = await getHostEnrollmentForScript(f.db, setup, id);
  assert.ok(enrollment);
  assert.equal(await acceptHostEnrollment(f.db, enrollment.token, [fingerprint("host")]), true);
  const originalNow = Date.now;
  try {
    Date.now = () => originalNow() + 16 * 60_000;
    assert.equal(await getHostEnrollmentForScript(f.db, setup, id), null);
    const pending = await serverCheckSnapshot(f.db, f.serverId, f.ownerId);
    assert.deepEqual(pending.pending?.fingerprints, [fingerprint("host")]);
    assert.equal(await confirmServerFingerprint(f.db, f.serverId, f.ownerId, pending, fingerprint("host"), new AbortController().signal), true);
  } finally { Date.now = originalNow; }
});

test("fingerprints are canonical, bounded and unique", () => {
  const f = fingerprint("one");
  assert.ok(validHostFingerprints([f]));
  assert.equal(validHostFingerprints([]), false);
  assert.equal(validHostFingerprints([f, f]), false);
  assert.equal(validHostFingerprints(Array.from({ length: 9 }, (_, i) => fingerprint(String(i)))), false);
  assert.equal(validHostFingerprints(["SHA256:" + "A".repeat(42) + "B"]), false);
  assert.equal(validHostFingerprints(["MD5:" + "A".repeat(43)]), false);
});
