// Single-process workspace lifecycle. Leases are registered before any agent
// operation; shutdown fences the generation synchronously, then drains it before
// teardown. The agent always runs as the workspace's PiWorker, reached over a
// WebSocket to its Service.
import "server-only";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { ensurePiWorker, deletePiWorker, listWorkspaceSessions, fetchSessionMessages, invalidateAgentHandle, K8sClientError } from "@/app/lib/bridge/k8s";
import { BridgeLifecycleError } from "@/app/lib/bridge/runtime";
import { parseTranscriptMessages, type TranscriptMessage } from "@/app/lib/bridge/transcript";
import { sessionIdFromState, summarizeSessionPrompt } from "@/app/lib/bridge/session-metadata";
import { activityDetail, activityInput, activityName, limitActivityDetails, type Activity, type ActivityInput } from "@/app/lib/bridge/activity";
import { getWorkspace, touchWorkspaceAgentActivity, listAgentSessionSummaries, recordAgentSessionPrompt } from "@/app/lib/db";
import { isValidWorkspaceId } from "@/app/lib/workspace/types";

export { BridgeLifecycleError };

// Grace period between the last lease release and PiWorker teardown. Five
// minutes survives refreshes and short tab switches without leaving idle pods
// for long. The independent 10-minute auto-resume window controls history, not
// whether the compute instance is kept alive.
const GRACE_MS = 300_000;
const FRESH_MS = 300_000;
const TOMBSTONE_MS = 900_000; // exceeds the full accepted issuedAt window, including skew
const CAPACITY = 10_000;
const CONNECT_MS = Number(process.env.PI_WS_CONNECT_TIMEOUT_MS ?? "180000");
const RECONNECT_MS = 30_000;
const WS_PING_MS = 20_000;
// Reopening a workspace within this window resumes the most recent Pi session
// (--continue); outside it a fresh session starts and old sessions stay
// resumable from the menu.
const AUTO_RESUME_WINDOW_MS = 10 * 60_000;
export type AgentConnect = { endpoint: string; token: string; sessionParam?: string };
export type AgentLease = { clientId: string; issuedAt: number };

type Transport = { kind: "ws"; socket: WebSocket };

