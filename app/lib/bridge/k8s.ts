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
// endpoints use this base instead of the in-cluster ClusterIP Service. Point it
// at a `kubectl port-forward svc/<piworker-service> 8080:8080` so a locally-run
// Next.js can reach a PiWorker running in the cluster,
// e.g. PI_BRIDGE_URL_OVERRIDE=ws://localhost:8080. Path suffix (/v1/rpc) is
// appended by the consumers; the scheme may be ws:// or http://.
const BRIDGE_URL_OVERRIDE = process.env.PI_BRIDGE_URL_OVERRIDE ?? "";

export type AgentHandle = {
  endpoint: string; // selected ws:// Service or public wss:// endpoint
  token: string; // bearer token for the bridge /v1/rpc
};

class K8sClientError extends Error {
  code: "BAD_CONFIG" | "UNKNOWN_WORKSPACE" | "RECONCILE_TIMEOUT" | "K8S";
  constructor(code: K8sClientError["code"], message: string) {
    super(message);
    this.code = code;
    this.name = "K8sClientError";
  }
}

export { K8sClientError };

// Lazy singleton: built once per server process. `loadFromDefault` reads disk.
let _customApi: k8s.CustomObjectsApi | null = null;
let _coreApi: k8s.CoreV1Api | null = null;

function apis(): { custom: k8s.CustomObjectsApi; core: k8s.CoreV1Api } {
  if (!_customApi || !_coreApi) {
    const kc = new k8s.KubeConfig();
    kc.loadFromDefault(); // in-cluster when mounted in a pod; kubeconfig in dev.
    _customApi = kc.makeApiClient(k8s.CustomObjectsApi);
    _coreApi = kc.makeApiClient(k8s.CoreV1Api);
  }
  return { custom: _customApi!, core: _coreApi! };
}

type Condition = { type: string; status: string };
type PiWorkerStatus = {
  endpoint?: string;
  serviceName?: string;
  host?: string;
  bearerTokenSecretRef?: { name: string; key: string };
  conditions?: Condition[];
};
type PiWorker = {
  metadata?: { name?: string; namespace?: string; labels?: Record<string, string>; deletionTimestamp?: string };
  status?: PiWorkerStatus;
};

/** Ensure a Ready PiWorker exists for the workspace; return its endpoint + token. */
export async function ensurePiWorker(workspaceId: string, signal?: AbortSignal): Promise<AgentHandle> {
  signal?.throwIfAborted();
  if (!isValidWorkspaceId(workspaceId)) {
    throw new K8sClientError("BAD_CONFIG", `Invalid workspace id: ${workspaceId}`);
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
    if (pw && isReady(pw) && endpoint && pw.status?.bearerTokenSecretRef?.name) break;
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
  // locally-run server can reach the cluster-hosted PiWorker.
  const finalEndpoint = BRIDGE_URL_OVERRIDE
    ? `${BRIDGE_URL_OVERRIDE.replace(/\/+$/, "")}/v1/rpc`
    : endpoint!;
  return { endpoint: finalEndpoint, token };
}

/** Delete the workspace's PiWorker (idempotent). The operator garbage-collects
 * the child resources, including the controller-owned LiteLLM key Secret. */
export async function deletePiWorker(workspaceId: string): Promise<void> {
  if (!isValidWorkspaceId(workspaceId)) return;
  const { custom } = apis();
  const worker = await safeGet(custom, workspaceId);
  if (!worker) return;
  assertManagedPiWorker(worker);
  try {
    await custom.deleteNamespacedCustomObject(GROUP, VERSION, NAMESPACE, PLURAL, workspaceId);
  } catch (err) {
    if (!isNotFound(err)) throw err; // already gone is fine
  }
  await waitForAbsence(custom, workspaceId);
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

// --- Longhorn volume usage ---------------------------------------------------
//
// The workspace's real disk usage lives on the agent pod's Longhorn PVC. The
// operator names the backing Longhorn volume after the PiWorker CR:
//   "pww-" + sha256(workspaceId).hex.slice(0, 56)
// (mirrors the operator's workspaceClaimName derivation). Read
// status.actualSize from the longhorn.io/v1beta2 Volume CR.

const LONGHORN_GROUP = "longhorn.io";
const LONGHORN_VERSION = "v1beta2";
const LONGHORN_PLURAL = "volumes";
const LONGHORN_NAMESPACE = process.env.LONGHORN_NAMESPACE ?? "longhorn-system";

export function longhornWorkspaceVolumeName(workspaceId: string): string {
  const digest = createHash("sha256").update(workspaceId).digest("hex");
  return `pww-${digest.slice(0, 56)}`;
}

/** Actual bytes used by the workspace's Longhorn volume, or null when the
 * volume (or its size) is not yet reported — the UI shows "unknown". */
export async function longhornWorkspaceUsage(workspaceId: string): Promise<number | null> {
  const { custom } = apis();
  try {
    const res = await custom.getNamespacedCustomObject(
      LONGHORN_GROUP, LONGHORN_VERSION, LONGHORN_NAMESPACE, LONGHORN_PLURAL,
      longhornWorkspaceVolumeName(workspaceId),
    );
    const status = (res.body as { status?: { actualSize?: string | number } }).status;
    const size = Number(status?.actualSize);
    return Number.isFinite(size) && size >= 0 ? size : null;
  } catch (err) {
    if (isNotFound(err)) return null;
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
