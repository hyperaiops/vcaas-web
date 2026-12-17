import "server-only";

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { lockedKeypair, assertValidKeypair, KeypairError } from "@/app/api/v1/deployment/servers/[serverId]/keypair/shared";
import { setupKeyHash, verifySetupToken } from "./ssh-setup-token";

const purpose = "ssh-host-enrollment-v1";
const ttlMs = 15 * 60_000;
const pendingTtlMs = 24 * 60 * 60_000;
const fields = { host: true, port: true, sshUser: true, hostKey: true, hostKeyConfirmedAt: true } as const;
type Snapshot = { host: string; port: number; sshUser: string; publicKey: string; hostKey: string | null; hostKeyConfirmedAt: string | null };
type RecordValue = {
  version: 1; id: string; expires: number; snapshot: Snapshot; setupHash: string;
  tokenHash: string; token?: string; state: "script" | "pending"; fingerprints?: string[];
};

function hash(value: string) { return createHash("sha256").update(value).digest("hex"); }
function equalHash(a: string, b: string) {
  if (!/^[0-9a-f]{64}$/.test(a) || !/^[0-9a-f]{64}$/.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}
function snapshotMatches(a: Snapshot, b: Snapshot) {
  return a.host === b.host && a.port === b.port && a.sshUser === b.sshUser && a.publicKey === b.publicKey &&
    a.hostKey === b.hostKey && a.hostKeyConfirmedAt === b.hostKeyConfirmedAt;
}
function isInitial(snapshot: Snapshot) { return snapshot.hostKey === null && snapshot.hostKeyConfirmedAt === null; }
export function validHostFingerprint(value: unknown): value is string {
  if (typeof value !== "string" || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(value)) return false;
  const encoded = value.slice(7);
  const bytes = Buffer.from(encoded, "base64");
  return bytes.length === 32 && bytes.toString("base64").replace(/=+$/, "") === encoded;
}
export function validHostFingerprints(value: unknown): value is string[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 8 &&
    value.every(validHostFingerprint) && new Set(value).size === value.length;
}
function parseRecord(value: string | undefined): RecordValue | null {
  try {
    if (!value || value.length > 16_384) return null;
    const r = JSON.parse(value) as RecordValue;
    if (r.version !== 1 || typeof r.id !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(r.id) ||
        !Number.isSafeInteger(r.expires) || r.expires <= Date.now() || r.expires > Date.now() + (r.state === "pending" ? pendingTtlMs : ttlMs) ||
        typeof r.setupHash !== "string" || !/^[0-9a-f]{64}$/.test(r.setupHash) ||
        typeof r.tokenHash !== "string" || !/^[0-9a-f]{64}$/.test(r.tokenHash) ||
        !["script", "pending"].includes(r.state) || !r.snapshot || !isInitial(r.snapshot) ||
        typeof r.snapshot.host !== "string" || !Number.isInteger(r.snapshot.port) ||
        typeof r.snapshot.sshUser !== "string" || typeof r.snapshot.publicKey !== "string" ||
        (r.state === "script" ? typeof r.token !== "string" : r.token !== undefined) ||
        (r.state === "pending" ? !validHostFingerprints(r.fingerprints) : r.fingerprints !== undefined)) return null;
    return r;
  } catch { return null; }
}
function key(serverId: string, ownerId: string) { return { serverId_ownerId_purpose: { serverId, ownerId, purpose } }; }
async function record(tx: Prisma.TransactionClient, serverId: string, ownerId: string) {
  return parseRecord((await tx.serverSecret.findUnique({ where: key(serverId, ownerId), select: { value: true } }))?.value);
}
async function save(tx: Prisma.TransactionClient, serverId: string, ownerId: string, value: RecordValue) {
  const now = new Date().toISOString();
  await tx.serverSecret.upsert({ where: key(serverId, ownerId), create: { serverId, ownerId, purpose, value: JSON.stringify(value), createdAt: now, updatedAt: now }, update: { value: JSON.stringify(value), updatedAt: now } });
}
async function lockedSnapshot(tx: Prisma.TransactionClient, serverId: string, ownerId: string): Promise<Snapshot | null> {
  const pair = await lockedKeypair(tx, serverId, ownerId);
  assertValidKeypair(pair);
  const server = await tx.server.findFirst({ where: { id: serverId, ownerId }, select: fields });
  return server && { ...server, publicKey: pair.publicKey };
}

/** Issue at most one live enrollment per server; a newer setup invalidates the old one. */
export async function issueHostEnrollment(db: PrismaClient, serverId: string, ownerId: string, initial: Snapshot, setupToken: string): Promise<string | null> {
  return db.$transaction(async (tx) => {
    const current = await lockedSnapshot(tx, serverId, ownerId);
    if (!current || !snapshotMatches(current, initial)) throw new Error("Configuration changed");
    if (!isInitial(current)) return null;
    const setup = verifySetupToken(setupToken);
    if (!setup || setup.serverId !== serverId || setup.ownerId !== ownerId || setup.keyHash !== setupKeyHash(current.sshUser, current.publicKey)) throw new Error("Invalid setup capability");
    const id = randomBytes(16).toString("base64url");
    const token = `${serverId}.${Buffer.from(ownerId).toString("base64url")}.${randomBytes(32).toString("base64url")}`;
    await save(tx, serverId, ownerId, { version: 1, id, expires: Math.min(Date.now() + ttlMs, setup.expires * 1000), snapshot: current, setupHash: hash(setupToken), tokenHash: hash(token), token, state: "script" });
    return id;
  });
}

/** Called by setup.sh GET after signature verification. Retries return the same bearer until callback. */
export async function getHostEnrollmentForScript(db: PrismaClient, setupToken: string, id: string): Promise<{ token: string } | null> {
  const setup = verifySetupToken(setupToken);
  if (!setup || !/^[A-Za-z0-9_-]{22}$/.test(id)) return null;
  return db.$transaction(async (tx) => {
    const current = await lockedSnapshot(tx, setup.serverId, setup.ownerId);
    const value = await record(tx, setup.serverId, setup.ownerId);
    if (!current || !value || value.state !== "script" || value.id !== id || !value.token ||
        !equalHash(value.setupHash, hash(setupToken)) || !equalHash(value.tokenHash, hash(value.token)) ||
        !snapshotMatches(current, value.snapshot)) return null;
    return { token: value.token };
  });
}

function parseToken(token: string): { serverId: string; ownerId: string } | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !/^[0-9a-f-]{36}$/i.test(parts[0]) || !/^[A-Za-z0-9_-]{1,342}$/.test(parts[1]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[2])) return null;
  const bytes = Buffer.from(parts[1], "base64url");
  if (bytes.toString("base64url") !== parts[1]) return null;
  const ownerId = bytes.toString("utf8");
  if (!ownerId || ownerId.length > 64 || !Buffer.from(ownerId).equals(bytes)) return null;
  return { serverId: parts[0], ownerId };
}