type Subscriber = { send: (frame: string) => void; onRelease?: () => void };
type Lease = { issuedAt: number; released: boolean; expires: number; subscribers: Set<Subscriber>; timer?: ReturnType<typeof setTimeout>; lastSeen: number; discardedTurns?: Set<string>; interruptedOnEntry?: true };
type TurnPhase = "running" | "retrying" | "compacting" | "stopping" | "uncertain" | "interrupted" | "done" | "stopped" | "failed";
type Turn = {
  id: string; clientId: string; promptId: string; promptText: string; revision: string; phase: TurnPhase; text: string; activities: Activity[];
  activityIds: Map<string, string>; detailPending: Set<string>; detailAttempts: Map<string, string>;
  detailQueued: Map<string, { input: ActivityInput; signature: string; transport: Transport | null }>;
  detailCandidates: Map<string, Pick<Activity, "detail" | "metrics">>;
  activityOverflow: boolean; truncated: boolean; sent: boolean; accepted: boolean; started: boolean; settled: boolean;
  cancelRequested: boolean; aborted: boolean; failed: boolean; pendingAborts: Set<string>; epoch: number; abortEpoch: number;
  timer?: ReturnType<typeof setTimeout>;
};
type PendingRpc = { command: string; resolve: (data: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
type Generation = {
  controller: AbortController; connecting: Promise<AgentConnect> | null; transport: Transport | null;
  stage: "provisioning" | "connecting" | "resuming" | "ready" | "disconnected";
  handle: AgentConnect | null; busy: boolean; turn: Turn | null; sequence: number;
  revision: string; revisionReason: "initial" | "session" | "transport"; switching: boolean; switchUncertain: boolean;
  cancelled: Map<string, number>; completed: Map<string, Turn>; recent: Map<string, number>;
  pendingRpc: Map<string, PendingRpc>;
  // The current persisted session UUID, or "new" until a fresh session saves.
  sessionChoice: string;
  // Pi knows its session ID before the first prompt saves it to disk.
  rpcSessionId?: string;
  // Report explicit/automatic restores independently of the current session ID.
  resumeSessionId?: string;
  // Accepted prompt ids already summarized for the current session. Reconnects
  // reuse the generation, so a retry never overwrites the first-prompt summary.
  summarizedPrompts: Set<string>;
};
type Workspace = { id: string; leases: Map<string, Lease>; generation: Generation | null; cleanup: Promise<void> | null; dirty: boolean; fenced: boolean; retry?: ReturnType<typeof setTimeout>; idleTimer?: ReturnType<typeof setTimeout> };
const workspaces = new Map<string, Workspace>();

/** Any browser request for this workspace is a liveness heartbeat: the preview
 * polls the tree while the page is open, so network loss naturally stops it.
 * No inference from a half-open SSE socket is needed. */
export function touchWorkspaceActivity(id: string, clientId?: string): void {
  const w = workspaces.get(id);
  if (!w) return;
  const now = Date.now();
  for (const [key, lease] of w.leases) {
    if ((!clientId || key === clientId) && !lease.released) lease.lastSeen = now;
  }
}

// Watchdog for half-open connections: /stop may never arrive and an SSE abort
// may be delayed by TCP for hours, but browser heartbeats stop immediately on
// network loss. Force cleanup independently of new requests. The extra grace
// lets an idle-but-live page finish its next poll before we tear it down.
const ACTIVITY_TIMEOUT_MS = GRACE_MS + 60_000;
const ACTIVITY_SWEEP_MS = 30_000;
const watchdog = setInterval(() => {
  const now = Date.now();
  for (const [id, w] of workspaces) {
    if (w.fenced || w.dirty || w.cleanup) continue;
    const leases = [...w.leases.values()];
    if (!leases.some((l) => !l.released)) continue;
    if (leases.some((l) => !l.released && now - l.lastSeen < ACTIVITY_TIMEOUT_MS)) continue;
    for (const lease of leases) release(w, lease);
    void shutdown(id, w).catch((err) => {
      console.error(`[agent:${id}] activity watchdog shutdown failed`, err);
    });
  }
}, ACTIVITY_SWEEP_MS);
watchdog.unref?.();

function error(status: number, code: string, message: string): never { throw new BridgeLifecycleError(status, code, message); }
function sweep() {
  const now = Date.now();
  for (const [id, w] of workspaces) {
    for (const [key, l] of w.leases) if (l.released && l.expires <= now) w.leases.delete(key);
    if (!w.fenced && !w.dirty && !w.cleanup && !w.generation && !w.leases.size) workspaces.delete(id);
  }
}
function workspace(id: string) {
  sweep();
  let w = workspaces.get(id);
  if (!w) {
    if (workspaces.size >= CAPACITY) error(503, "LEASE_CAPACITY", "Lifecycle capacity reached; retry later");
    w = { id, leases: new Map(), generation: null, cleanup: null, dirty: false, fenced: false };
    workspaces.set(id, w);
  }
  return w;
}
function validate(input: AgentLease) {
  if (!input || typeof input.clientId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.clientId) || !Number.isSafeInteger(input.issuedAt)) error(400, "BAD_LEASE", "Expected UUID clientId and integer issuedAt");
}
function fresh(input: AgentLease) {
  if (Math.abs(Date.now() - input.issuedAt) > FRESH_MS) error(410, "LEASE_EXPIRED", "Lease issuance is outside the freshness window");
}
function live(w: Workspace, id: string): Lease {
  const l = w.leases.get(id);
  if (!l || l.released || w.fenced) error(410, "LEASE_RELEASED", "Lease is no longer active");
  return l;
}
function current(w: Workspace, g: Generation) { return w.generation === g && !g.controller.signal.aborted && !w.fenced; }
function check(w: Workspace, g: Generation) { if (!current(w, g)) error(410, "LEASE_RELEASED", "Agent generation was released"); }
function arm(id: string, w: Workspace, clientId: string, l: Lease) {
  if (l.timer || l.released || l.subscribers.size) return;
  l.timer = setTimeout(() => {
    l.timer = undefined;
    if (workspaces.get(id) !== w || l.released || l.subscribers.size) return;
    release(w, l);
    if (![...w.leases.values()].some(x => !x.released)) void shutdown(id, w).catch(() => {});
  }, GRACE_MS);
  l.timer.unref?.();
}
function release(w: Workspace, l: Lease) {
  if (l.released) return;
  l.released = true; l.expires = Date.now() + TOMBSTONE_MS;
  l.discardedTurns = undefined;
  if (l.timer) clearTimeout(l.timer);
  l.timer = undefined;
  const subscribers = [...l.subscribers];
  l.subscribers.clear();
  for (const subscriber of subscribers) {
    try { subscriber.onRelease?.(); } catch { /* Notify the remaining subscribers. */ }
  }
}
function hasLiveLease(w: Workspace): boolean {
  return [...w.leases.values()].some((lease) => !lease.released);
}
function clearIdleTimer(w: Workspace) {
  if (w.idleTimer) clearTimeout(w.idleTimer);
  w.idleTimer = undefined;
}
function armIdleShutdown(id: string, w: Workspace) {
  if (!w.generation || w.idleTimer || hasLiveLease(w)) return;
  w.idleTimer = setTimeout(() => {
    w.idleTimer = undefined;
    if (workspaces.get(id) === w && !hasLiveLease(w)) void shutdown(id, w).catch(() => {});
  }, GRACE_MS);
  w.idleTimer.unref?.();
}
function teardownTransport(t: Transport | null): Promise<void> {
  if (!t) return Promise.resolve();
  t.socket.close();
  return Promise.resolve();
}
async function teardown(id: string): Promise<void> {
  await deletePiWorker(id);
}
function shutdown(id: string, w: Workspace): Promise<void> {
  clearIdleTimer(w);
  if (w.cleanup) return w.cleanup;
  if (w.retry) { clearTimeout(w.retry); w.retry = undefined; }
  const g = w.generation;
  w.generation = null; w.dirty = true;
  if (g) {
    g.controller.abort();
    rejectPendingRpc(g);
    if (g.turn) clearTurnTimer(g.turn);
    g.busy = false;
  }
  const operation = (async () => {
    await g?.connecting?.catch(() => {});
    await teardownTransport(g?.transport ?? null);
    await teardown(id);
    w.dirty = false;
  })();
  w.cleanup = operation;
  void operation.then(() => {
    if (w.cleanup === operation) w.cleanup = null;
  }, () => {
    if (w.cleanup === operation) w.cleanup = null;
    console.error(`[agent:${id}] cleanup failed; retrying in 5 seconds`);
    if (!w.retry) {
      w.retry = setTimeout(() => { w.retry = undefined; void shutdown(id, w).catch(() => {}); }, 5000);
      w.retry.unref?.();
    }
  });
  return operation;
}
export async function ensureAgentSession(id: string, input: AgentLease, { existingOnly = false, recoveringTurnId }: { existingOnly?: boolean; recoveringTurnId?: string } = {}) {
  validate(input);
  const w = workspace(id);
  let l = w.leases.get(input.clientId);
  if (l?.released || w.fenced) error(410, "LEASE_RELEASED", "Lease was released");
  if (l && l.issuedAt !== input.issuedAt) error(400, "BAD_LEASE", "Lease issuance cannot change");
  if (!l) {
    fresh(input);
    if (w.dirty && !w.cleanup) error(503, "CLEANUP_PENDING", "Agent cleanup must succeed before starting");
    if (w.leases.size >= CAPACITY) error(503, "LEASE_CAPACITY", "Lease capacity reached; retry later");
    l = { issuedAt: input.issuedAt, released: false, expires: 0, subscribers: new Set(), lastSeen: Date.now() };
    w.leases.set(input.clientId, l);
  }
  // Register first so a stop arriving while deletion drains can tombstone this
  // acquisition. Never publish a new generation across the cleanup boundary.
  if (w.cleanup) {
    try { await w.cleanup; }
    catch {
      release(w, l);
      error(503, "CLEANUP_PENDING", "Agent cleanup must succeed before starting");
    }
  }
  live(w, input.clientId);
  if (w.dirty) { release(w, l); error(503, "CLEANUP_PENDING", "Agent cleanup must succeed before starting"); }
  clearIdleTimer(w);
  if (!w.generation) w.generation = { controller: new AbortController(), connecting: null, transport: null, stage: "provisioning", handle: null, busy: false, turn: null, sequence: 0, revision: randomUUID(), revisionReason: "initial", switching: false, switchUncertain: false, cancelled: new Map(), completed: new Map(), recent: new Map(), pendingRpc: new Map(), sessionChoice: "", summarizedPrompts: new Set() };
  try {
    const g = w.generation;
    if (recoveringTurnId && !discardTurnId(l, recoveringTurnId)) {
      release(w, l);
      armIdleShutdown(id, w);
      error(410, "LEASE_EXPIRED", "Open a new lease to recover the agent");
    }
    const turn = g.busy ? g.turn : null;
    const owner = turn ? w.leases.get(turn.clientId) : undefined;
    const recoveringOwnTurn = turn?.clientId === input.clientId && turn.id === recoveringTurnId;
    const abandonedTurn = !!turn && turn.clientId !== input.clientId && (!owner || owner.released || !owner.subscribers.size);
    const resetting = recoveringOwnTurn || abandonedTurn;
    if (turn && resetting) {
      if (abandonedTurn) {
        l.interruptedOnEntry = true;
        if (owner) release(w, owner);
      }
      clearTurnTimer(turn);
      resetTransport(w, g);
    }
    const staleTransport = await checkIdleTransport(w, g);
    live(w, input.clientId); check(w, g);
    const warmRecovery = g.handle !== null && (resetting || staleTransport);
    await connect(id, w, g, existingOnly || warmRecovery).catch((err) => {
      // An intentional start may have joined an attach-only attempt that was
      // already in flight. Only the intentional start may provision on miss.
      if (existingOnly || !(err instanceof BridgeLifecycleError) || err.code !== "WORKER_OFF") throw err;
      live(w, input.clientId);
      return connect(id, w, g);
    });
    live(w, input.clientId);
    l.lastSeen = Date.now();
    arm(id, w, input.clientId, l);
    return { interruptedOnEntry: l.interruptedOnEntry === true };
  } catch (err) {
    if (!l.released) arm(id, w, input.clientId, l);
    throw err;
  }
}
export async function releaseAgentLease(id: string, input: AgentLease, keepWarm = false): Promise<void> {
  validate(input);
  const w = workspace(id);
  let l = w.leases.get(input.clientId);
  if (l && l.issuedAt !== input.issuedAt) error(400, "BAD_LEASE", "Lease issuance cannot change");
  if (!l) {
    fresh(input);
    if (w.leases.size >= CAPACITY) error(503, "LEASE_CAPACITY", "Lease capacity reached; retry later");
    l = { issuedAt: input.issuedAt, released: false, expires: 0, subscribers: new Set(), lastSeen: Date.now() };
    w.leases.set(input.clientId, l);
  }
  const wasReleased = l.released;
  release(w, l);
  if (keepWarm) {
    if (!wasReleased) recoverDepartedTurn(id, w, input.clientId);
    armIdleShutdown(id, w);
  } else if (!hasLiveLease(w)) await shutdown(id, w);
}
export async function forceShutdown(id: string): Promise<void> {
  const w = workspace(id); w.fenced = true;
  for (const l of w.leases.values()) release(w, l);
  await shutdown(id, w);
}
function snapshot(g: Generation, clientId: string): string {
  const t = g.turn?.clientId === clientId ? g.turn : g.completed.get(clientId);
  return JSON.stringify({
    type: "turn_snapshot", version: 1, sequence: g.sequence, busy: g.busy,
    revision: g.revision, revisionReason: g.revisionReason, switching: g.switching, uncertain: g.switchUncertain,
    stage: g.stage,
    otherTurnLatest: !!g.turn && g.turn.clientId !== clientId,
    ...(t ? { turn: { id: t.id, text: t.text, phase: t.phase, activities: t.activities, truncated: t.truncated } } : {}),
  });
}
function setGenerationStage(w: Workspace, g: Generation, stage: Generation["stage"]) {
  if (g.stage === stage) return;
  g.stage = stage;
  publishSnapshot(w, g);
}

function publishSnapshot(w: Workspace, g: Generation) {
  g.sequence++;
  for (const [clientId, lease] of w.leases) {
    if (!lease.released) for (const subscriber of lease.subscribers) subscriber.send(snapshot(g, clientId));
  }
}
function publishTurn(w: Workspace, g: Generation, t: Turn, event: object) {
  if (g.turn !== t) return;
  const frame = JSON.stringify({ type: "turn_event", version: 1, sequence: ++g.sequence, turnId: t.id, event });
  const lease = w.leases.get(t.clientId);
  if (lease && !lease.released) for (const subscriber of lease.subscribers) subscriber.send(frame);
}
function setPhase(w: Workspace, g: Generation, t: Turn, phase: TurnPhase) {
  if (g.turn !== t || t.phase === phase) return;
  t.phase = phase;
  publishTurn(w, g, t, { kind: "phase", phase });
}
function clearTurnTimer(t: Turn) {
  if (t.timer) clearTimeout(t.timer);
  t.timer = undefined;
}
function markUncertain(w: Workspace, g: Generation, t: Turn) {
  if (g.turn !== t || !g.busy) return;
  clearTurnTimer(t);
  setPhase(w, g, t, "uncertain");
}
function watchTurn(w: Workspace, g: Generation, t: Turn) {
  clearTurnTimer(t);
  t.timer = setTimeout(() => markUncertain(w, g, t), 30_000);
  t.timer.unref?.();
}
function rememberTurn(g: Generation, t: Turn) {
  g.completed.delete(t.clientId);
  g.completed.set(t.clientId, t);
  if (g.completed.size > 8) g.completed.delete(g.completed.keys().next().value!);
  for (const [key, expiry] of g.recent) if (expiry <= Date.now()) g.recent.delete(key);
  g.recent.set(`${t.clientId}:${t.id}`, Date.now() + TOMBSTONE_MS);
  if (g.recent.size > 256) g.recent.delete(g.recent.keys().next().value!);
}
function finishTurn(w: Workspace, g: Generation, t: Turn) {
  if (g.turn !== t || !g.busy || !t.settled || t.pendingAborts.size) return;
  clearTurnTimer(t);
  t.phase = t.aborted ? "stopped" : t.failed ? "failed" : "done";
  t.activities = t.activities.map((activity) => activity.status === "running" ? { ...activity, status: "unknown" as const } : activity);
  g.busy = false;
  rememberTurn(g, t);
  publishSnapshot(w, g);
}
function sendFrame(w: Workspace, g: Generation, t: Turn, value: object) {
  const transport = g.transport;
  if (!transport) throw new BridgeLifecycleError(503, "AGENT_CLOSED", "Agent is not connected");
  transport.socket.send(JSON.stringify(value), err => {
    if (err && current(w, g) && g.transport === transport && g.turn === t) markUncertain(w, g, t);
  });
}
function requestAbort(w: Workspace, g: Generation, t: Turn) {
  if (!g.busy || g.turn !== t || t.settled || t.pendingAborts.size || !(t.accepted || t.started)) return;
  const id = `abort-${randomUUID()}`;
  t.abortEpoch = t.epoch;
  t.pendingAborts.add(id);
  try {
    sendFrame(w, g, t, { id, type: "abort" });
    watchTurn(w, g, t);
  } catch {
    t.pendingAborts.delete(id);
    markUncertain(w, g, t);
  }
}
function newTurn(clientId: string, turnId: string, promptText: string = "", revision: string = ""): Turn {
  return {
    id: turnId, clientId, promptId: `req-${randomUUID()}`, promptText, revision, phase: "running", text: "", activities: [],
    activityIds: new Map(), detailPending: new Set(), detailAttempts: new Map(), detailQueued: new Map(), detailCandidates: new Map(),
    activityOverflow: false, truncated: false, sent: false, accepted: false, started: false, settled: false,
    cancelRequested: false, aborted: false, failed: false, pendingAborts: new Set(), epoch: 0, abortEpoch: 0,
  };
}
export async function sendPrompt(id: string, clientId: string, message: string, turnId: string = randomUUID(), revision?: string): Promise<void> {
  const w = workspaces.get(id);
  if (!w) error(410, "LEASE_RELEASED", "Unknown lease");
  const lease = live(w, clientId);
  if (lease.discardedTurns?.has(turnId)) error(409, "TURN_INTERRUPTED", "Turn was discarded during reconnect");
  const g = w.generation;
  if (!g) error(410, "LEASE_RELEASED", "Agent was released");
  if (!isValidWorkspaceId(id)) error(400, "INVALID_WORKSPACE", "Invalid workspace id");
  if (g.turn?.id === turnId && g.turn.clientId === clientId) return;
  const recentKey = `${clientId}:${turnId}`;
  const recentExpiry = g.recent.get(recentKey);
  if (recentExpiry && recentExpiry > Date.now()) return;
  if (recentExpiry) g.recent.delete(recentKey);
  // Closing SSE abandons the page's ability to issue new work until it reattaches.
  if (!lease.subscribers.size) error(409, "AGENT_DISCONNECTED", "Page event stream is disconnected");
  if (g.busy || g.switching || g.switchUncertain || (revision && revision !== g.revision) || g.stage !== "ready" || !isConnected(g)) {
    error(409, "AGENT_BUSY", "Agent is busy, disconnected, or the session has changed");
  }
  const t = newTurn(clientId, turnId, message, g.revision);
  g.completed.delete(clientId);
  g.turn = t;
  g.busy = true;
  // Agent activity timestamp for the auto-resume window (best-effort; a missed
  // stamp only means the window may expire early, never a wrong resume).
  void touchWorkspaceAgentActivity(id).catch(() => {});
  publishSnapshot(w, g);
  const key = `${clientId}:${turnId}`;
  const expiry = g.cancelled.get(key);
  g.cancelled.delete(key);
  if (expiry && expiry > Date.now()) {
    t.cancelRequested = true; t.aborted = true; t.settled = true;
    finishTurn(w, g, t);
    return;
  }
  try {
    t.sent = true;
    sendFrame(w, g, t, { id: t.promptId, type: "prompt", message });
    watchTurn(w, g, t);
  } catch (err) {
    if (current(w, g) && g.turn === t && g.busy) {
      if (t.sent) markUncertain(w, g, t);
      else { t.failed = true; t.settled = true; finishTurn(w, g, t); }
    }
    throw err;
  }
}
export async function cancelTurn(id: string, clientId: string, turnId: string, _revision?: string): Promise<void> {
  const w = workspaces.get(id);
  if (!w) error(410, "LEASE_RELEASED", "Unknown lease");
  const lease = live(w, clientId);
  if (lease.discardedTurns?.has(turnId)) return;
  const g = w.generation;
  if (!g) error(410, "LEASE_RELEASED", "Agent was released");
  if (g.switching || g.switchUncertain) error(409, "AGENT_BUSY", "Agent session is changing");
  const t = g.turn;
  if (!t || t.id !== turnId) {
    if ((g.recent.get(`${clientId}:${turnId}`) ?? 0) > Date.now()) return;
    if (g.busy) error(409, "AGENT_BUSY", "Another request is active");
    for (const [key, expiry] of g.cancelled) if (expiry <= Date.now()) g.cancelled.delete(key);
    if (g.cancelled.size >= 256) error(503, "AGENT_CAPACITY", "Too many pending cancellation requests");
    g.cancelled.set(`${clientId}:${turnId}`, Date.now() + FRESH_MS);
    const stopped = newTurn(clientId, turnId);
    stopped.cancelRequested = true; stopped.aborted = true; stopped.settled = true; stopped.phase = "stopped";
    g.turn = stopped;
    rememberTurn(g, stopped);
    publishSnapshot(w, g);
    return;
  }
  if (t.clientId !== clientId) error(403, "TURN_NOT_OWNED", "The request belongs to another page");
  if (!g.busy) return;
  if (t.phase === "uncertain") error(503, "AGENT_STATE_UNKNOWN", "Agent state is unknown");
  if (t.cancelRequested) return;
  t.cancelRequested = true;
  setPhase(w, g, t, "stopping");
  if (!t.sent) { t.aborted = true; t.settled = true; finishTurn(w, g, t); return; }
  requestAbort(w, g, t);
}
function discardTurnId(lease: Lease, turnId: string): boolean {
  const discarded = lease.discardedTurns ??= new Set();
  if (discarded.has(turnId)) return true;
  if (discarded.size >= 256) return false;
  discarded.add(turnId);
  return true;
}

function recoverDepartedTurn(id: string, w: Workspace, clientId: string) {
  const g = w.generation;
  if (!g?.busy || g.turn?.clientId !== clientId || !current(w, g) ||
    ![...w.leases].some(([otherId, lease]) => otherId !== clientId && !lease.released)) return;
  // The replacement page may have started before the owner disconnected.
  const owner = w.leases.get(clientId);
  if (owner && !owner.released && !discardTurnId(owner, g.turn.id)) release(w, owner);
  clearTurnTimer(g.turn);
  resetTransport(w, g);
  void connect(id, w, g, true).catch(() => {});
}

function resetTransport(w: Workspace, g: Generation) {
  // An in-flight connect already owns the replacement socket. Keep the old
  // turn for its session hint, but ignore all traffic from its detached socket.
  if (g.connecting) return;
  const transport = g.transport;
  g.transport = null;
  setGenerationStage(w, g, "connecting");
  rejectPendingRpc(g);
  transport?.socket.terminate();
}

async function checkIdleTransport(w: Workspace, g: Generation): Promise<boolean> {
  const transport = g.transport;
  if (!transport || g.stage !== "ready" || g.busy || g.switching || g.connecting) return false;
  try {
    // WebSocket ping can still succeed when the Pi subprocess no longer answers.
    const state = await rpcCommand(w, g, { type: "get_state" }, 5_000);
    if (state && typeof state === "object") return false;
  } catch { /* Replace an unresponsive RPC process, not the PiWorker. */ }
  if (!current(w, g) || g.transport !== transport || g.busy || g.switching) return false;
  resetTransport(w, g);
  return true;
}

function rejectPendingRpc(g: Generation) {
  for (const pending of g.pendingRpc.values()) {
    clearTimeout(pending.timer);
    pending.reject(new BridgeLifecycleError(503, "AGENT_CLOSED", "Agent connection closed."));
  }
  g.pendingRpc.clear();
}

/** Keep retries tied to the accepted turn and session revision, not g.turn,
 * which may already belong to a newer prompt when a timer fires. */
async function recordAcceptedPrompt(w: Workspace, g: Generation, t: Turn, transport = g.transport, attempt = 0): Promise<void> {
  const valid = () => current(w, g) && !!transport && g.transport === transport && g.revision === t.revision && !g.switching && !g.switchUncertain;
  if (!t.promptText.trim() || !valid() || g.summarizedPrompts.has(t.promptId)) return;
  let retry = false;
  try {
    const state = await rpcCommand(w, g, { type: "get_state" });
    if (!valid()) return;
    const sessionId = sessionIdFromState(state);
    if (!sessionId) { retry = true; return; }
    g.rpcSessionId = sessionId;
    g.sessionChoice = sessionId;
    const data = await rpcCommand(w, g, { type: "get_messages" });
    if (!valid()) return;
    const messages = parseTranscriptMessages(data !== null && typeof data === "object" && "messages" in data ? data.messages : undefined);
    const firstPrompt = messages.find((message) => message.role === "user")?.text ?? t.promptText;
    await recordAgentSessionPrompt(w.id, sessionId, firstPrompt);
    if (!valid()) return;
    // A failed DB write must remain retryable.
    g.summarizedPrompts.add(t.promptId);
    publishSnapshot(w, g);
  } catch (err) {
    retry = true;
    console.warn(`[agent:${w.id}] failed to persist session summary`, err);
  } finally {
    if (retry && attempt < 10 && valid()) {
      const delay = Math.min(500 * 2 ** attempt, 10_000);
      setTimeout(() => { void recordAcceptedPrompt(w, g, t, transport, attempt + 1); }, delay).unref?.();
    }
  }
}

async function backfillSessionSummary(workspaceId: string, sessionId: string, messages: TranscriptMessage[], startedAt?: string): Promise<void> {
  const prompt = messages.find((message) => message.role === "user")?.text;
  if (!prompt) return;
  try {
    await recordAgentSessionPrompt(workspaceId, sessionId, prompt, { touchActivity: false, startedAt });
  } catch (err) {
    console.warn(`[agent:${workspaceId}] failed to backfill session summary`, err);
  }
}

export async function getCurrentTranscript(id: string, clientId: string) {
  const w = workspaces.get(id);
  if (!w) error(410, "LEASE_RELEASED", "Unknown lease");
  live(w, clientId);
  const g = w.generation;
  if (!g || !g.handle) error(410, "LEASE_RELEASED", "Agent was released");
  const [files, rows] = await Promise.all([
    listWorkspaceSessions(g.handle).catch(() => []),
    listAgentSessionSummaries(id).catch((err) => {
      console.warn(`[agent:${id}] failed to load session summaries`, err);
      return [];
    }),
  ]);
  const summaries = new Map(rows.map((row) => [row.sessionId.toLowerCase(), row.summary]));
  const sessions = files.map((file) => ({
    ...file, summary: summarizeSessionPrompt(summaries.get(file.id.toLowerCase())?.trim() || file.summary || ""),
  }));
  return {
    apiVersion: "v1",
    supported: true as const,
    revision: g.revision,
    active: sessionIdFromState({ sessionId: g.sessionChoice }),
    sessions,
    resumeSessionId: g.resumeSessionId ?? null,
  };
}

/** Transcript of one persisted session. The id must appear in the cwd-verified
 * listing, so a page can never read another workspace's history by guessing an
 * id (the bridge double-checks the file's cwd itself). */
export async function getSessionTranscript(id: string, clientId: string, sessionId: string) {
  const w = workspaces.get(id);
  if (!w) error(410, "LEASE_RELEASED", "Unknown lease");
  live(w, clientId);
  const g = w.generation;
  if (!g || !g.handle) error(410, "LEASE_RELEASED", "Agent was released");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
    error(400, "INVALID_SESSION_ID", "Invalid session id");
  }
  const revision = g.revision;
  const checkSession = () => {
    live(w, clientId); check(w, g);
    if (g.revision !== revision || g.switching || g.switchUncertain) error(409, "AGENT_BUSY", "Agent session is changing");
  };
  const sessions = await listWorkspaceSessions(g.handle);
  checkSession();
  const session = sessions.find((s) => s.id.toLowerCase() === sessionId.toLowerCase());
  if (!session) error(404, "SESSION_NOT_FOUND", "Session not found in this workspace");
  // The restored agent already holds the authoritative conversation. Read it
  // directly instead of depending on the bridge's version-specific JSONL parser.
  if (g.sessionChoice.toLowerCase() === sessionId.toLowerCase()) {
    const data = await rpcCommand(w, g, { type: "get_messages" });
    checkSession();
    const messages = parseTranscriptMessages(data !== null && typeof data === "object" && "messages" in data ? data.messages : undefined);
    void backfillSessionSummary(id, sessionId, messages, session.startedAt);
    return { apiVersion: "v1", sessionId, messages };
  }
  const messages = await fetchSessionMessages(g.handle, sessionId);
  checkSession();
  if (messages === null) error(404, "SESSION_NOT_FOUND", "Session not found in this workspace");
  void backfillSessionSummary(id, sessionId, messages, session.startedAt);
  return { apiVersion: "v1", sessionId, messages };
}

