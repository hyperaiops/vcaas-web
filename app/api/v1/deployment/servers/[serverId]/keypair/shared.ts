import "server-only";

import { createPrivateKey, createPublicKey } from "node:crypto";
import type { Prisma } from "@prisma/client";

export class KeypairError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

/** Lock both rows in a fixed order. The owner predicate also hides other users' servers. */
export async function lockedKeypair(tx: Prisma.TransactionClient, serverId: string, ownerId: string) {
  const servers = await tx.$queryRaw<{ publicKey: string }[]>`
    SELECT public_key AS publicKey FROM servers WHERE id = ${serverId} AND owner_id = ${ownerId} FOR UPDATE
  `;
  if (!servers.length) throw new KeypairError(404, "SERVER_NOT_FOUND", "未找到服务器。");
  const secrets = await tx.$queryRaw<{ value: string }[]>`
    SELECT \`value\` FROM server_secrets
    WHERE server_id = ${serverId} AND owner_id = ${ownerId} AND purpose = ${"ssh-private-key"} FOR UPDATE
  `;
  if (secrets.length !== 1) throw invalidKeypair();
  return { publicKey: servers[0].publicKey, privateKey: secrets[0].value };
}

/**
 * A reset cannot safely discard the only credential while its remote outcome
 * is unknown. Until revocation has durable recovery, reject it without writes
 * or remote side effects. Keep owner, stale-key and corrupt-key checks intact.
 */
export async function rejectUnsafeKeypairReset(
  tx: Prisma.TransactionClient, serverId: string, ownerId: string, expectedPublicKey: string,
): Promise<never> {
  const current = await lockedKeypair(tx, serverId, ownerId);
  if (current.publicKey !== expectedPublicKey) {
    throw new KeypairError(409, "KEYPAIR_STALE", "服务器公钥已更改，请刷新后重试。");
  }
  assertValidKeypair(current);
  throw new KeypairError(503, "KEYPAIR_RESET_UNAVAILABLE", "暂不支持安全重置：无法确认远程旧密钥已撤销。当前密钥未更改。");
}

function invalidKeypair(): KeypairError {
  return new KeypairError(409, "KEYPAIR_INVALID", "服务器密钥不可读取或不匹配，请联系管理员处理。");
}

/** Fail closed on encrypted/opaque historical data, malformed PEM or mismatched keys. */
export function assertValidKeypair(pair: { publicKey: string; privateKey: string }): void {
  try {
    if (typeof pair.privateKey !== "string" || pair.privateKey.length > 4096 ||
        !/^-----BEGIN PRIVATE KEY-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END PRIVATE KEY-----\s*$/.test(pair.privateKey)) {
      throw new Error();
    }
    const privateKey = createPrivateKey(pair.privateKey);
    if (privateKey.asymmetricKeyType !== "ed25519") throw new Error();
    const jwk = createPublicKey(privateKey).export({ format: "jwk" });
    if (!jwk.x) throw new Error();
    const keyBytes = Buffer.from(jwk.x, "base64url");
    if (keyBytes.length !== 32) throw new Error();
    const type = Buffer.from("ssh-ed25519", "ascii");
    const typeLength = Buffer.alloc(4);
    typeLength.writeUInt32BE(type.length);
    const keyLength = Buffer.alloc(4);
    keyLength.writeUInt32BE(keyBytes.length);
    const blob = Buffer.concat([typeLength, type, keyLength, keyBytes]).toString("base64");
    const publicMatch = typeof pair.publicKey === "string" && /^ssh-ed25519 ([A-Za-z0-9+/]+={0,2})(?: [^\r\n]*)?$/.exec(pair.publicKey);
    if (!publicMatch || publicMatch[1] !== blob) throw new Error();
  } catch {
    throw invalidKeypair();
  }
}
