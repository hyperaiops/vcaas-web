// Local-dev kubectl port-forward manager (server-only).
//
// A locally-run Next.js cannot reach the PiWorker's ClusterIP Service, so when
// PI_BRIDGE_URL_OVERRIDE is set every agent RPC and file request goes through
// a local port-forward instead. This module owns that forward as a child
// process of the dev server: ensurePiWorker (re)creates it once the
// workspace's PiWorker reports Ready, it switches when the Service name
// changes (CR rebuilt, another workspace opened), and it is killed when the
// workspace is deleted or the dev server exits — no manual
// `kubectl port-forward svc/<piworker-service> 8080:8080` needed.
//
// The override is a single global address (e.g. ws://localhost:8080), so the
// forward is exclusive: the most recently ensured workspace wins and the
// previous forward is killed.

import "server-only";
import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";

const NAMESPACE = process.env.PI_NAMESPACE ?? "default";
const OVERRIDE = process.env.PI_BRIDGE_URL_OVERRIDE ?? "";

const READY_TIMEOUT_MS = 15_000;
const KILL_TIMEOUT_MS = 5_000;

export class PortForwardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PortForwardError";
  }
}

type ForwardTarget = { host: string; port: number };

function parseOverride(raw: string): ForwardTarget | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const port = url.port ? Number(url.port) : 8080;
  if (!url.hostname || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host: url.hostname, port };
}

const TARGET = parseOverride(OVERRIDE);
if (OVERRIDE && !TARGET) {
  console.warn(`[port-forward] PI_BRIDGE_URL_OVERRIDE "${OVERRIDE}" is not a valid URL; automatic port-forward is disabled.`);
}

type ActiveForward = { child: ChildProcess; workspaceId: string; serviceName: string };
let active: ActiveForward | null = null;

// Best-effort cleanup when the dev server exits; an orphaned kubectl would
// hold the port and trip the in-use check on the next start.
process.once("exit", () => {
  const child = active?.child;
  if (child && child.exitCode === null) child.kill("SIGTERM");
});

// Serialize ensure/release: tree polling and agent connect can call
// ensurePiWorker concurrently, and a kill+respawn must not interleave.
let queue: Promise<void> = Promise.resolve();
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.then(() => undefined, () => undefined);
  return run;
}

/** True only while this process owns a live forward for the given workspace
 * and Service. Used by the short-lived handle cache: after a release, a module
 * reload, or kubectl exiting, a cached handle must not bypass re-establishment. */
export function isBridgeForwardActive(workspaceId: string, serviceName: string): boolean {
  return !!active && active.workspaceId === workspaceId && active.serviceName === serviceName &&
    active.child.exitCode === null && !active.child.killed;
}

/** Ensure a live forward to the workspace's Service (no-op unless the
 * override is configured). Idempotent while the Service name is unchanged;
 * kills any previous forward when it changes. Throws PortForwardError when
 * kubectl is missing, the port is taken by another process, or the forward
 * never becomes ready — callers retry/report through the existing paths. */
export async function ensureBridgeForward(workspaceId: string, serviceName: string): Promise<void> {
  if (!TARGET) return;
  return enqueue(async () => {
    if (active && active.serviceName === serviceName && active.child.exitCode === null && !active.child.killed) {
      return; // fast path: repeated ensurePiWorker calls while polling the tree
    }
    await killActive();
    await assertPortFree();
    active = { child: await spawnForward(serviceName), workspaceId, serviceName };
  });
}

/** Kill the forward owned by this workspace (no-op when another workspace
 * took over the port). Called from deletePiWorker. */
export async function releaseBridgeForward(workspaceId: string): Promise<void> {
  if (!TARGET) return;
  return enqueue(async () => {
    if (active?.workspaceId !== workspaceId) return;
    await killActive();
  });
}

async function spawnForward(serviceName: string): Promise<ChildProcess> {
  const { host, port } = TARGET!;
  const args = ["-n", NAMESPACE, "port-forward", `svc/${serviceName}`, `${port}:8080`, "--address", host];
  const child = spawn("kubectl", args, { stdio: ["ignore", "pipe", "pipe"] });
  let readySeen = false;
  let stderrTail = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-2000);
  });
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new PortForwardError(`kubectl port-forward to svc/${serviceName} did not become ready within ${READY_TIMEOUT_MS / 1000}s. ${stderrTail.trim()}`));
    }, READY_TIMEOUT_MS);
    // kubectl prints "Forwarding from 127.0.0.1:8080 -> 8080" once bound.
    child.stdout.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("Forwarding from")) {
        readySeen = true;
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(new PortForwardError(`Failed to start kubectl port-forward (is kubectl on PATH?): ${err.message}`));
    });
    child.once("exit", (code) => {
      if (!readySeen) {
        clearTimeout(timer);
        reject(new PortForwardError(`kubectl port-forward to svc/${serviceName} exited (${code ?? "signal"}) before becoming ready. ${stderrTail.trim()}`));
      }
    });
  });
  try {
    await ready;
  } catch (err) {
    child.kill("SIGTERM");
    throw err;
  }
  // A later unexpected exit just clears the singleton; the next ensure()
  // rebuilds the forward.
  child.once("exit", () => {
    if (active?.child === child) active = null;
  });
  return child;
}

async function killActive(): Promise<void> {
  const current = active;
  active = null;
  if (!current) return;
  const { child } = current;
  if (child.exitCode !== null || child.killed) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, KILL_TIMEOUT_MS);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

async function assertPortFree(): Promise<void> {
  const { host, port } = TARGET!;
  const occupied = await new Promise<boolean>((resolve) => {
    const socket = net.connect({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
  });
  if (occupied) {
    throw new PortForwardError(
      `${host}:${port} is already in use. A leftover port-forward may still be running — kill it (e.g. \`pkill -f "kubectl port-forward"\`) and retry.`,
    );
  }
}
