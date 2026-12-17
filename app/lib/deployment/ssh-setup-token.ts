import "server-only";

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { authConfig } from "@/app/lib/auth/config";

const ttlSeconds = 15 * 60;
type SetupToken = { serverId: string; ownerId: string; keyHash: string; expires: number };

function signature(payload: string): Buffer {
  return createHmac("sha256", authConfig().encryptionKey).update("deployment-ssh-setup-v1\0").update(payload).digest();
}

export function setupKeyHash(sshUser: string, publicKey: string): string {
  return createHash("sha256").update(sshUser).update("\0").update(publicKey).digest("hex");
}

export function createSetupToken(serverId: string, ownerId: string, sshUser: string, publicKey: string): string {
  const payload = Buffer.from(JSON.stringify({ serverId, ownerId, keyHash: setupKeyHash(sshUser, publicKey), expires: Math.floor(Date.now() / 1000) + ttlSeconds })).toString("base64url");
  return `${payload}.${signature(payload).toString("base64url")}`;
}

export function verifySetupToken(token: string): SetupToken | null {
  try {
    if (token.length > 2048 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return null;
    const [payload, encodedSignature] = token.split(".");
    const actual = Buffer.from(encodedSignature, "base64url");
    const expected = signature(payload);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<SetupToken>;
    const now = Math.floor(Date.now() / 1000);
    if (typeof value.serverId !== "string" || !/^[0-9a-f-]{36}$/i.test(value.serverId) ||
        typeof value.ownerId !== "string" || value.ownerId.length < 1 || value.ownerId.length > 64 ||
        typeof value.keyHash !== "string" || !/^[0-9a-f]{64}$/.test(value.keyHash) ||
        typeof value.expires !== "number" || !Number.isSafeInteger(value.expires) || value.expires <= now || value.expires > now + ttlSeconds) return null;
    return value as SetupToken;
  } catch {
    return null;
  }
}
