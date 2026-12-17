import { requireUser } from "@/app/lib/auth/access";
import { getPrisma } from "@/app/lib/db";
import { DeploymentInputError, readDeploymentJson } from "@/app/lib/deployment/inputs";
import { checkSshConnection } from "@/app/lib/deployment/ssh-check";
import { validHostFingerprint } from "@/app/lib/deployment/host-enrollment";
import { toOpenSshPrivateKey } from "@/app/lib/deployment/ssh-key";
import { validateSshTarget } from "@/app/lib/deployment/ssh-target";
import { errorResponse, jsonResponse } from "@/app/lib/workspace/api-helpers";
import { KeypairError } from "../keypair/shared";
import { confirmServerFingerprint, serverCheckSnapshot } from "./state";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ serverId: string }> };

type LimitState = { active: number; users: Map<string, { count: number; until: number; active: boolean }> };
const globalLimits = globalThis as typeof globalThis & { deploymentSshChecks?: LimitState };
const limits = globalLimits.deploymentSshChecks ??= { active: 0, users: new Map() };

/** A bounded process-local limit supplements, but does not replace, egress controls. */
function acquire(ownerId: string): (() => void) | null {
  const now = Date.now();
  for (const [id, entry] of limits.users) if (!entry.active && entry.until <= now) limits.users.delete(id);
  let entry = limits.users.get(ownerId);
  if (!entry) {
    if (limits.users.size >= 4096) return null;
    entry = { count: 0, until: now + 60_000, active: false };
    limits.users.set(ownerId, entry);
  }
  if (entry.until <= now) { entry.count = 0; entry.until = now + 60_000; }
  if (entry.active || entry.count >= 12 || limits.active >= 8) return null;
  entry.active = true;
  entry.count++;
  limits.active++;
  return () => { entry.active = false; limits.active--; };
}

async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new Error("aborted");
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try { return await Promise.race([operation, aborted]); }
  finally { if (onAbort) signal.removeEventListener("abort", onAbort); }
}

/** Verify one owned server only; never accept an address or command from the request. */
export async function POST(request: Request, { params }: Context) {
  const auth = await requireUser(request).catch(() => null);
  if (!auth) return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "服务器设置暂时不可用。");
  if (!auth.ok) return auth.response;
  const { serverId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(serverId)) return errorResponse(404, "SERVER_NOT_FOUND", "未找到服务器。");
  let release: (() => void) | null = null;
  try {
    const body = await readDeploymentJson(request, 4096);
    if (Object.keys(body).length) throw new DeploymentInputError("不支持手动确认服务器指纹。");
    release = acquire(auth.user.id);
    if (!release) return errorResponse(429, "SSH_CHECK_RATE_LIMITED", "检查过于频繁，请稍后重试。");

    const db = await getPrisma();
    const initial = await serverCheckSnapshot(db, serverId, auth.user.id);
    const trusted = initial.hostKeyConfirmedAt ? initial.hostKey : null;
    if ((initial.hostKeyConfirmedAt && !validHostFingerprint(trusted)) ||
        (!initial.hostKeyConfirmedAt && initial.hostKey !== null)) {
      return jsonResponse({ status: "configuration_changed" });
    }
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]);
    let target;
    try {
      target = await abortable(validateSshTarget(initial.host, initial.port), signal);
    } catch (error) {
      if (signal.aborted) return jsonResponse({ status: "timeout" });
      const unsafe = error instanceof Error && (error.message === "Unsafe DNS address" || error.message === "Invalid DNS address");
      return jsonResponse({ status: unsafe ? "unsafe_target" : "unreachable" });
    }
    if (signal.aborted) return jsonResponse({ status: "timeout" });

    // A public-key authentication attempt is possible only for trusted or enrolled host keys.
    const pending = initial.pending?.fingerprints ?? [];
    const privateKey = trusted || pending.length ? toOpenSshPrivateKey(initial.privateKey) : undefined;
    const result = await checkSshConnection(target, initial.sshUser, privateKey, trusted, pending, signal,
      (fingerprint) => confirmServerFingerprint(db, serverId, auth.user.id, initial, fingerprint, signal));
    if (result.status === "connected") {
      if (signal.aborted) return jsonResponse({ status: "timeout" });
      let current;
      try { current = await abortable(serverCheckSnapshot(db, serverId, auth.user.id), signal); }
      catch (error) {
        if (signal.aborted) return jsonResponse({ status: "timeout" });
        throw error;
      }
      if (current.host !== initial.host || current.port !== initial.port || current.sshUser !== initial.sshUser ||
          current.publicKey !== initial.publicKey || current.privateKey !== initial.privateKey ||
          current.hostKey !== result.fingerprint || !current.hostKeyConfirmedAt) {
        return jsonResponse({ status: "configuration_changed" });
      }
    }
    return jsonResponse(result.status === "host_changed" ? { ...result, trustedFingerprint: trusted } : result);
  } catch (error) {
    if (error instanceof DeploymentInputError) return errorResponse(error.status, "INVALID_DEPLOYMENT_INPUT", error.message);
    if (error instanceof KeypairError) return errorResponse(error.status, error.code, error.message);
    return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "无法检查服务器连接。");
  } finally {
    release?.();
  }
}
