// Kubernetes client for the PiWorker CRD (server-only).
//
// Each workspace maps 1:1 to a `PiWorker` (ubi.pi.dev/v1alpha1) custom resource,
// named after the workspace id. Entering a workspace creates/ensures the CR;
// the PiWorker operator reconciles it into a Deployment + Service + Ingress +
// auto-generated bearer-token Secret. This application always connects RPC to
// `.status.serviceName` and never uses the ingress endpoint. Leaving deletes the CR; the operator's
// ownerRef + finalizer garbage-collects the child resources (including the
// LiteLLM key Secret, which the controller now owns and creates from
// `spec.litellm.apiKey`).
//
// The LiteLLM API key is passed inline in `spec.litellm.apiKey`. The controller
// projects it into the agent Pod via a controller-owned Secret that is deleted
// with the CR, so this client no longer creates or deletes that Secret.
//
// This runs inside the cluster: `KubeConfig.loadFromDefault()` resolves the
// in-cluster service-account token/CA when the standard env vars are set.

import "server-only";
import * as k8s from "@kubernetes/client-node";
import { createHash } from "node:crypto";
import { getWorkspace } from "@/app/lib/db";
import { isValidWorkspaceId } from "@/app/lib/workspace/types";
import { classifyCloudComputer, type CloudComputerState } from "@/app/lib/bridge/cloud-state";
export type { CloudComputerState } from "@/app/lib/bridge/cloud-state";
import { ensureBridgeForward, releaseBridgeForward, isBridgeForwardActive, PortForwardError } from "@/app/lib/bridge/port-forward";

const GROUP = "ubi.pi.dev";
const VERSION = "v1alpha1";
const PLURAL = "piworkers";

const NAMESPACE = process.env.PI_NAMESPACE ?? "default";
// The LiteLLM API key is read from the server env and passed inline in
// `spec.litellm.apiKey`. The operator projects it into the agent Pod via a
// controller-owned Secret that is garbage-collected with the CR, so this client
// no longer creates or manages that Secret.
const LITELLM_API_KEY = process.env.PI_LITELLM_API_KEY ?? "";
const LITELLM_BASE_URL = process.env.PI_LITELLM_BASE_URL ?? "";
const LITELLM_MODEL = process.env.PI_LITELLM_MODEL ?? "gpt-4.1";
const ALLOWED_ORIGIN = process.env.PI_BRIDGE_ALLOWED_ORIGIN ?? "";
// Capacity for the per-workspace Longhorn PVC the operator provisions. Empty
// means "omit workspace.storage" so the operator default (1Gi for new claims)
// applies. Existing claims only expand, never shrink.
const WORKSPACE_STORAGE = process.env.PI_WORKSPACE_STORAGE ?? "";

const READY_POLL_INTERVAL_MS = 1000;
const READY_TIMEOUT_MS = Number(process.env.PI_READY_TIMEOUT_MS ?? "300000"); // 5 min: agent pod startup can take a while.

// Local-dev override: when set, both the agent RPC WebSocket and the file
// endpoints use this base instead of the in-cluster ClusterIP Service, e.g.
// PI_BRIDGE_URL_OVERRIDE=ws://localhost:8080. The matching `kubectl
// port-forward` is managed automatically (see ./port-forward): established
// once the PiWorker is Ready, switched when the Service name changes, killed
// on delete/exit. Path suffix (/v1/rpc) is appended by the consumers; the
// scheme may be ws:// or http://.
const BRIDGE_URL_OVERRIDE = process.env.PI_BRIDGE_URL_OVERRIDE ?? "";

/** Read-only status lookup: never ensures a worker or opens a port-forward.
 * CR conditions can lag; use the managed Deployment for actual readiness. */