// Pi session files live at a deterministic path inside the pod — the same
// directory the bridge's /v1/sessions scans. switch_session takes that path.
function sessionFilePath(startedAt: string, sessionId: string): string {
  return `/workspace/.pi/agent/sessions/--workspace--/${startedAt}_${sessionId}.jsonl`;
}

export async function changeAgentSession(id: string, clientId: string, revision: string, action: "new" | "restore", sessionId?: string) {
  const w = workspaces.get(id);
  if (!w) error(410, "LEASE_RELEASED", "Unknown lease");
  live(w, clientId);
  const g = w.generation;
  if (!g) error(410, "LEASE_RELEASED", "Agent was released");
  const checkReady = () => {
    live(w, clientId); check(w, g);
    if (g.busy || g.switching || g.revision !== revision || g.stage !== "ready" || !isConnected(g)) {
      error(409, "AGENT_BUSY", "Agent is busy, disconnected, or the session has changed");
    }
  };
  checkReady();
  const nextChoice = action === "new" ? "new" : sessionId!;
  let command: Record<string, unknown>;
  if (action === "new") {
    command = { type: "new_session" };
  } else {
    if (!sessionId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
      error(400, "INVALID_SESSION_ID", "Invalid session id");
    }
    // Ownership: the bridge only lists cwd-verified sessions, so a restore
    // target must appear there — never trust a client-supplied id blindly.
    if (!g.handle) error(410, "LEASE_RELEASED", "Agent was released");
    const sessions = await listWorkspaceSessions(g.handle);
    checkReady();
    const match = sessions.find((s) => s.id.toLowerCase() === sessionId.toLowerCase());
    if (!match) error(404, "SESSION_NOT_FOUND", "Session not found in this workspace");
    command = { type: "switch_session", sessionPath: sessionFilePath(match.startedAt, match.id) };
  }
  if (action === "restore" && g.sessionChoice === nextChoice) {
    return { apiVersion: "v1", switched: false as const, revision: g.revision };
  }
  // Switch in place over the live RPC connection: the same pod and Pi process
  // keep running, only its session is replaced (pi 1.6.1 supports new_session
  // / switch_session). No generation cycle, no WebSocket reconnect, no pod
  // restart — the operation is near-instant.
  g.switching = true;
  publishSnapshot(w, g);
  try {
    const result = await rpcCommand(w, g, command);
    const cancelled = result !== null && typeof result === "object" && (result as { cancelled?: unknown }).cancelled === true;
    if (cancelled) return { apiVersion: "v1", switched: false as const, cancelled: true as const, revision: g.revision };
    g.sessionChoice = nextChoice;
    g.rpcSessionId = g.resumeSessionId = action === "restore" ? nextChoice : undefined;
    g.summarizedPrompts.clear();
    g.revision = randomUUID();
    g.revisionReason = "session";
    g.switchUncertain = false;
    if (action === "new") {
      const transport = g.transport;
      const state = await rpcCommand(w, g, { type: "get_state" }, 5_000).catch(() => null);
      if (current(w, g) && g.transport === transport) g.rpcSessionId = sessionIdFromState(state) ?? undefined;
    }
    return { apiVersion: "v1", switched: true as const, revision: g.revision };
  } catch (err) {
    console.warn(`[agent:${id}] session ${action} failed`, err);
    throw err;
  } finally {
    g.switching = false;
    publishSnapshot(w, g);
  }
}

