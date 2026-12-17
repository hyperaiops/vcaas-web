import "server-only";

import { generateKeyPairSync } from "node:crypto";
import { parsePrivateKey } from "sshpk";

function sshField(bytes: Buffer): Buffer {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(bytes.length);
  return Buffer.concat([size, bytes]);
}

/** Generate a dedicated key locally; the private key is stored as PKCS#8. */
export function generateDeploymentSshKey(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  if (!jwk.x) throw new Error("Unable to generate deployment SSH key");
  const keyBytes = Buffer.from(jwk.x, "base64url");
  if (keyBytes.length !== 32) throw new Error("Unable to generate deployment SSH key");
  const type = Buffer.from("ssh-ed25519", "ascii");
  const publicBlob = Buffer.concat([sshField(type), sshField(keyBytes)]).toString("base64");
  return {
    publicKey: `ssh-ed25519 ${publicBlob}`,
    privateKey: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
}

/** Export the stored key in the format expected by OpenSSH clients. */
export function toOpenSshPrivateKey(pkcs8Pem: string): string {
  const key = parsePrivateKey(pkcs8Pem, "pkcs8");
  if (key.type !== "ed25519") throw new Error("Invalid deployment SSH key");
  return key.toString("openssh");
}