export async function cloudComputerState(workspaceId: string): Promise<CloudComputerState> {
  try {
    const { custom, apps } = apis();
    const worker = await safeGet(custom, workspaceId);
    if (!worker || worker.metadata?.deletionTimestamp || !worker.status?.workloadName) {
      return classifyCloudComputer(worker, null);
    }
    assertDnsLabel(worker.status.workloadName, "PiWorker workloadName");
    try {
      const deployment = await apps.readNamespacedDeployment(worker.status.workloadName, NAMESPACE);
      return classifyCloudComputer(worker, deployment.body);
    } catch (err) {
      if (isNotFound(err)) return classifyCloudComputer(worker, null);
      throw err;
    }
  } catch {
    return "unknown";
  }
}

export type AgentHandle = {
  endpoint: string; // selected ws:// Service or public wss:// endpoint
  token: string; // bearer token for the bridge /v1/rpc
};

// Ready handles are cached briefly: the preview polls the tree every ~300ms
// on a warm start, and each uncached ensurePiWorker costs a DB read plus two
// K8s API reads plus (locally) a bridge probe. A stale handle is harmless —
// the worst case is one bridge request failing against a just-replaced CR,
// which the caller already retries.
const HANDLE_CACHE_TTL_MS = 5_000;
const handleCache = new Map<string, { handle: AgentHandle; expires: number; serviceName: string }>();

/** Drop the cached handle for a workspace (CR deleted or replaced). */
export function invalidateAgentHandle(workspaceId: string): void {
  handleCache.delete(workspaceId);
}

class K8sClientError extends Error {
  code: "BAD_CONFIG" | "UNKNOWN_WORKSPACE" | "WORKER_OFF" | "RECONCILE_TIMEOUT" | "K8S";
  constructor(code: K8sClientError["code"], message: string) {
    super(message);
    this.code = code;
    this.name = "K8sClientError";
  }
}

export { K8sClientError };

/** Delete the workspace's Longhorn-backed PVC (best-effort). The operator
 * deliberately keeps no ownerReference on the claim so a rebuilt pod remounts
 * its data; when the whole workspace is rolled back or deleted, the claim
 * would otherwise leak — and worse, a stale claim makes the next workspace
 * with the same id fail template upload ("workspace not empty"). The claim
 * name mirrors the operator's derivation. */
export async function deleteWorkspaceVolume(workspaceId: string): Promise<void> {
  const { core } = apis();
  const name = longhornWorkspaceVolumeName(workspaceId);
  try {
    await core.deleteNamespacedPersistentVolumeClaim(name, NAMESPACE);
  } catch (err) {
    if (!isNotFound(err)) throw err; // already gone is fine
  }
}

// Lazy singleton: built once per server process. `loadFromDefault` reads disk.
let _customApi: k8s.CustomObjectsApi | null = null;
let _coreApi: k8s.CoreV1Api | null = null;
let _appsApi: k8s.AppsV1Api | null = null;

function apis(): { custom: k8s.CustomObjectsApi; core: k8s.CoreV1Api; apps: k8s.AppsV1Api } {
  if (!_customApi || !_coreApi || !_appsApi) {
    const kc = new k8s.KubeConfig();
    kc.loadFromDefault(); // in-cluster when mounted in a pod; kubeconfig in dev.
    _customApi = kc.makeApiClient(k8s.CustomObjectsApi);
    _coreApi = kc.makeApiClient(k8s.CoreV1Api);
    _appsApi = kc.makeApiClient(k8s.AppsV1Api);
    for (const api of [_customApi, _coreApi]) {
      api.addInterceptor((request) => {
        // Bound read stalls without racing provisioning writes against cleanup.
        if (request.method === "GET") request.timeout = 10_000;
      });
    }
  }
  return { custom: _customApi!, core: _coreApi!, apps: _appsApi! };
}

type Condition = { type: string; status: string };
type PiWorkerStatus = {
  endpoint?: string;
  serviceName?: string;
  workloadName?: string;
  host?: string;
  bearerTokenSecretRef?: { name: string; key: string };
  conditions?: Condition[];
};
type PiWorker = {
  metadata?: { name?: string; namespace?: string; labels?: Record<string, string>; deletionTimestamp?: string };
  status?: PiWorkerStatus;
};