/** Atomically consume the callback bearer and store only its bounded pending set. */
export async function acceptHostEnrollment(db: PrismaClient, token: string, fingerprints: unknown): Promise<boolean> {
  const identity = parseToken(token);
  if (!identity || !validHostFingerprints(fingerprints)) return false;
  const { serverId, ownerId } = identity;
  try {
    return await db.$transaction(async (tx) => {
      const current = await lockedSnapshot(tx, serverId, ownerId);
      const value = await record(tx, serverId, ownerId);
      if (!current || !value || value.state !== "script" || !equalHash(value.tokenHash, hash(token)) || !snapshotMatches(current, value.snapshot)) return false;
      delete value.token;
      value.state = "pending";
      value.expires = Date.now() + pendingTtlMs;
      value.fingerprints = fingerprints;
      await save(tx, serverId, ownerId, value);
      return true;
    });
  } catch (error) {
    // Missing/deleted servers and malformed keypairs must not become an oracle.
    if (error instanceof KeypairError) return false;
    throw error;
  }
}

/** Called with the server row already locked, so setup, callback and promotion serialize. */
export async function pendingHostEnrollment(tx: Prisma.TransactionClient, serverId: string, ownerId: string, current: Snapshot): Promise<{ id: string; fingerprints: string[] } | null> {
  if (!isInitial(current)) return null;
  const value = await record(tx, serverId, ownerId);
  if (!value || value.state !== "pending" || !value.fingerprints || !snapshotMatches(current, value.snapshot)) return null;
  return { id: value.id, fingerprints: value.fingerprints };
}
export async function deletePendingHostEnrollment(tx: Prisma.TransactionClient, serverId: string, ownerId: string): Promise<void> {
  await tx.serverSecret.deleteMany({ where: { serverId, ownerId, purpose } });
}
