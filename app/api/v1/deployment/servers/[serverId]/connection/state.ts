import "server-only";

import type { PrismaClient } from "@prisma/client";
import { deletePendingHostEnrollment, pendingHostEnrollment } from "@/app/lib/deployment/host-enrollment";
import { assertValidKeypair, KeypairError, lockedKeypair } from "../keypair/shared";

const serverFields = { host: true, port: true, sshUser: true, hostKey: true, hostKeyConfirmedAt: true } as const;

/** Snapshot the owned server and matching keypair without holding a lock during network I/O. */
export async function serverCheckSnapshot(db: PrismaClient, serverId: string, ownerId: string) {
  return db.$transaction(async (tx) => {
    const pair = await lockedKeypair(tx, serverId, ownerId);
    assertValidKeypair(pair);
    const server = await tx.server.findFirst({ where: { id: serverId, ownerId }, select: serverFields });
    if (!server) throw new KeypairError(404, "SERVER_NOT_FOUND", "未找到服务器。");
    const pending = await pendingHostEnrollment(tx, serverId, ownerId, { ...server, publicKey: pair.publicKey });
    return { ...server, ...pair, pending };
  });
}

/** Promote only the negotiated pending key after authentication and a locked recheck. */
export async function confirmServerFingerprint(
  db: PrismaClient,
  serverId: string,
  ownerId: string,
  initial: Awaited<ReturnType<typeof serverCheckSnapshot>>,
  fingerprint: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  return db.$transaction(async (tx) => {
    const pair = await lockedKeypair(tx, serverId, ownerId);
    const current = await tx.server.findFirst({ where: { id: serverId, ownerId }, select: serverFields });
    if (signal.aborted || !current || current.host !== initial.host || current.port !== initial.port ||
        current.sshUser !== initial.sshUser || pair.publicKey !== initial.publicKey || pair.privateKey !== initial.privateKey ||
        current.hostKey !== initial.hostKey || current.hostKeyConfirmedAt !== initial.hostKeyConfirmedAt) return false;
    if (current.hostKeyConfirmedAt) return current.hostKey === fingerprint;
    if (current.hostKey !== null || !initial.pending || !initial.pending.fingerprints.includes(fingerprint)) return false;
    const pending = await pendingHostEnrollment(tx, serverId, ownerId, { ...current, publicKey: pair.publicKey });
    if (signal.aborted || !pending || pending.id !== initial.pending.id || !pending.fingerprints.includes(fingerprint)) return false;
    await tx.server.update({ where: { id: serverId }, data: { hostKey: fingerprint, hostKeyConfirmedAt: new Date().toISOString() } });
    await deletePendingHostEnrollment(tx, serverId, ownerId);
    return true;
  });
}