/** Ensure a Ready PiWorker exists for the workspace; return its endpoint + token. */
export async function ensurePiWorker(workspaceId: string, signal?: AbortSignal, existingOnly = false): Promise<AgentHandle> {
  const startedAt = Date.now();
  const phase = (name: string) => console.log(`[agent:${workspaceId}] ensurePiWorker ${name} (+${Date.now() - startedAt}ms)`);
  signal?.throwIfAborted();
  if (!isValidWorkspaceId(workspaceId)) {
    throw new K8sClientError("BAD_CONFIG", `Invalid workspace id: ${workspaceId}`);
  }
  const cached = handleCache.get(workspaceId);
  if (cached && cached.expires > Date.now()) {
    // A cached endpoint is usable only while its local forward is still alive.
    // Returning to the dashboard releases that forward; never let this cache
    // skip the ensureBridgeForward call on the next workspace open.
    if (!BRIDGE_URL_OVERRIDE || isBridgeForwardActive(workspaceId, cached.serviceName)) {
      return cached.handle;
    }
    handleCache.delete(workspaceId);
  }
  const workspace = await getWorkspace(workspaceId);
  signal?.throwIfAborted();
  if (!workspace) {
    throw new K8sClientError("UNKNOWN_WORKSPACE", `Unknown workspace: ${workspaceId}`);
  }
  if (!LITELLM_BASE_URL || !LITELLM_API_KEY) {
    throw new K8sClientError(
      "BAD_CONFIG",
      "PI_LITELLM_BASE_URL and PI_LITELLM_API_KEY are required to start an agent.",
    );
  }

  assertDnsLabel(NAMESPACE, "PI_NAMESPACE");

  const { custom, core } = apis();

  // Create the CR if absent (AlreadyExists is fine — a remount raced). The
  // LiteLLM key is passed inline in spec.litellm.apiKey; the operator creates
  // and owns the projection Secret, so no separate Secret is needed here.
  let pw: PiWorker | null = await safeGet(custom, workspaceId);
  signal?.throwIfAborted();
  if (pw) assertManagedPiWorker(pw);
  if (existingOnly && (!pw || pw.metadata?.deletionTimestamp)) {
    throw new K8sClientError("WORKER_OFF", "PiWorker is not running");
  }
  if (pw?.metadata?.deletionTimestamp) {
    await waitForAbsence(custom, workspaceId, signal);
    pw = null;
  }
  if (!pw) {
    signal?.throwIfAborted();
    // Do not race an issued write against cancellation. The caller can await this
    // promise before cleanup, ensuring a late create cannot outlive deletion.
    await createPiWorker(custom, workspaceId);
    signal?.throwIfAborted();
  }

  // Service mode needs no public endpoint; both modes wait for the token ref.
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let endpoint: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    pw = await safeGet(custom, workspaceId);
    signal?.throwIfAborted();
    if (pw) assertManagedPiWorker(pw);
    if (existingOnly && (!pw || pw.metadata?.deletionTimestamp)) {
      throw new K8sClientError("WORKER_OFF", "PiWorker is not running");
    }
    if (pw?.metadata?.deletionTimestamp) {
      await waitForAbsence(custom, workspaceId, signal);
      signal?.throwIfAborted();
      await createPiWorker(custom, workspaceId);
      signal?.throwIfAborted();
      continue;
    }
    const serviceName = pw?.status?.serviceName;
    if (serviceName) assertDnsLabel(serviceName, "PiWorker serviceName");
    endpoint = serviceName ? `ws://${serviceName}.${NAMESPACE}.svc:8080/v1/rpc` : undefined;
    if (pw && isReady(pw) && endpoint && pw.status?.bearerTokenSecretRef?.name) { phase("ready"); break; }
    if (Date.now() > deadline) {
      throw new K8sClientError(
        "RECONCILE_TIMEOUT",
        `PiWorker ${workspaceId} did not become Ready within ${READY_TIMEOUT_MS}ms`,
      );
    }
    await sleep(READY_POLL_INTERVAL_MS, signal);
  }

  const ref = pw.status?.bearerTokenSecretRef;
  if (!ref?.name) {
    throw new K8sClientError("RECONCILE_TIMEOUT", `PiWorker ${workspaceId} has no bearerTokenSecretRef yet`);
  }
  const token = await readSecret(core, ref.name, ref.key || "token");
  signal?.throwIfAborted();
  // Local dev: swap the ClusterIP endpoint for a port-forwarded bridge so the
  // locally-run server can reach the cluster-hosted PiWorker. Establish the
  // forward before returning — every consumer (agent connect, tree polling,
  // template upload) goes through the override address.
  if (BRIDGE_URL_OVERRIDE) {
    const serviceName = pw.status!.serviceName!;
    const overrideEndpoint = `${BRIDGE_URL_OVERRIDE.replace(/\/+$/, "")}/v1/rpc`;
    try {
      await ensureBridgeForward(workspaceId, serviceName);
      phase("forward");
      // kubectl reports "Forwarding from" when the local socket binds, which
      // says nothing about the path to the pod — probe the bridge end-to-end
      // before handing the handle to template upload / agent connect.
      await probeBridge(overrideEndpoint, token, signal);
      phase("probe");
    } catch (err) {
      if (err instanceof PortForwardError) throw new K8sClientError("K8S", err.message);
      throw err;
    }
    signal?.throwIfAborted();
    const handle = { endpoint: overrideEndpoint, token };
    handleCache.set(workspaceId, { handle, expires: Date.now() + HANDLE_CACHE_TTL_MS, serviceName });
    return handle;
  }
  const handle = { endpoint: endpoint!, token };
  handleCache.set(workspaceId, { handle, expires: Date.now() + HANDLE_CACHE_TTL_MS, serviceName: pw.status!.serviceName! });
  return handle;
}