/** Send one RPC command and await its response frame, matching by id. Used for
 * out-of-band control messages (session switch) that are not turn prompts. */
function rpcCommand(w: Workspace, g: Generation, command: Record<string, unknown>, timeout = 30_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    check(w, g);
    const transport = g.transport;
    if (!transport || transport.socket.readyState !== WebSocket.OPEN) {
      reject(new BridgeLifecycleError(503, "AGENT_CLOSED", "Agent is not connected"));
      return;
    }
    const id = `ctl-${randomUUID()}`;
    const timer = setTimeout(() => {
      if (g.pendingRpc.delete(id)) reject(new BridgeLifecycleError(503, "AGENT_TIMEOUT", "Agent did not answer in time"));
    }, timeout);
    g.pendingRpc.set(id, { command: command.type as string, resolve: (data) => { clearTimeout(timer); resolve(data); }, reject: (err) => { clearTimeout(timer); reject(err); }, timer });
    transport.socket.send(JSON.stringify({ id, ...command }), (err) => {
      if (err && g.pendingRpc.delete(id)) { clearTimeout(timer); reject(new BridgeLifecycleError(503, "AGENT_CLOSED", "Agent connection failed")); }
    });
  });
}

export function subscribe(id: string, clientId: string, onFrame: (frame: string) => void, onRelease?: () => void): (() => void) | null {
  const w = workspaces.get(id), l = w?.leases.get(clientId);
  if (!w || !l || l.released || w.fenced || !w.generation) return null;
  if (l.timer) clearTimeout(l.timer);
  const subscriber = { send: onFrame, onRelease };
  l.lastSeen = Date.now();
  l.timer = undefined; l.subscribers.add(subscriber);
  const unsubscribe = () => {
    if (!l.subscribers.delete(subscriber)) return;
    arm(id, w, clientId, l);
    if (!l.subscribers.size) recoverDepartedTurn(id, w, clientId);
  };
  try { onFrame(snapshot(w.generation, clientId)); }
  catch (err) { unsubscribe(); throw err; }
  return unsubscribe;
}
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new BridgeLifecycleError(410, "LEASE_RELEASED", "Generation cancelled")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
function isConnected(g: Generation): boolean {
  if (!g.handle || !g.transport) return false;
  return g.transport.socket.readyState === WebSocket.OPEN;
}
function connect(id: string, w: Workspace, g: Generation, existingOnly = false): Promise<AgentConnect> {
  check(w, g);
  if (g.connecting) return g.connecting;
  if (g.stage === "ready" && isConnected(g)) return Promise.resolve(g.handle!);
  const task = (async () => {
    const deadline = Date.now() + (existingOnly ? RECONNECT_MS : CONNECT_MS);
    const signal = existingOnly ? AbortSignal.any([g.controller.signal, AbortSignal.timeout(RECONNECT_MS)]) : g.controller.signal;
    let attempt = 0;
    setGenerationStage(w, g, g.handle ? "connecting" : "provisioning");
    while (true) {
      check(w, g);
      try {
        const handle = await ensurePiWorker(id, signal, existingOnly);
        check(w, g);
        if (!g.sessionChoice) {
          setGenerationStage(w, g, "resuming");
          const resumeId = await recentSessionId(id, handle, signal);
          check(w, g);
          g.sessionChoice = resumeId ?? "new";
          g.resumeSessionId = resumeId;
        }
        const sessionParam = g.sessionChoice !== "new" ? g.sessionChoice
          : (g.turn?.sent && g.turn.revision === g.revision ? g.rpcSessionId : undefined);
        const withSession = { ...handle, sessionParam };
        setGenerationStage(w, g, "connecting");
        // A successful upgrade only means the bridge is listening. Pi can fail
        // to start or swap in a fresh session on the same socket after a bad resume.
        const timeout = () => Math.min(5_000, Math.max(1, deadline - Date.now()));
        await openWebSocket(id, w, g, withSession, timeout());
        const getState = () => rpcCommand(w, g, { type: "get_state" }, timeout());
        const state = await getState().catch((err) => {
          if (err instanceof BridgeLifecycleError && err.code === "AGENT_TIMEOUT" && Date.now() < deadline) return getState();
          throw err;
        });
        check(w, g);
        signal.throwIfAborted();
        if (!state || typeof state !== "object") error(503, "AGENT_RPC_FAILED", "Invalid Pi state response");
        if (g.transport?.socket.readyState !== WebSocket.OPEN) error(503, "AGENT_CLOSED", "Agent connection closed");
        g.rpcSessionId = sessionIdFromState(state) ?? undefined;
        if (sessionParam && g.rpcSessionId === sessionParam.toLowerCase()) {
          g.sessionChoice = g.rpcSessionId;
        } else if (sessionParam || (g.handle && g.turn?.sent && g.turn.revision === g.revision)) {
          g.sessionChoice = "new";
          g.resumeSessionId = undefined;
          if (g.handle) {
            g.revision = randomUUID();
            g.revisionReason = "session";
            g.summarizedPrompts.clear();
          }
        }
        if (g.busy && g.turn) {
          const turn = g.turn;
          clearTurnTimer(turn);
          turn.phase = "interrupted";
          turn.activities = turn.activities.map((activity) => activity.status === "running" ? { ...activity, status: "unknown" } : activity);
          g.busy = false;
          rememberTurn(g, turn);
        }
        g.handle = withSession;
        setGenerationStage(w, g, "ready");
        return withSession;
      } catch (err) {
        check(w, g);
        const failed = g.transport;
        g.transport = null;
        failed?.socket.terminate();
        rejectPendingRpc(g);
        invalidateAgentHandle(id);
        if (err instanceof K8sClientError && err.code === "WORKER_OFF") {
          setGenerationStage(w, g, "disconnected");
          error(409, "WORKER_OFF", "Cloud computer is not running");
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0 || signal.aborted) {
          setGenerationStage(w, g, "disconnected");
          throw err;
        }
        await pause(Math.min(500 * 2 ** attempt++, 8_000, remaining), g.controller.signal);
      }
    }
  })();
  g.connecting = task;
  void task.then(() => { if (g.connecting === task) g.connecting = null; }, () => { if (g.connecting === task) g.connecting = null; });
  return task;
}

