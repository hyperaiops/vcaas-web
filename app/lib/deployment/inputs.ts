import "server-only";

import { isIP } from "node:net";
import { domainToASCII } from "node:url";

export class DeploymentInputError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/** Read bounded JSON even when Content-Length is missing or incorrect. */
export async function readDeploymentJson(request: Request, maxBytes = 128 * 1024): Promise<Record<string, unknown>> {
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw new DeploymentInputError("请求正文必须是 JSON。", 415);
  }
  if (!request.body) throw new DeploymentInputError("请求正文必须是有效的 JSON。");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new DeploymentInputError("请求正文过大。", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body as Record<string, unknown>;
  } catch {
    throw new DeploymentInputError("请求正文必须是有效的 JSON 对象。");
  }
}

/** Validate without DNS lookup or outbound connections. Connection-time DNS and
 * actual-address policy must still be applied independently by the SSH worker. */
export function deploymentHostname(value: unknown): string {
  if (typeof value !== "string") throw new DeploymentInputError("请输入有效的域名。");
  const input = value.trim().replace(/\.$/, "");
  if (/[\s/\\:@?#\[\]%\x00-\x1f\x7f]/u.test(input)) throw new DeploymentInputError("请输入有效的域名。");
  const name = domainToASCII(input).toLowerCase();
  const labels = name.split(".");
  if (!name || name.length > 253 || isIP(name) || labels.length < 2 ||
      labels.some((label) => label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) ||
      !/^[a-z]/.test(labels[labels.length - 1])) {
    throw new DeploymentInputError("请输入有效的域名。");
  }
  return name;
}

/** Validate a server address without resolving it. Address safety is enforced
 * separately at connection time by validateSshTarget. IPv6 is unbracketed and
 * scoped addresses are not accepted. Application domains remain DNS-only. */
export function deploymentServerHost(value: unknown): string {
  if (typeof value !== "string") throw new DeploymentInputError("请输入有效的服务器地址。");
  const input = value.trim();
  if (!input.includes("%")) {
    const family = isIP(input);
    if (family === 4) return input;
    if (family === 6) return new URL(`http://[${input}]/`).hostname.slice(1, -1);
  }
  try {
    return deploymentHostname(input);
  } catch (error) {
    if (!(error instanceof DeploymentInputError)) throw error;
    throw new DeploymentInputError("请输入有效的服务器地址。");
  }
}

export function deploymentString(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") throw new DeploymentInputError(`${label}无效。`);
  const result = value.trim();
  if (!result || result.length > maxLength || /[\x00-\x1f\x7f]/.test(result)) {
    throw new DeploymentInputError(`${label}无效。`);
  }
  return result;
}

export function deploymentAppName(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(value) || value.endsWith("-")) {
    throw new DeploymentInputError("Dokku 应用名只能使用小写字母、数字和连字符，并以字母开头。");
  }
  return value;
}

export function deploymentEmail(value: unknown): string {
  const email = deploymentString(value, "证书邮箱", 254);
  const separator = email.lastIndexOf("@");
  if (separator <= 0 || separator !== email.indexOf("@") || /\s/.test(email)) {
    throw new DeploymentInputError("请输入有效的证书邮箱。");
  }
  const local = email.slice(0, separator);
  if (local.length > 64 || !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local) || local.startsWith(".") || local.endsWith(".") || local.includes("..")) {
    throw new DeploymentInputError("请输入有效的证书邮箱。");
  }
  const normalized = `${local}@${deploymentHostname(email.slice(separator + 1))}`;
  if (normalized.length > 254) throw new DeploymentInputError("请输入有效的证书邮箱。");
  return normalized;
}