/** Delete the workspace's PiWorker (idempotent). The operator garbage-collects
 * the child resources, including the controller-owned LiteLLM key Secret. Also
 * releases the local-dev port-forward if this workspace held it. */
export async function deletePiWorker(workspaceId: string): Promise<void> {
  if (!isValidWorkspaceId(workspaceId)) return;
  invalidateAgentHandle(workspaceId);
  const { custom } = apis();
  const worker = await safeGet(custom, workspaceId);
  if (worker) {
    assertManagedPiWorker(worker);
    try {
      await custom.deleteNamespacedCustomObject(GROUP, VERSION, NAMESPACE, PLURAL, workspaceId);
    } catch (err) {
      if (!isNotFound(err)) throw err; // already gone is fine
    }
    await waitForAbsence(custom, workspaceId);
  }
  // Release even when the CR was already gone: the forward may still point at
  // a Service the operator is about to garbage-collect.
  await releaseBridgeForward(workspaceId);
}

async function waitForAbsence(custom: k8s.CustomObjectsApi, workspaceId: string, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    signal?.throwIfAborted();
    const worker = await safeGet(custom, workspaceId);
    signal?.throwIfAborted();
    if (!worker) return;
    assertManagedPiWorker(worker);
    if (Date.now() > deadline) {
      throw new K8sClientError("RECONCILE_TIMEOUT", `PiWorker ${workspaceId} was not deleted within ${READY_TIMEOUT_MS}ms`);
    }
    await sleep(READY_POLL_INTERVAL_MS, signal);
  }
}