/** Cold starts resume the latest persisted session only within the activity window. */
async function recentSessionId(id: string, handle: AgentConnect, signal: AbortSignal): Promise<string | undefined> {
  try {
    const row = await getWorkspace(id);
    signal.throwIfAborted();
    const last = row?.lastAgentAt ? Date.parse(row.lastAgentAt) : NaN;
    if (Number.isFinite(last) && Date.now() - last <= AUTO_RESUME_WINDOW_MS) {
      const sessions = await listWorkspaceSessions(handle, AbortSignal.any([signal, AbortSignal.timeout(5_000)]));
      return sessions[0]?.id;
    }
  } catch {
    signal.throwIfAborted();
    console.warn(`[agent:${id}] session auto-resume check failed, starting fresh`);
  }
}

function updateActivityDetail(w: Workspace, g: Generation, t: Turn, sourceId: string, activity: Activity, args: unknown) {
  if (activity.name === "other") return;
  const input = activityInput(activity.name, args);
  if (!input) return;
  const signature = JSON.stringify(input);
  if (t.detailAttempts.get(sourceId) === signature) return;
  t.detailAttempts.set(sourceId, signature);
  const request = { input, signature, transport: g.transport };
  if (t.detailPending.has(sourceId)) { t.detailQueued.set(sourceId, request); return; }

  const resolve = (item: typeof request) => {
    t.detailPending.add(sourceId);
    void activityDetail(activity.name, item.input).then((detail) => {
      if (!current(w, g) || g.transport !== item.transport || g.switching || g.switchUncertain ||
          t.detailAttempts.get(sourceId) !== item.signature || (g.turn !== t && g.completed.get(t.clientId) !== t)) return;
      t.detailCandidates.set(activity.id, { ...(detail ? { detail } : {}), ...(item.input.metrics ? { metrics: item.input.metrics } : {}) });
      const proposed = t.activities.map((value) => ({ id: value.id, name: value.name, status: value.status, ...t.detailCandidates.get(value.id) }));
      const limited = limitActivityDetails(proposed);
      const changed = limited.activities.filter((value, index) => JSON.stringify(value) !== JSON.stringify(t.activities[index]));
      if (!changed.length) return;
      t.activities = limited.activities;
      if (g.turn === t && g.busy && !g.switching) {
        if (changed.length === 1) publishTurn(w, g, t, { kind: "activity", activity: changed[0] });
        else publishSnapshot(w, g);
      } else if (g.completed.get(t.clientId) === t) publishSnapshot(w, g);
    }).catch(() => {}).finally(() => {
      t.detailPending.delete(sourceId);
      const next = t.detailQueued.get(sourceId);
      t.detailQueued.delete(sourceId);
      if (next && current(w, g) && g.transport === next.transport && !g.switching && !g.switchUncertain) resolve(next);
    });
  };
  resolve(request);
}

