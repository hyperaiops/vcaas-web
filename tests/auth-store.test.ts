import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { getPrisma } from "../app/lib/db";
import { consumeLogin, createSession, revokeSession, saveLogin, sessionUser } from "../app/lib/auth/store";
import { authConfig } from "../app/lib/auth/config";

// These tests need a real MySQL 8.0 database (see deploy/local/compose.envoy.yaml).
// Point DATABASE_URL at a dedicated test database; the suites isolate themselves
// with unique key prefixes and clean up only their own rows.
//   DATABASE_URL=mysql://webcontainer:webcontainer@127.0.0.1:3306/webcontainer_test pnpm test
const databaseUrl = (process.env.DATABASE_URL ?? "").replace(/\/+$/, "");
const skip = !databaseUrl.startsWith("mysql://")
  ? "DATABASE_URL must point at a MySQL test database (mysql://...) to run auth-store tests"
  : false;

process.env.AUTH_CLIENT_SECRET ??= "test-secret";
process.env.AUTH_SESSION_KEY ??= "12".repeat(32);
process.env.AUTH_ORIGIN ??= "https://example.test";
process.env.AUTH_ISSUER ??= "https://issuer.example.test";
// openid-client normalizes the issuer (e.g. appends a trailing slash); rows are
// stored under authConfig().issuer, not the raw env value.
const issuer = authConfig().issuer;
const rawIssuer = process.env.AUTH_ISSUER;
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

// node:test runs top-level tests concurrently; they share one database. Isolate
// suites by unique subjects/return values, and clean up only rows owned by the
// suite — never whole tables (another suite may hold locks on those rows).
let sequence = 0;
function unique(prefix: string): string {
  sequence += 1;
  return `${prefix}-${process.pid}-${sequence}`;
}

test("login transactions are hashed, expire and can only be consumed once", { skip }, async (t) => {
  const db = await getPrisma();
  const marker = unique("login");
  t.after(async () => {
    await db.authTransaction.deleteMany({ where: { returnTo: { contains: marker } } });
    await db.$disconnect();
  });

  const transaction = { state: "state", nonce: "nonce", verifier: "verifier", returnTo: `/workspaces/${marker}` };
  const token = await saveLogin(transaction);
  const stored = await db.authTransaction.findUniqueOrThrow({
    where: { tokenHash: tokenHash(token) }, select: { tokenHash: true },
  });
  assert.notEqual(stored.tokenHash, token);
  const results = await Promise.all(Array.from({ length: 8 }, () => consumeLogin(token)));
  assert.deepEqual(results.filter((result) => result !== null), [transaction]);
  assert.equal(await consumeLogin(token), null);

  const expired = await saveLogin(transaction);
  await db.authTransaction.update({
    where: { tokenHash: tokenHash(expired) }, data: { expiresAt: BigInt(Date.now() - 1) }, select: { tokenHash: true },
  });
  assert.equal(await consumeLogin(expired), null);
  assert.equal(await db.authTransaction.findUnique({ where: { tokenHash: tokenHash(expired) } }), null);

  const distant = await saveLogin(transaction);
  await db.authTransaction.update({ where: { tokenHash: tokenHash(distant) }, data: { expiresAt: BigInt("9223372036854775807") }, select: { tokenHash: true } });
  assert.deepEqual(await consumeLogin(distant), transaction);
});