async function createPiWorker(custom: k8s.CustomObjectsApi, workspaceId: string): Promise<void> {
  const spec: Record<string, unknown> = {
    model: LITELLM_MODEL,
    litellm: {
      baseURL: LITELLM_BASE_URL,
      apiKey: LITELLM_API_KEY,
    },
    auth: { allowedOrigins: ALLOWED_ORIGIN ? [ALLOWED_ORIGIN] : [] },
  };
  if (WORKSPACE_STORAGE) {
    spec.workspace = { storage: WORKSPACE_STORAGE };
  }
  const body = {
    apiVersion: `${GROUP}/${VERSION}`,
    kind: "PiWorker",
    metadata: {
      name: workspaceId,
      namespace: NAMESPACE,
      labels: { "app.kubernetes.io/managed-by": "webcontainer" },
    },
    spec,
  };
  try {
    await custom.createNamespacedCustomObject(GROUP, VERSION, NAMESPACE, PLURAL, body);
  } catch (err) {
    // Race: another request created it first. Treat as success.
    if (!isAlreadyExists(err)) throw err;
  }
}

// --- workspace file access via the bridge -------------------------------------
//
// The web IDE holds no workspace volume of its own; the single source of truth
// is the agent's Longhorn PVC, served read-mostly by the bridge over the same
// ClusterIP Service the agent RPC uses. These helpers call the bridge file
// endpoints (/v1/tree, /v1/files, /v1/file/write, /v1/template) with the
// workspace's bearer token.

export type TreeEntry = { path: string; size: number; hash: string; dir?: boolean };
export type FileContent = { path: string; encoding: "utf-8" | "base64"; contents: string };

// bridgeBase converts the ws(s):// RPC endpoint into the http(s) base URL the
// file endpoints share. In-cluster this is `ws://<svc>.<ns>.svc:8080`, so the
// only change is the scheme.
/** End-to-end probe through the port-forward: GET /v1/tree with the bearer
 * token, retried briefly — a just-Ready pod can still reset the first
 * connection while the forward's backend dials in. Throws K8sClientError when
 * the path never comes up. */
async function probeBridge(endpoint: string, token: string, signal?: AbortSignal): Promise<void> {
  const base = endpoint.replace(/^ws/, "http").replace(/\/v1\/rpc$/, "");
  const url = `${base}/v1/tree?token=${encodeURIComponent(token)}`;
  const deadline = Date.now() + 30_000;
  let lastError: unknown = null;
  for (let attempt = 0; Date.now() < deadline; attempt++) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(Math.min(5_000, Math.max(1, deadline - Date.now())));
    try {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      void res.body?.cancel().catch(() => {});
      if (res.ok) return;
      lastError = new Error(`bridge probe returned ${res.status}`);
      // 4xx means the path works but auth/routing is off — no point retrying.
      if (res.status >= 400 && res.status < 500) break;
    } catch (err) {
      signal?.throwIfAborted();
      lastError = err;
    }
    await sleep(Math.min(500 * 2 ** attempt, 4000), signal);
  }
  throw new K8sClientError("K8S", `Bridge is unreachable through the port-forward: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

function bridgeBase(handle: AgentHandle): string {
  return handle.endpoint.replace(/^ws/, "http").replace(/\/v1\/rpc$/, "");
}

async function bridgeFetch(handle: AgentHandle, path: string, init: RequestInit = {}): Promise<Response> {
  const url = `${bridgeBase(handle)}${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(handle.token)}`;
  const res = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${handle.token}`, ...(init.headers ?? {}) },
  });
  return res;
}

async function bridgeError(res: Response, fallback: string): Promise<never> {
  let msg = fallback;
  try {
    const body = (await res.json()) as { error?: { message?: string } };
    if (body?.error?.message) msg = body.error.message;
  } catch { /* keep fallback */ }
  throw new K8sClientError("K8S", msg);
}

/** List the workspace recursively (metadata only, no contents). */
export async function fetchTreeEntries(handle: AgentHandle): Promise<TreeEntry[]> {
  const res = await bridgeFetch(handle, "/v1/tree");
  if (!res.ok) await bridgeError(res, "无法读取工作区文件树。");
  const body = (await res.json()) as { entries?: TreeEntry[] };
  return body.entries ?? [];
}