/** Normalize Pi events before exposing them to the owner of the active turn. */
function deliver(w: Workspace, g: Generation, frame: string): void {
  let event: Record<string, unknown>;
  try { event = JSON.parse(frame) as Record<string, unknown>; } catch { return; }
  if (!event || typeof event !== "object") return;
  // Control responses (get_state, session switching) belong to the connection
  // Prompt responses settle their turn even while a session switch is in
  // flight, otherwise the UI can remain stuck in "sending".
  if (event.type === "response" && typeof event.id === "string") {
    const pending = g.pendingRpc.get(event.id);
    if (pending && event.command === pending.command) {
      g.pendingRpc.delete(event.id);
      clearTimeout(pending.timer);
      if (event.success === true) pending.resolve(event.data);
      else pending.reject(new BridgeLifecycleError(503, "AGENT_RPC_FAILED", "Agent request failed."));
      return;
    }
  }
  if (event.type === "response" && event.command === "prompt" && g.turn && event.id === g.turn.promptId) {
    const t = g.turn;
    if (!t.sent) return;
    if (event.success !== true) {
      if (!g.busy) return;
      t.failed = true; t.settled = true;
      finishTurn(w, g, t);
    } else {
      t.accepted = true;
      void recordAcceptedPrompt(w, g, t);
      // Pi may acknowledge prompt after agent_settled. Its summary still needs
      // saving, but a completed turn must not restart its watchdog.
      if (!g.busy) return;
      if (!t.started) watchTurn(w, g, t);
      else if (!t.pendingAborts.size) clearTurnTimer(t);
      if (t.phase === "uncertain") setPhase(w, g, t, t.cancelRequested ? "stopping" : "running");
      if (t.cancelRequested) requestAbort(w, g, t);
    }
    return;
  }
  if (g.switching || g.switchUncertain) return;
  const t = g.turn;
  if (!t || !g.busy || !t.sent) return;
  if (event.type === "response" && event.command === "abort" && typeof event.id === "string" && t.pendingAborts.has(event.id)) {
    t.pendingAborts.delete(event.id);
    clearTurnTimer(t);
    if (event.success !== true && !t.settled) markUncertain(w, g, t);
    else if (!t.settled && t.cancelRequested && t.epoch > t.abortEpoch) requestAbort(w, g, t);
    else if (!t.settled) watchTurn(w, g, t);
    finishTurn(w, g, t);
    return;
  }
  if (event.type === "agent_start") {
    t.started = true;
    t.epoch++;
    if (!t.pendingAborts.size) clearTurnTimer(t);
    setPhase(w, g, t, t.cancelRequested ? "stopping" : "running");
    if (t.cancelRequested) requestAbort(w, g, t);
    return;
  }
  if (event.type === "agent_settled") {
    t.settled = true;
    finishTurn(w, g, t);
    return;
  }
  if (event.type === "message_end" || event.type === "turn_end") {
    const message = event.message as { stopReason?: unknown } | undefined;
    if (message?.stopReason === "aborted") t.aborted = true;
    if (message?.stopReason === "error") t.failed = true;
  }
  if (event.type === "auto_retry_start" || event.type === "compaction_start") {
    if (!t.pendingAborts.size) clearTurnTimer(t);
    if (event.type === "auto_retry_start") t.epoch++;
    if (!t.cancelRequested) setPhase(w, g, t, event.type === "auto_retry_start" ? "retrying" : "compacting");
    if (t.cancelRequested && event.type === "auto_retry_start") requestAbort(w, g, t);
    return;
  }
  if (event.type === "auto_retry_end" || event.type === "compaction_end") {
    if (event.type === "compaction_end") t.epoch++;
    if (event.aborted === true) t.aborted = true;
    if (event.type === "auto_retry_end" && typeof event.success === "boolean") t.failed = !event.success;
    if (event.type === "compaction_end" && typeof event.errorMessage === "string" && event.aborted !== true) t.failed = true;
    if (!t.cancelRequested) setPhase(w, g, t, "running");
    else requestAbort(w, g, t);
    return;
  }
  if (event.type === "agent_end") {
    if (event.willRetry === true && !t.cancelRequested) setPhase(w, g, t, "retrying");
    watchTurn(w, g, t);
    return;
  }
  if (event.type === "message_update") {
    const update = event.assistantMessageEvent as { type?: unknown; delta?: unknown } | undefined;
    if (update?.type !== "text_delta" || typeof update.delta !== "string") return;
    const available = Math.max(0, 262_144 - t.text.length);
    const delta = update.delta.slice(0, available);
    if (delta) { t.text += delta; publishTurn(w, g, t, { kind: "text", delta }); }
    if (delta.length !== update.delta.length) t.truncated = true;
    return;
  }
  if (event.type === "tool_execution_start" || event.type === "tool_execution_update" || event.type === "tool_execution_end") {
    const toolCallId = event.toolCallId;
    if (typeof toolCallId !== "string" || !toolCallId || toolCallId.length > 200) return;
    let id = t.activityIds.get(toolCallId);
    if (!id && event.type !== "tool_execution_start") return;
    if (!id && t.activities.length >= 100) {
      if (!t.activityOverflow) { t.activityOverflow = true; t.truncated = true; publishSnapshot(w, g); }
      return;
    }
    if (!id) { id = `activity-${t.activities.length + 1}`; t.activityIds.set(toolCallId, id); }
    const index = t.activities.findIndex((activity) => activity.id === id);
    const previous = index < 0 ? undefined : t.activities[index];
    if (previous && previous.status !== "running") return;
    const activity: Activity = {
      ...(previous ?? { id, name: activityName(event.toolName) }),
      status: event.type === "tool_execution_end" ? event.isError === true ? "failed" : event.isError === false ? "done" : "unknown" : "running",
    };
    if (index < 0) t.activities.push(activity); else t.activities[index] = activity;
    if (!previous || previous.status !== activity.status) publishTurn(w, g, t, { kind: "activity", activity });
    if (event.type !== "tool_execution_end") updateActivityDetail(w, g, t, toolCallId, activity, event.args);
  }
}

