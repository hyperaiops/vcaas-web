import "server-only";

import { DeploymentInputError, deploymentHostname } from "./inputs";

// Future certificate issuance must use the platform contact, not user input.
export const LETS_ENCRYPT_CONTACT_EMAIL = "devops@vibe-coding.host";

const environmentPurpose = /^env:(runtime|build):([A-Za-z_][A-Za-z0-9_]{0,99})$(?![\s\S])/;

/** Only these exact legacy purposes belong to the environment editor. */
export function managedEnvironmentPurpose(purpose: string) {
  const match = environmentPurpose.exec(purpose);
  return match ? { kind: match[1] as "runtime" | "build", name: match[2] } : null;
}

export function environmentName(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,99}$(?![\s\S])/.test(value)) {
    throw new DeploymentInputError("环境变量名称无效。");
  }
  const normalized = value.toUpperCase();
  if (normalized === "PORT" || normalized === "GIT_REV" || normalized.startsWith("DOKKU_")) {
    throw new DeploymentInputError("环境变量名称与 Dokku 保留名称冲突。");
  }
  return value;
}

export function environmentValue(value: unknown): string {
  if (typeof value !== "string" || value.includes("\0") || Buffer.byteLength(value, "utf8") > 32 * 1024 || Buffer.from(value, "utf8").toString("utf8") !== value) {
    throw new DeploymentInputError("环境变量值无效或过大。");
  }
  return value;
}

export function deploymentSettingsFields(body: Record<string, unknown>) {
  if (typeof body.serverId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.serverId)) {
    throw new DeploymentInputError("请选择有效的服务器。");
  }
  const version = body.version;
  if (version !== null && (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1)) {
    throw new DeploymentInputError("配置版本无效，请刷新后重试。");
  }
  const mode = body.mode;
  // Legacy metadata for existing records and older clients; it is not a
  // deployment strategy. Future publishing supports Node.js projects only.
  if (mode !== undefined && mode !== "STATIC" && mode !== "SSR") throw new DeploymentInputError("应用模式无效。");
  return {
    serverId: body.serverId.toLowerCase(),
    version: version as number | null,
    domain: deploymentHostname(body.domain),
    acmeEmail: LETS_ENCRYPT_CONTACT_EMAIL,
    mode,
  } as const;
}