/** Batch-read file contents by workspace-relative paths. */
export async function fetchFileContents(handle: AgentHandle, paths: string[]): Promise<FileContent[]> {
  if (paths.length === 0) return [];
  const res = await bridgeFetch(handle, `/v1/files?paths=${encodeURIComponent(paths.join(","))}`);
  if (!res.ok) await bridgeError(res, "无法读取文件。");
  const body = (await res.json()) as { files?: FileContent[] };
  return body.files ?? [];
}

/** Controlled single-file write (editor saves, chat attachments). */
export async function writeWorkspaceFile(handle: AgentHandle, path: string, data: Buffer): Promise<void> {
  const utf8 = data.toString("utf8");
  const isUtf8 = Buffer.from(utf8, "utf8").equals(data);
  const res = await bridgeFetch(handle, "/v1/file/write", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path,
      encoding: isUtf8 ? "utf-8" : "base64",
      contents: isUtf8 ? utf8 : data.toString("base64"),
    }),
  });
  if (!res.ok) await bridgeError(res, "无法写入文件。");
}

/** Initialise an empty workspace from a tar.gz scaffold. */
export async function uploadTemplate(handle: AgentHandle, tarball: Buffer): Promise<void> {
  const res = await bridgeFetch(handle, "/v1/template", {
    method: "POST",
    headers: { "Content-Type": "application/gzip" },
    body: new Uint8Array(tarball),
  });
  if (!res.ok) await bridgeError(res, "无法初始化工作区模板。");
}

// --- Pi session listing (on the workspace PVC) --------------------------------
//
// Pi persists sessions under .pi/agent/sessions/ on the workspace volume. The
// bridge serves them through a dedicated /v1/sessions endpoint (the generic
// file endpoints exclude .pi — it holds agent credentials), and verifies each
// session file's recorded cwd belongs to this workspace before listing it.

export type WorkspaceSession = { id: string; startedAt: string; summary?: string };
export type SessionTranscriptMessage = { role: "user" | "assistant"; text: string };

/** List this workspace's persisted Pi sessions, newest first (cwd-verified by
 * the bridge). Returns [] when the volume has no sessions yet. */
export async function listWorkspaceSessions(handle: AgentHandle, signal?: AbortSignal): Promise<WorkspaceSession[]> {
  const res = await bridgeFetch(handle, "/v1/sessions", { signal });
  if (!res.ok) await bridgeError(res, "无法读取会话列表。");
  const body = (await res.json()) as { sessions?: WorkspaceSession[] };
  return body.sessions ?? [];
}

/** Read one session's user/assistant transcript (cwd-verified by the bridge;
 * a foreign or missing session returns null). */
export async function fetchSessionMessages(handle: AgentHandle, sessionId: string): Promise<SessionTranscriptMessage[] | null> {
  const res = await bridgeFetch(handle, `/v1/sessions/${encodeURIComponent(sessionId)}`);
  if (res.status === 404) return null;
  if (!res.ok) await bridgeError(res, "无法读取会话内容。");
  const body = (await res.json()) as { messages?: SessionTranscriptMessage[] };
  return body.messages ?? [];
}

// --- Longhorn volume usage ---------------------------------------------------
//
// The workspace's real disk usage lives on the agent pod's Longhorn PVC. The
// operator names the PVC after the PiWorker CR:
//   "pww-" + sha256(workspaceId).hex.slice(0, 56)
// (mirrors the operator's workspaceClaimName derivation). The backing Longhorn
// volume does NOT share that name — dynamic provisioning names it "pvc-<uuid>"
// after the PV — so usage lookup goes PVC (agents ns) → spec.volumeName (the
// PV name) → longhorn.io/v1beta2 Volume (longhorn-system). Read
// status.actualSize (block-layer sparse allocation, not du) and spec.size.