function openWebSocket(id: string, w: Workspace, g: Generation, handle: AgentConnect, handshakeTimeout: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const url = new URL(handle.endpoint);
    url.searchParams.set("token", handle.token);
    if (handle.sessionParam) url.searchParams.set("session", handle.sessionParam);
    const ws = new WebSocket(url.toString(), { handshakeTimeout });
    const transport: Transport = { kind: "ws", socket: ws };
    g.transport = transport;
    let opened = false;
    let alive = true;
    let ping: ReturnType<typeof setInterval> | undefined;
    const signal = g.controller.signal;
    const abort = () => ws.terminate();
    const valid = () => current(w, g) && g.transport === transport;
    signal.addEventListener("abort", abort, { once: true });
    ws.on("open", () => {
      if (!valid()) { ws.terminate(); return; }
      opened = true;
      ping = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (!alive) { ws.terminate(); return; }
        alive = false;
        ws.ping();
      }, WS_PING_MS);
      ping.unref?.();
      resolve();
    });
    ws.on("pong", () => { alive = true; });
    ws.on("message", data => {
      if (valid()) deliver(w, g, data.toString());
    });
    ws.on("error", err => {
      if (!opened) reject(err);
      else ws.terminate();
    });
    ws.on("close", () => {
      if (ping) clearInterval(ping);
      signal.removeEventListener("abort", abort);
      if (!opened) reject(new Error("Agent WebSocket closed before handshake"));
      if (!valid()) return;
      g.transport = null;
      rejectPendingRpc(g);
      if (g.stage !== "ready") return; // The connection attempt owns retries during startup.
      invalidateAgentHandle(id);
      if (g.turn && g.busy) markUncertain(w, g, g.turn);
      if ([...w.leases.values()].some(l => !l.released && l.subscribers.size)) {
        void connect(id, w, g, true).catch(() => {});
      } else setGenerationStage(w, g, "disconnected");
    });
  });
}