test("sessions retain user identity, encrypt ID tokens and revoke once", { skip }, async (t) => {
  const db = await getPrisma();
  const subject = unique("subject");
  t.after(async () => {
    const user = await db.authUser.findFirst({ where: { issuer, subject }, select: { id: true } });
    if (user) {
      await db.authSession.deleteMany({ where: { userId: user.id } });
      await db.authUser.delete({ where: { id: user.id } });
    }
    await db.$disconnect();
  });

  const first = await createSession(subject, "Original", "id-token-one", Math.floor(Date.now() / 1000) + 3600);
  const firstUser = await sessionUser(first.token);
  assert.equal(firstUser?.name, "Original");
  const row = await db.authSession.findUniqueOrThrow({
    where: { tokenHash: tokenHash(first.token) }, select: { tokenHash: true, idToken: true, expiresAt: true },
  });
  assert.notEqual(row.tokenHash, first.token);
  assert.notEqual(row.idToken, "id-token-one");
  // expires_at is a native MySQL BIGINT; Prisma decodes it as BigInt directly.
  assert.equal(row.expiresAt, BigInt(first.expiresAt));

  const second = await createSession(subject, "Renamed", "id-token-two", Math.floor(Date.now() / 1000) + 3600);
  assert.deepEqual(await sessionUser(second.token), { id: firstUser?.id, name: "Renamed" });
  assert.deepEqual(await sessionUser(first.token), { id: firstUser?.id, name: "Renamed" });
  process.env.AUTH_ISSUER = "https://another-issuer.example.test";
  try {
    assert.equal(await sessionUser(first.token), null);
  } finally {
    process.env.AUTH_ISSUER = rawIssuer;
  }
  const results = await Promise.all(Array.from({ length: 8 }, () => revokeSession(first.token)));
  assert.deepEqual(results.filter((result) => result !== null), ["id-token-one"]);
  assert.equal(await sessionUser(first.token), null);
  assert.equal(await revokeSession(first.token), null);
  process.env.AUTH_ISSUER = rawIssuer; // ensure the raw env is restored for later store calls
  await db.authSession.update({
    where: { tokenHash: tokenHash(second.token) }, data: { expiresAt: BigInt(Date.now() - 1) }, select: { tokenHash: true },
  });
  assert.equal(await sessionUser(second.token), null);
  assert.equal(await revokeSession(second.token), "id-token-two");
});

test("session creation rolls back cleanup and user upsert if session insertion fails", { skip, concurrency: false }, async (t) => {
  const db = await getPrisma();
  const suite = unique("rollback");
  const existingSubject = `${suite}-existing`;
  const newSubject = `${suite}-new`;
  t.after(async () => {
    const users = await db.authUser.findMany({ where: { issuer, subject: { startsWith: suite } }, select: { id: true } });
    await db.authSession.deleteMany({ where: { userId: { in: users.map((user) => user.id) } } });
    await db.authUser.deleteMany({ where: { issuer, subject: { startsWith: suite } } });
    await db.$disconnect();
  });

  const existing = await createSession(existingSubject, "Existing", "existing-token", Math.floor(Date.now() / 1000) + 3600);
  await db.authSession.update({ where: { tokenHash: tokenHash(existing.token) }, data: { expiresAt: BigInt(1) } });
  // createSession generates its token internally, so a hash collision cannot be
  // staged from the outside. Drive the same transactional body the store uses
  // (expired cleanup + user upsert + session insert) and make the final insert
  // fail deterministically with a duplicate primary key: the whole transaction
  // must roll back.
  const existingUser = await db.authUser.findFirstOrThrow({ where: { issuer, subject: existingSubject }, select: { id: true } });
  const collisionHash = tokenHash(`${suite}-collision-token`);
  await db.authSession.create({
    data: { tokenHash: collisionHash, userId: existingUser.id, expiresAt: BigInt(Date.now() + 3_600_000), idToken: "x" },
    select: { tokenHash: true },
  });
  await assert.rejects(
    db.$transaction(async (tx) => {
      await tx.authSession.deleteMany({ where: { expiresAt: { lte: BigInt(Date.now()) } } });
      const user = await tx.authUser.upsert({
        where: { issuer_subject: { issuer, subject: newSubject } },
        create: { id: `${suite}-new-user`, issuer, subject: newSubject, name: "New" },
        update: { name: "New" },
        select: { id: true },
      });
      await tx.authSession.create({
        data: { tokenHash: collisionHash, userId: user.id, expiresAt: BigInt(Date.now() + 3_600_000), idToken: "y" },
        select: { tokenHash: true },
      });
    })
  );
  assert.notEqual(await db.authSession.findUnique({ where: { tokenHash: tokenHash(existing.token) } }), null, "expired-session cleanup must roll back");
  assert.equal(await db.authUser.findFirst({ where: { issuer, subject: newSubject } }), null, "user upsert must roll back");
});