const LONGHORN_GROUP = "longhorn.io";
const LONGHORN_VERSION = "v1beta2";
const LONGHORN_PLURAL = "volumes";
const LONGHORN_NAMESPACE = process.env.LONGHORN_NAMESPACE ?? "longhorn-system";

export function longhornWorkspaceVolumeName(workspaceId: string): string {
  const digest = createHash("sha256").update(workspaceId).digest("hex");
  return `pww-${digest.slice(0, 56)}`;
}

/** Disk usage of the workspace's Longhorn volume: actual bytes used
 * (status.actualSize, block-layer sparse allocation — not du) and the
 * provisioned capacity (spec.size, the hard ENOSPC limit). Fields are null
 * when the volume or its size is not yet reported — the UI shows "unknown". */
export async function longhornWorkspaceUsage(workspaceId: string): Promise<{ usedBytes: number | null; capacityBytes: number | null }> {
  const unknown = { usedBytes: null, capacityBytes: null };
  const { custom, core } = apis();
  let pvName: string | undefined;
  try {
    const pvc = await core.readNamespacedPersistentVolumeClaim(longhornWorkspaceVolumeName(workspaceId), NAMESPACE);
    pvName = (pvc.body as { spec?: { volumeName?: string } }).spec?.volumeName;
  } catch (err) {
    if (isNotFound(err)) return unknown; // volume not provisioned yet
    throw err;
  }
  if (!pvName) return unknown; // claim exists but not yet bound
  try {
    const res = await custom.getNamespacedCustomObject(
      LONGHORN_GROUP, LONGHORN_VERSION, LONGHORN_NAMESPACE, LONGHORN_PLURAL, pvName,
    );
    const body = res.body as { spec?: { size?: string | number }; status?: { actualSize?: string | number } };
    const used = Number(body.status?.actualSize);
    const capacity = Number(body.spec?.size);
    return {
      usedBytes: Number.isFinite(used) && used >= 0 ? used : null,
      capacityBytes: Number.isFinite(capacity) && capacity > 0 ? capacity : null,
    };
  } catch (err) {
    if (isNotFound(err)) return unknown;
    throw err;
  }
}

async function safeGet(custom: k8s.CustomObjectsApi, workspaceId: string): Promise<PiWorker | null> {  try {
    const res = await custom.getNamespacedCustomObject(GROUP, VERSION, NAMESPACE, PLURAL, workspaceId);
    return res.body as PiWorker;
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

export function assertManagedPiWorker(pw: PiWorker): void {
  if (pw.metadata?.labels?.["app.kubernetes.io/managed-by"] !== "webcontainer") {
    throw new K8sClientError("BAD_CONFIG", "The PiWorker is not managed by this application.");
  }
}

function assertDnsLabel(value: string, field: string): void {
  if (value.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value)) {
    throw new K8sClientError("BAD_CONFIG", `${field} must be a DNS label.`);
  }
}

function isReady(pw: PiWorker): boolean {
  const conds = pw.status?.conditions ?? [];
  return conds.some((c) => c.type === "Ready" && c.status === "True");
}

async function readSecret(core: k8s.CoreV1Api, name: string, key: string): Promise<string> {
  const res = await core.readNamespacedSecret(name, NAMESPACE);
  const data = (res.body as { data?: Record<string, string> }).data ?? {};
  const b64 = data[key];
  if (!b64) throw new K8sClientError("K8S", `Secret ${name} has no key ${key}`);
  return Buffer.from(b64, "base64").toString("utf8").trim();
}

// --- error helpers ---

function isNotFound(err: unknown): boolean {
  return hasCode(err, 404);
}
function isAlreadyExists(err: unknown): boolean {
  return hasCode(err, 409);
}
// The k8s client throws HttpError with a numeric `.response.statusCode`, or an
// object with `.code` for some paths. Normalize both.
function hasCode(err: unknown, status: number): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { statusCode?: number; response?: { statusCode?: number }; code?: number };
  return e.statusCode === status || e.response?.statusCode === status || e.code === status;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
