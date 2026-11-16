import "server-only";

function isLocalHttpDebug(origin: URL): boolean {
  const enabled = process.env.NODE_ENV !== "production" || process.env.AUTH_ALLOW_HTTP_LOCALHOST === "true";
  return enabled && origin.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
}

// Asymmetric algorithms only: never accept HS* (shared secret) or "none".
const SIGNING_ALGORITHMS = new Set(["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"]);

// Logto organization scopes add `organizations` and `organization_roles`
// ("<orgId>:<role>") to the ID token, and organization names to userinfo.
export const AUTH_SCOPES = "openid profile email urn:logto:scope:organizations urn:logto:scope:organization_roles";

export function authConfig() {
  const origin = new URL(process.env.AUTH_ORIGIN ?? "https://vibe-coding.host");
  if (!process.env.AUTH_ISSUER || !process.env.AUTH_CLIENT_ID) {
    throw new Error("AUTH_ISSUER and AUTH_CLIENT_ID are required.");
  }
  const issuer = new URL(process.env.AUTH_ISSUER);
  if ((origin.protocol !== "https:" && !isLocalHttpDebug(origin)) || issuer.protocol !== "https:") {
    throw new Error("认证需要 HTTPS；仅在开发模式或显式开启 AUTH_ALLOW_HTTP_LOCALHOST 时允许 localhost HTTP 调试。");
  }
  const secret = process.env.AUTH_CLIENT_SECRET;
  const encryptionKey = process.env.AUTH_SESSION_KEY;
  if (!secret || !encryptionKey || !/^[a-f0-9]{64}$/i.test(encryptionKey)) {
    throw new Error("AUTH_CLIENT_SECRET and a 32-byte hex AUTH_SESSION_KEY are required.");
  }
  // Logto signs with ES384 by default; RS256 after rotating to RSA keys.
  const idTokenAlgorithm = process.env.AUTH_ID_TOKEN_SIGNING_ALG ?? "ES384";
  if (!SIGNING_ALGORITHMS.has(idTokenAlgorithm)) {
    throw new Error("AUTH_ID_TOKEN_SIGNING_ALG must be an asymmetric JWS algorithm such as ES384 or RS256.");
  }
  return {
    origin: origin.origin,
    issuer: issuer.href,
    clientId: process.env.AUTH_CLIENT_ID,
    secret,
    encryptionKey: Buffer.from(encryptionKey, "hex"),
    callback: new URL("/auth/callback", origin).href,
    idTokenAlgorithm,
  };
}

const localHttp = isLocalHttpDebug(new URL(process.env.AUTH_ORIGIN ?? "https://vibe-coding.host"));
// __Host- cookies require Secure; use separate names for explicitly allowed local HTTP debugging.
export const SESSION_COOKIE = localHttp ? "pi-session-dev" : "__Host-pi-session";
export const TRANSACTION_COOKIE = localHttp ? "pi-login-dev" : "__Host-pi-login";
export const cookieOptions = { httpOnly: true, secure: !localHttp, sameSite: "lax" as const, path: "/" };
