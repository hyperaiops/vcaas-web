import "server-only";

import {
  constants,
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
  type KeyObject,
} from "node:crypto";

// Legacy deployment-secret envelope support, retained only for recovery of
// previously encrypted data. Current deployment settings are stored without
// application-layer encryption and do not call this module.
//
// Recovery needs the corresponding DEPLOYMENT_SECRET_KEY (PKCS#8 private PEM),
// or DEPLOYMENT_SECRET_PRIVATE_KEYS mapping key IDs to PEM keys during rotation.
// Never use AUTH_SESSION_KEY for this purpose. This module does not authorize
// callers or prevent disclosure through APIs.
const VERSION = "v1";
const MAX_PLAINTEXT_BYTES = 64 * 1024;
const MAX_ENVELOPE_LENGTH = 4 * Math.ceil(MAX_PLAINTEXT_BYTES / 3) + 2048;

export type DeploymentSecretContext = {
  ownerId: string;
  resourceType: string;
  resourceId: string;
  purpose: string;
};

function keyId(): string {
  const value = process.env.DEPLOYMENT_SECRET_KEY_ID;
  if (!value || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    throw new Error("Invalid or missing DEPLOYMENT_SECRET_KEY_ID");
  }
  return value;
}

function rsaKey(kind: "public" | "private", id?: string): KeyObject {
  let name = kind === "public" ? "DEPLOYMENT_SECRET_PUBLIC_KEY" : "DEPLOYMENT_SECRET_KEY";
  let pem = kind === "public" ? process.env.DEPLOYMENT_SECRET_PUBLIC_KEY : process.env.DEPLOYMENT_SECRET_KEY;
  if (kind === "private" && process.env.DEPLOYMENT_SECRET_PRIVATE_KEYS) {
    name = "DEPLOYMENT_SECRET_PRIVATE_KEYS";
    try {
      const keys: unknown = JSON.parse(process.env.DEPLOYMENT_SECRET_PRIVATE_KEYS);
      if (!keys || typeof keys !== "object" || Array.isArray(keys) || !id) throw new Error();
      const value = (keys as Record<string, unknown>)[id];
      pem = typeof value === "string" ? value : undefined;
    } catch {
      throw new Error(`Invalid or missing ${name}`);
    }
  } else if (kind === "private" && id !== keyId()) {
    throw new Error("Deployment secret key is unavailable");
  }
  const header = kind === "public" ? "-----BEGIN PUBLIC KEY-----" : "-----BEGIN PRIVATE KEY-----";
  if (!pem || !pem.startsWith(header) || (kind === "public" && pem.includes("PRIVATE KEY"))) {
    throw new Error(`Invalid or missing ${name}`);
  }
  try {
    const key = kind === "public" ? createPublicKey(pem) : createPrivateKey(pem);
    const bits = key.asymmetricKeyDetails?.modulusLength;
    if (key.asymmetricKeyType !== "rsa" || !bits || bits < 3072 || bits > 8192) throw new Error();
    return key;
  } catch {
    throw new Error(`Invalid or missing ${name}`);
  }
}

function additionalData(context: DeploymentSecretContext, id: string): Buffer {
  const values = [context.ownerId, context.resourceType, context.resourceId, context.purpose];
  if (values.some((value) => typeof value !== "string" || value.length === 0 || value.length > 255)) {
    throw new Error("Invalid deployment secret context");
  }
  // JSON array encoding is unambiguous even if identifiers contain delimiters.
  return Buffer.from(JSON.stringify(["deployment-secret", VERSION, id, ...values]), "utf8");
}

function decodeBase64Url(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new Error("Invalid deployment secret envelope");
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) throw new Error("Invalid deployment secret envelope");
  return decoded;
}

/** Returns v1.<key-id>.<wrapped-key>.<nonce>.<tag>.<ciphertext>; binary parts are unpadded base64url. */
export function encryptDeploymentSecret(plaintext: string, context: DeploymentSecretContext): string {
  const id = keyId();
  const publicKey = rsaKey("public");
  const aad = additionalData(context, id);
  if (typeof plaintext !== "string" || Buffer.byteLength(plaintext, "utf8") > MAX_PLAINTEXT_BYTES) {
    throw new Error("Invalid deployment secret plaintext");
  }
  const dataKey = randomBytes(32);
  try {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", dataKey, nonce, { authTagLength: 16 });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const wrapped = publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, dataKey);
    return [VERSION, id, wrapped.toString("base64url"), nonce.toString("base64url"), cipher.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(".");
  } finally {
    dataKey.fill(0);
  }
}

/** Worker only: authorize owner and resource before decrypting; GCM authenticates both. */
export function decryptDeploymentSecret(envelope: string, context: DeploymentSecretContext): string {
  if (typeof envelope !== "string" || envelope.length > MAX_ENVELOPE_LENGTH) {
    throw new Error("Invalid deployment secret envelope");
  }
  const parts = envelope.split(".");
  if (parts.length !== 6 || parts[0] !== VERSION || !/^[A-Za-z0-9_-]{1,64}$/.test(parts[1])) throw new Error("Invalid deployment secret envelope");
  const id = parts[1];
  const privateKey = rsaKey("private", id);
  const aad = additionalData(context, id);
  const wrapped = decodeBase64Url(parts[2]);
  const nonce = decodeBase64Url(parts[3]);
  const tag = decodeBase64Url(parts[4]);
  const ciphertext = decodeBase64Url(parts[5]);
  if (wrapped.length !== Math.ceil(privateKey.asymmetricKeyDetails!.modulusLength! / 8) || nonce.length !== 12 || tag.length !== 16 || ciphertext.length > MAX_PLAINTEXT_BYTES) {
    throw new Error("Invalid deployment secret envelope");
  }
  let dataKey: Buffer | undefined;
  try {
    dataKey = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, wrapped);
    if (dataKey.length !== 32) throw new Error();
    const decipher = createDecipheriv("aes-256-gcm", dataKey, nonce, { authTagLength: 16 });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Unable to decrypt deployment secret");
  } finally {
    dataKey?.fill(0);
  }
}
