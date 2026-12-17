"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { authenticatedFetch } from "@/app/lib/auth/client";
import { parseTranscriptMessages } from "@/app/lib/bridge/transcript";
import { summarizeSessionPrompt } from "@/app/lib/bridge/session-metadata";
import { MAX_COMMAND_BYTES, MAX_PATH_BYTES, MAX_TURN_DETAIL_BYTES, type Activity, type ActivityMetrics } from "@/app/lib/bridge/activity-types";
import { useMessages } from "@/app/lib/i18n/context";
import type { Messages } from "@/app/lib/i18n/messages";
import IconTooltip from "./IconTooltip";
import SessionMenu, { type SessionInfo } from "./SessionMenu";
import AgentBootScreen from "./AgentBootScreen";
import AssistantMarkdown from "./AssistantMarkdown";

type TurnPhase = "running" | "retrying" | "compacting" | "stopping" | "uncertain" | "interrupted" | "done" | "stopped" | "failed";
type Message = {
  id: number;
  sourceId?: string;
  turnId?: string;
  role: "user" | "agent";
  text: string;
  streaming?: boolean;
  phase?: TurnPhase;
  activities?: Activity[];
  // Stable message keys into `messages.agentPanel` — never the rendered text.
  // `textKey` marks UI-generated bubbles (welcome, start-failure) so they
  // re-render on locale switch; real user/agent content always uses `text`.
  notice?: AgentPanelKey;
  // Server-provided error text (e.g. quota exceeded) that has no catalog key;
  // shown verbatim and takes precedence over `notice` when set.
  noticeText?: string;
  textKey?: AgentPanelKey;
  truncated?: boolean;
};

type TurnSnapshot = { id: string; text: string; phase: TurnPhase; activities: Activity[]; truncated?: boolean };
type AgentStage = "provisioning" | "connecting" | "resuming" | "ready";
type PiEvent =
  | { type: "turn_snapshot"; version: 1; sequence: number; busy: boolean; revision: string; revisionReason?: "initial" | "session" | "transport"; switching: boolean; uncertain: boolean; otherTurnLatest?: boolean; stage: AgentStage | "disconnected"; turn?: TurnSnapshot }
  | { type: "turn_event"; version: 1; sequence: number; turnId: string; event:
      | { kind: "text"; delta: string }
      | { kind: "phase"; phase: TurnPhase }
      | { kind: "activity"; activity: Activity } };

const isFinished = (phase: TurnPhase) => phase === "done" || phase === "stopped" || phase === "failed" || phase === "interrupted";

function stageLabel(m: Messages["agentPanel"], stage: AgentStage): string {
  switch (stage) {
    case "provisioning": return m.stageProvisioning;
    case "connecting": return m.stageConnecting;
    case "resuming": return m.stageResuming;
    case "ready": return m.stageReady;
  }
}

type AgentPanelKey = { [K in keyof Messages["agentPanel"]]: Messages["agentPanel"][K] extends string | ((...args: never[]) => string) ? K : never }[keyof Messages["agentPanel"]];

const ACTIVITY_NAME_KEYS = {
  read: "activityNameRead", write: "activityNameWrite", edit: "activityNameEdit", bash: "activityNameBash",
  grep: "activityNameGrep", find: "activityNameFind", ls: "activityNameLs",
} as const satisfies Record<string, AgentPanelKey>;

function activityLabel(m: Messages["agentPanel"], name: string): string {
  const key = (ACTIVITY_NAME_KEYS as Record<string, AgentPanelKey>)[name] ?? "activityNameFallback";
  return m[key] as string;
}

function activityMetricsLabel(m: Messages["agentPanel"], metrics?: ActivityMetrics): string {
  if (!metrics) return "";
  return [
    metrics.offset !== undefined ? m.activityMetricsOffset({ offset: String(metrics.offset) }) : "",
    metrics.limit !== undefined ? m.activityMetricsLimit({ limit: String(metrics.limit) }) : "",
    metrics.editCount !== undefined ? m.activityMetricsEditCount({ count: String(metrics.editCount) }) : "",
    metrics.writeBytes !== undefined ? m.activityMetricsWriteBytes({ bytes: metrics.writeBytes.toLocaleString("en-US") }) : "",
    metrics.timeout !== undefined ? m.activityMetricsTimeout({ seconds: String(metrics.timeout) }) : "",
  ].filter(Boolean).join(" · ");
}

function hasUnsafeControls(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if ((code < 32 && code !== 9 && code !== 10) || (code >= 0x7f && code <= 0x9f) ||
        (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) ||
        code === 0x061c || code === 0x200e || code === 0x200f || (code >= 0xd800 && code <= 0xdfff)) return true;
  }
  return false;
}

function parseActivities(value: unknown): Activity[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 100) throw new Error("invalid activities");
  let detailBytes = 0;
  return value.map((item: unknown) => {
    if (!item || typeof item !== "object" || !("id" in item) || typeof item.id !== "string" || !item.id || item.id.length > 200 ||
        !("name" in item) || typeof item.name !== "string" || item.name.length > 32 || !("status" in item) ||
        (item.status !== "running" && item.status !== "done" && item.status !== "failed" && item.status !== "unknown")) throw new Error("invalid activity");
    let detail: Activity["detail"];
    if ("detail" in item && item.detail !== undefined) {
      const value = item.detail;
      if (!value || typeof value !== "object" || !("kind" in value) || !("value" in value) ||
          (value.kind !== "path" && value.kind !== "command") || typeof value.value !== "string" ||
          value.value.length > (value.kind === "command" ? MAX_COMMAND_BYTES : MAX_PATH_BYTES) || hasUnsafeControls(value.value) ||
          new TextEncoder().encode(value.value).length > (value.kind === "command" ? MAX_COMMAND_BYTES : MAX_PATH_BYTES) ||
          ("truncated" in value && value.truncated !== true) || ("escaped" in value && value.escaped !== true)) throw new Error("invalid activity detail");
      detailBytes += new TextEncoder().encode(value.value).length;
      if (detailBytes > MAX_TURN_DETAIL_BYTES) throw new Error("activity details too large");
      detail = { kind: value.kind, value: value.value, ...("truncated" in value ? { truncated: true as const } : {}), ...("escaped" in value ? { escaped: true as const } : {}) };
    }
    let metrics: ActivityMetrics | undefined;
    if ("metrics" in item && item.metrics !== undefined) {
      if (!item.metrics || typeof item.metrics !== "object" || Array.isArray(item.metrics)) throw new Error("invalid activity metrics");
      const values = item.metrics as Record<string, unknown>;
      metrics = {};
      for (const key of ["offset", "limit", "editCount", "writeBytes", "timeout"] as const) {
        const value = values[key];
        if (value === undefined) continue;
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0 ||
            (key !== "timeout" && !Number.isSafeInteger(value)) || (key === "timeout" && value > 2147483)) throw new Error("invalid activity metric");
        metrics[key] = value;
      }
    }
    if ("detailTruncated" in item && item.detailTruncated !== true && item.detailTruncated !== undefined) throw new Error("invalid activity truncation");
    return { id: item.id, name: item.name, status: item.status, ...(detail ? { detail } : {}),
      ...(metrics ? { metrics } : {}), ...("detailTruncated" in item && item.detailTruncated === true ? { detailTruncated: true as const } : {}) };
  });
}

function activityKey(message: Message): string {
  return message.turnId ? `turn:${message.turnId}` : message.sourceId ? `history:${message.sourceId}` : `message:${message.id}`;
}

type ConnState = "connecting" | "open" | "offline" | "stopped" | "error";
const STREAM_IDLE_MS = 45_000;
const START_TIMEOUT_MS = 360_000;
const RETRY_DELAYS = [500, 1_000, 2_000, 4_000];

const ATTACHMENTS_DIR = ".attachments";

// Disk usage displays in GiB ("0.06 G"); attachment limits stay in MiB
// ("10.00 MiB") — GiB would round a 10 MiB limit to a useless "0.01 G".
function formatBytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(2)} G`;
}

function formatMebibytes(bytes: number): string {
  return `${(bytes / 1024 ** 2).toFixed(2)} MiB`;
}

// Upload failures are either a stable catalog key (plus vars), a verbatim
// server-provided message (API content, never re-localized), or a composite
// of the localized size prefix plus a nested detail.
type UploadErrorValue =
  | { kind: "key"; key: AgentPanelKey; vars?: Record<string, string> }
  | { kind: "text"; text: string }
  | { kind: "sized"; size: string; detail: UploadErrorValue };

async function uploadError(response: Response): Promise<UploadErrorValue> {
  let code: string | undefined;
  let message: string | undefined;
  if (response.headers.get("content-type")?.includes("application/json")) {
    try {
      const body = await response.json();
      code = body?.error?.code;
      message = body?.error?.message;
    } catch { /* A proxy may return an invalid or empty response. */ }
  }
  const knownCodes = ["FILE_TOO_LARGE", "WORKSPACE_TOTAL_TOO_LARGE", "WORKSPACE_FILE_COUNT_LIMIT", "WORKSPACE_INVALID", "INVALID_REQUEST", "INVALID_PATH", "PATH_IGNORED", "PATH_OUTSIDE_WORKSPACE", "PATH_UNSAFE", "PATH_IS_DIRECTORY", "WRITE_FAILED", "WORKSPACE_NOT_FOUND", "ORIGIN_MISMATCH"];
  if (typeof code === "string" && knownCodes.includes(code) && typeof message === "string") {
    return { kind: "text", text: `${message.slice(0, 300)}（${response.status}）` };
  }
  if (response.status === 413) {
    return { kind: "key", key: "uploadGateway413" };
  }
  if (response.status === 403) return { kind: "key", key: "uploadForbidden" };
  if (response.status === 404) return { kind: "key", key: "uploadNotFound" };
  return { kind: "key", key: "uploadRejected", vars: { status: String(response.status) } };
}

function renderUploadError(m: Messages["agentPanel"], error: UploadErrorValue): string {
  if (error.kind === "text") return error.text;
  if (error.kind === "sized") {
    return `${m.attachmentSizePrefix({ size: error.size })}${renderUploadError(m, error.detail)}`;
  }
  const leaf = m[error.key];
  // Keys are stored with the exact vars their template needs; the union of
  // leaf signatures can't express that, so dispatch through a loose callable.
  return typeof leaf === "function" ? (leaf as (vars: Record<string, string>) => string)(error.vars ?? {}) : leaf;
}

type PendingAttachment = {
  name: string;
  path: string;
  status: "uploading" | "ready" | "failed";
  error?: UploadErrorValue;
};

type Activation = {
  clientId: string;
  issuedAt: number;
  workspaceId: string;
  released: boolean;
  ready: boolean;
  streamingId: number | null;
  turnId: string | null;
  lastTurnId: string | null;
  sequence: number;
  revision: string | null;
  sessionActionPending: boolean;
  sessionActionRevision: string | null;
  cancelPending: boolean;
  historyReady: boolean;
  historyLoading: boolean;
  historyEpoch: number;
  transcriptRevision: string | null;
  historySupported: boolean | null;
  serverBusy: boolean;
  draft: { text: string; attachments: PendingAttachment[] } | null;
  streamTimer?: ReturnType<typeof setTimeout>;
  lastFrameAt: number;
  startController?: AbortController;
  recoveringTurnId: string | null;
  interruptedOnEntryShown?: boolean;
  retryTimer?: ReturnType<typeof setTimeout>;
  failures: number;
  terminal: boolean;
  refreshHistory?: () => void;
  controller: AbortController;
  sse: EventSource | null;
};

const agentBase = (wid: string) => `/api/v1/workspaces/${encodeURIComponent(wid)}/agent`;
// Notices are stored as stable catalog keys so a locale switch re-renders them
// without touching message state; rendered text never feeds back into logic.
const SEND_UNCERTAIN_NOTICE: AgentPanelKey = "noticeSendUncertain";
const STOP_UNCERTAIN_NOTICE: AgentPanelKey = "noticeStopUncertain";
const SESSION_MISMATCH_NOTICE: AgentPanelKey = "noticeSessionMismatch";
const WELCOME_ID = 0;
const welcome: Message = {
  id: WELCOME_ID,
  role: "agent",
  text: "",
  textKey: "welcome",
};

type AgentPanelProps = { workspaceId: string | null; maxFileBytes?: number | null };

export default function AgentPanel(props: AgentPanelProps) {
  return <AgentPanelContent key={props.workspaceId ?? ""} {...props} />;
}

function AgentPanelContent({ workspaceId, maxFileBytes = null }: AgentPanelProps) {
  const i18n = useMessages();
  // `ap` = agentPanel catalog. (Message-map callbacks shadow `m` below.)
  const ap = i18n.agentPanel;
  const [messages, setMessages] = useState<Message[]>([welcome]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [otherBusy, setOtherBusy] = useState(false);
  const [phase, setPhase] = useState<TurnPhase>("running");
  const [stopping, setStopping] = useState(false);
  const [conn, setConn] = useState<ConnState>("connecting");
  const [agentStage, setAgentStage] = useState<AgentStage>("provisioning");
  const [historyState, setHistoryState] = useState<"loading" | "ready" | "error">("loading");
  const [sessionSupported, setSessionSupported] = useState(false);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [activeSession, setActiveSession] = useState<string | null>(null);
  const [sessionSwitching, setSessionSwitching] = useState(false);
  const [sessionActionPending, setSessionActionPending] = useState(false);
  const [sessionUncertain, setSessionUncertain] = useState(false);
  const [sessionMismatch, setSessionMismatch] = useState(false);
  // Stable catalog key ("" = none) so locale switches re-render the notice.
  const [sessionNotice, setSessionNotice] = useState<"" | AgentPanelKey>("");
  const [activityOpen, setActivityOpen] = useState<Record<string, boolean>>({});
  const [historyActivityTruncated, setHistoryActivityTruncated] = useState(false);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  // Per-workspace disk usage shown in the header; null until the fetch resolves.
  const [quota, setQuota] = useState<{ usedBytes: number | null; maxBytes: number | null } | null>(null);
  useEffect(() => {
    if (!workspaceId) return;
    let cancelled = false;
    authenticatedFetch(`${agentBase(workspaceId)}/quota`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        setQuota({ usedBytes: data.usedBytes ?? null, maxBytes: data.maxBytes ?? null });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [workspaceId]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollContentRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const isStreaming = messages.some((message) => message.streaming);
  const [hasConnected, setHasConnected] = useState(false);
  const [canReconnect, setCanReconnect] = useState(true);
  const showBootScreen = !hasConnected && (conn === "connecting" || (conn === "open" && historyState === "loading"));
  const retainedTurnRef = useRef<string | null>(null);
  const pendingTurnsRef = useRef(new Set<string>());
  const unconfirmedTurnRef = useRef<string | null>(null);
  const sessionMismatchRef = useRef(false);
  const historyTurnIdsRef = useRef(new Map<string, string>());
  const latestActivityKeyRef = useRef<string | null>(null);
  const idRef = useRef(1);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // The server holds the authenticated WebSocket to the agent; the browser
  // reads events over SSE and sends prompts over POST. Each page activation
  // owns a lease, while the Pi conversation is shared by the workspace session.
  const activeRef = useRef<Activation | null>(null);
  const reconnectRef = useRef<(() => void) | null>(null);

  const restoreDraft = useCallback((lease: Activation) => {
    const draft = lease.draft;
    if (!draft) return;
    setInput((value) => value || draft.text);
    setAttachments((current) => [...draft.attachments.filter((a) => !current.some((item) => item.path === a.path)), ...current]);
  }, []);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (isStreaming) stickToBottomRef.current = true;
    if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [messages, activityOpen, isStreaming, showBootScreen]);

  useEffect(() => {
    const el = scrollRef.current;
    const content = scrollContentRef.current;
    if (!el || !content) return;

    // Reconnected/restored chats open at the latest message. Follow later size
    // changes only while anchored; idle users can still scroll through history.
    stickToBottomRef.current = true;
    el.scrollTop = el.scrollHeight;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (stickToBottomRef.current) el.scrollTop = el.scrollHeight;
      });
    });
    observer.observe(el);
    observer.observe(content);
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [showBootScreen]);

  useEffect(() => {
    if (!workspaceId) return;
    const wid = workspaceId;
    let activation: Activation;
    let everReady = false;
    let allowProvision = true;
    let suspended = false;
    const currentLease = (lease: Activation) => !lease.released && activeRef.current === lease;

    function closeStream(lease: Activation) {
      if (lease.streamTimer) clearTimeout(lease.streamTimer);
      lease.streamTimer = undefined;
      lease.sse?.close();
      lease.sse = null;
      lease.ready = false;
      lease.recoveringTurnId ??= lease.turnId;
    }

    function pauseConnection(lease: Activation) {
      if (lease.retryTimer) clearTimeout(lease.retryTimer);
      lease.retryTimer = undefined;
      const start = lease.startController;
      lease.startController = undefined;
      start?.abort();
      closeStream(lease);
      lease.historyReady = false;
    }

    function release(lease: Activation, notify = true) {
      if (lease.released) return;
      lease.released = true;
      pauseConnection(lease);
      lease.controller.abort();
      if (activeRef.current === lease) activeRef.current = null;
      if (!notify) return;
      // Never log response bodies or transport errors: they may contain secrets.
      try {
        void fetch(`${agentBase(wid)}/stop`, {
          method: "POST",
          keepalive: true,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientId: lease.clientId, issuedAt: lease.issuedAt, keepWarm: true }),
        }).then((res) => {
          if (!res.ok) console.warn("Agent lease release failed", res.status);
        }).catch(() => { console.warn("Agent lease release request failed"); });
      } catch {
        console.warn("Agent lease release request failed");
      }
    }

    async function loadSessionTranscript(lease: Activation, sessionId: string): Promise<Message[]> {
      const res = await authenticatedFetch(
        `${agentBase(wid)}/session?clientId=${encodeURIComponent(lease.clientId)}&sessionId=${encodeURIComponent(sessionId)}`,
        { cache: "no-store", signal: AbortSignal.any([lease.controller.signal, AbortSignal.timeout(40_000)]) },
      );
      if (!res.ok) throw new Error(`Session transcript request failed (${res.status})`);
      const body: unknown = await res.json();
      if (!body || typeof body !== "object" || !("messages" in body)) throw new Error("Invalid session transcript");
      return parseTranscriptMessages(body.messages).map<Message>((message) => ({
        id: idRef.current++, role: message.role === "user" ? "user" : "agent", text: message.text,
      }));
    }

    async function loadHistory(lease: Activation, refresh = false) {
      const revision = lease.revision;
      const stream = lease.sse;
      const epoch = lease.historyEpoch;
      const current = () => currentLease(lease) && lease.ready && lease.sse === stream && lease.revision === revision && lease.historyEpoch === epoch;
      if (!current() || (lease.historyReady && !refresh) || lease.historyLoading) return;
      lease.historyLoading = true;
      try {
        const res = await authenticatedFetch(`${agentBase(wid)}/session?clientId=${encodeURIComponent(lease.clientId)}`, {
          cache: "no-store", signal: AbortSignal.any([lease.controller.signal, AbortSignal.timeout(15_000)]),
        });
        if (!current()) return;
        if (!res.ok) throw new Error("session list request failed");
        const body: unknown = await res.json();
        if (!current()) return;
        if (!body || typeof body !== "object" || !("supported" in body)) throw new Error("invalid session response");
        if ("revision" in body && body.revision !== revision) return;
        lease.historySupported = body.supported === true;
        if (body.supported !== true) {
          setSessionSupported(false);
          setSessions([]);
          setActiveSession(null);
        } else {
          setSessionSupported(true);
          const active = "active" in body && typeof body.active === "string" ? body.active : null;
          setActiveSession(active);
          const raw = "sessions" in body && Array.isArray(body.sessions) ? body.sessions : [];
          setSessions((previous) => raw.flatMap((item: unknown) => {
            if (!item || typeof item !== "object" || !("id" in item) || typeof item.id !== "string") return [];
            const sessionId = item.id;
            return [{
              id: sessionId,
              startedAt: "startedAt" in item && typeof item.startedAt === "string" ? item.startedAt : "",
              summary: ("summary" in item && typeof item.summary === "string" ? item.summary.trim() : "") ||
                previous.find((session) => session.id.toLowerCase() === sessionId.toLowerCase())?.summary,
            }];
          }));
          // A warm connection can have an active session without having been
          // opened via restore. Load that session once the live turn settles.
          if (!lease.serverBusy && lease.turnId === null && active && lease.transcriptRevision !== revision && !sessionMismatchRef.current) {
            const history = await loadSessionTranscript(lease, active);
            if (!current() || lease.serverBusy || lease.turnId !== null) return;
            const restored = history.length > 0 ? history : [welcome];
            stickToBottomRef.current = true;
            setMessages(restored);
            const summary = summarizeSessionPrompt(history.find((message) => message.role === "user")?.text ?? "");
            if (summary) setSessions((previous) => previous.map((session) => session.id.toLowerCase() === active.toLowerCase() && !session.summary ? { ...session, summary } : session));
            lease.transcriptRevision = revision;
          }
        }
        if (!lease.serverBusy) {
          lease.historyReady = true;
          setHasConnected(true);
          setHistoryState("ready");
        }
      } catch {
        if (current() && !lease.historyReady) setHistoryState("error");
      } finally {
        lease.historyLoading = false;
        // A switch or reconnect may invalidate a request that was in flight.
        if (!current() && currentLease(lease) && lease.ready && !lease.serverBusy && !lease.historyReady) void loadHistory(lease);
      }
    }

    function retry(lease: Activation) {
      if (!currentLease(lease) || lease.retryTimer) return;
      closeStream(lease);
      lease.historyReady = false;
      if (suspended || !navigator.onLine) { setConn("offline"); return; }
      const delay = RETRY_DELAYS[lease.failures++];
      if (delay === undefined) { setConn("error"); return; }
      setConn("connecting");
      lease.retryTimer = setTimeout(() => {
        lease.retryTimer = undefined;
        run(lease);
      }, delay + Math.random() * 250);
    }

    function interrupted(lease: Activation) {
      if (!lease.turnId) return;
      const id = lease.streamingId;
      lease.streamingId = null;
      lease.turnId = null;
      lease.draft = null;
      lease.cancelPending = false;
      lease.transcriptRevision = null;
      setSessionNotice("noticeTurnDiscarded");
      setMessages((previous) => previous.map((message) => message.id === id ? { ...message, streaming: false, phase: "interrupted", notice: undefined } : message));
      setBusy(false);
      setStopping(false);
    }

    async function start(lease: Activation, existingOnly: boolean) {
      const controller = new AbortController();
      lease.startController = controller;
      const current = () => currentLease(lease) && lease.startController === controller;
      try {
        const res = await authenticatedFetch(`${agentBase(wid)}/start`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientId: lease.clientId, issuedAt: lease.issuedAt, existingOnly, recoveringTurnId: lease.recoveringTurnId ?? undefined }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(START_TIMEOUT_MS)]),
        });
        if (!current()) return;
        if (res.status === 410) {
          interrupted(lease);
          release(lease, false);
          retry(activate(lease.failures));
        } else if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          if (res.status === 409) interrupted(lease);
          lease.terminal = true;
          setCanReconnect(res.status === 409);
          setConn(res.status === 409 ? "stopped" : "error");
        } else if (!res.ok) {
          retry(lease);
        } else {
          const body = await res.json().catch(() => null);
          if (!current()) return;
          if (body?.interruptedOnEntry === true && !lease.interruptedOnEntryShown) {
            lease.interruptedOnEntryShown = true;
            setSessionNotice("noticeTurnDiscarded");
          }
          openEvents(lease);
        }
      } catch {
        if (current()) retry(lease);
      } finally {
        if (lease.startController === controller) lease.startController = undefined;
      }
    }

    function run(lease: Activation) {
      if (!currentLease(lease) || lease.startController || lease.sse || suspended) return;
      if (!navigator.onLine) { setConn("offline"); return; }
      setConn("connecting");
      void start(lease, !allowProvision);
    }

    function openEvents(lease: Activation) {
      const sse = new EventSource(`${agentBase(wid)}/events?clientId=${encodeURIComponent(lease.clientId)}`);
      lease.sse = sse;
      const current = () => currentLease(lease) && lease.sse === sse;
      const expectFrame = (timeout: number) => {
        lease.lastFrameAt = Date.now();
        clearTimeout(lease.streamTimer);
        lease.streamTimer = setTimeout(() => { if (current()) retry(lease); }, timeout);
      };
      expectFrame(15_000);
      sse.addEventListener("heartbeat", () => {
        if (!current()) return;
        expectFrame(STREAM_IDLE_MS);
        if (lease.ready) lease.refreshHistory?.();
      });
      sse.onmessage = (ev) => {
        if (!current()) return;
        let event: PiEvent;
        try {
          event = JSON.parse(ev.data) as PiEvent;
        } catch {
          return;
        }
        if (!event || typeof event !== "object" || event.version !== 1 || !Number.isSafeInteger(event.sequence)) return;
        expectFrame(STREAM_IDLE_MS);
        if (event.type === "turn_snapshot") {
          if (typeof event.revision !== "string" || (event.revision === lease.revision && event.sequence < lease.sequence)) return;
          if (event.stage === "disconnected") { retry(lease); return; }
          if (event.stage) setAgentStage(event.stage);
          if (event.stage !== "ready") {
            lease.ready = false;
            lease.historyReady = false;
            setConn("connecting");
            return;
          }
          const turn = event.turn;
          const recoveringTurnId = lease.recoveringTurnId;
          const recoveringTurn = recoveringTurnId !== null || (turn?.id === lease.turnId && turn?.phase === "interrupted");
          lease.recoveringTurnId = null;
          if (lease.revision !== null && lease.revision !== event.revision) {
            const initiatedHere = lease.sessionActionRevision === lease.revision;
            lease.sessionActionRevision = null;
            lease.historyReady = false;
            setHistoryState("loading");
            if (event.revisionReason !== "transport") {
              const unresolvedTurn = lease.turnId ?? unconfirmedTurnRef.current;
              interrupted(lease);
              if (unresolvedTurn && !initiatedHere && !recoveringTurn) {
                unconfirmedTurnRef.current = unresolvedTurn;
                sessionMismatchRef.current = true;
                setSessionMismatch(true);
                setSessionNotice(SESSION_MISMATCH_NOTICE);
              } else {
                sessionMismatchRef.current = false;
                setSessionMismatch(false);
                stickToBottomRef.current = true;
                lease.lastTurnId = null;
                retainedTurnRef.current = null;
                pendingTurnsRef.current.clear();
                unconfirmedTurnRef.current = null;
                historyTurnIdsRef.current.clear();
                latestActivityKeyRef.current = null;
                setActivityOpen({});
                setHistoryActivityTruncated(false);
                setMessages([welcome]);
              }
            }
          }
          lease.revision = event.revision;
          lease.sequence = event.sequence;
          lease.ready = true;
          lease.serverBusy = event.busy;
          lease.failures = 0;
          everReady = true;
          allowProvision = false;
          setConn("open");
          // /start fenced the old turn before this stream opened, including a
          // prompt POST that hadn't reached the server when we disconnected.
          if (recoveringTurnId && lease.turnId === recoveringTurnId && (turn?.id !== recoveringTurnId || !isFinished(turn.phase))) interrupted(lease);
          let snapshotActivities: Activity[] | undefined;
          if (turn && Array.isArray(turn.activities)) {
            try { snapshotActivities = parseActivities(turn.activities); } catch { /* Ignore malformed activity data. */ }
          }
          const ownTurn = !!turn && turn.id === lease.turnId && !isFinished(turn.phase);
          const otherPageBusy = event.busy && !ownTurn;
          setOtherBusy(otherPageBusy);
          setSessionSwitching(event.switching === true);
          setSessionUncertain(event.uncertain === true || (otherPageBusy && turn?.phase === "uncertain"));
          if (otherPageBusy) {
            lease.historyEpoch++;
            lease.historyReady = false;
            lease.transcriptRevision = null;
            setHasConnected(true);
            setHistoryState("loading");
          }
          const ownedSnapshot = !!turn && (turn.id === lease.turnId || turn.id === lease.lastTurnId) &&
            typeof turn.text === "string" && snapshotActivities !== undefined;
          if (!event.busy && !event.switching && !event.uncertain) {
            if (ownedSnapshot && turn.phase !== "interrupted" && event.otherTurnLatest !== true && lease.historySupported !== null) {
              // The live reply already includes activities not in the saved transcript.
              lease.transcriptRevision = lease.revision;
              if (!lease.historyReady) {
                lease.historyReady = true;
                setHasConnected(true);
                setHistoryState("ready");
              }
            } else if (!lease.historyReady) {
              if (event.otherTurnLatest) lease.transcriptRevision = null;
              void loadHistory(lease);
            }
          }
          const id = lease.streamingId;
          if (ownedSnapshot && turn && turn.id === lease.lastTurnId && turn.id !== lease.turnId && isFinished(turn.phase)) {
            setMessages((prev) => prev.map((message) => message.turnId === turn.id && message.role === "agent"
              ? { ...message, text: turn.text, activities: snapshotActivities!, phase: turn.phase, streaming: false, truncated: turn.truncated }
              : message));
          }
          const activities = snapshotActivities;
          if (!turn || turn.id !== lease.turnId || id === null || typeof turn.text !== "string" || !activities) return;
          setPhase(turn.phase);
          setStopping(turn.phase === "stopping");
          setMessages((prev) => prev.map((m) => m.id === id ? {
            ...m, text: turn.text, activities, phase: turn.phase,
            notice: turn.phase === "interrupted" || ((turn.text.length > 0 || activities.length > 0) && m.notice === SEND_UNCERTAIN_NOTICE) ? undefined : m.notice,
            streaming: !isFinished(turn.phase), truncated: turn.truncated,
          } : m));
          if (isFinished(turn.phase)) {
            if (turn.phase === "failed" && !recoveringTurn) restoreDraft(lease);
            lease.draft = null;
            lease.streamingId = null;
            lease.turnId = null;
            lease.cancelPending = false;
            setBusy(false);
            setStopping(false);
            if (turn.phase === "interrupted") {
              setSessionNotice("noticeTurnDiscarded");
              lease.historyEpoch++;
              lease.historyReady = false;
              lease.transcriptRevision = null;
              void loadHistory(lease);
            }
          }
          return;
        }
        if (event.type !== "turn_event" || event.sequence <= lease.sequence) return;
        lease.sequence = event.sequence;
        const id = lease.streamingId;
        if (id === null || event.turnId !== lease.turnId) return;
        const update = event.event;
        if (!update || typeof update !== "object") return;
        if (update.kind === "text") {
          setMessages((prev) => prev.map((m) => m.id === id ? { ...m, text: m.text + update.delta, notice: m.notice === SEND_UNCERTAIN_NOTICE ? undefined : m.notice } : m));
        } else if (update.kind === "activity") {
          let item: Activity;
          try { item = parseActivities([update.activity])![0]; } catch { return; }
          setMessages((prev) => prev.map((m) => {
            if (m.id !== id) return m;
            const activities = m.activities ?? [];
            const index = activities.findIndex((activity) => activity.id === item.id);
            if (index < 0 && activities.length >= 100) return { ...m, truncated: true };
            const next = index < 0 ? [...activities, item] : activities.map((activity, i) => i === index ? item : activity);
            try {
              return { ...m, notice: m.notice === SEND_UNCERTAIN_NOTICE ? undefined : m.notice, activities: parseActivities(next) };
            } catch { return { ...m, truncated: true }; }
          }));
        } else if (update.kind === "phase") {
          setPhase(update.phase);
          setStopping(update.phase === "stopping");
          setMessages((prev) => prev.map((m) => m.id === id ? { ...m, phase: update.phase, streaming: !isFinished(update.phase) } : m));
          if (isFinished(update.phase)) {
            if (update.phase === "failed" && lease.recoveringTurnId !== lease.turnId) restoreDraft(lease);
            lease.draft = null;
            lease.streamingId = null;
            lease.turnId = null;
            lease.cancelPending = false;
            setBusy(false);
            setStopping(false);
          }
        }
      };
      sse.onerror = () => {
        if (!current()) return;
        // Revalidate the lease and fence its pending turn before resubscribing.
        retry(lease);
      };
    }

    function activate(failures = 0) {
      const lease: Activation = {
        clientId: crypto.randomUUID(), issuedAt: Date.now(), workspaceId: wid,
        released: false, ready: false, streamingId: null, turnId: null, lastTurnId: retainedTurnRef.current,
        sequence: -1, revision: null, sessionActionPending: false, sessionActionRevision: null, cancelPending: false, historyReady: false, historyLoading: false, historyEpoch: 0, transcriptRevision: null, historySupported: null, serverBusy: false,
        draft: null, controller: new AbortController(), sse: null, recoveringTurnId: null, lastFrameAt: 0, failures, terminal: false,
      };
      lease.refreshHistory = () => { void loadHistory(lease, true); };
      activation = lease;
      activeRef.current = lease;
      setHistoryState("loading");
      setAgentStage(everReady ? "connecting" : "provisioning");
      setSessionSwitching(false);
      setSessionActionPending(false);
      setSessionUncertain(false);
      return lease;
    }

    function reconnect(manual = false) {
      const lease = activation;
      if (suspended || !currentLease(lease) || (lease.terminal && !manual)) return;
      if (!manual && lease.sse && Date.now() - lease.lastFrameAt <= STREAM_IDLE_MS) return;
      if (lease.startController) return;
      pauseConnection(lease);
      lease.terminal = false;
      lease.failures = 0;
      setCanReconnect(true);
      if (manual) allowProvision = true;
      run(lease);
    }

    const onOffline = () => {
      if (!currentLease(activation) || activation.terminal) return;
      pauseConnection(activation);
      setConn("offline");
    };
    const onOnline = () => reconnect();
    const onVisibility = () => { if (document.visibilityState === "visible") reconnect(); };
    const onPageHide = (event: PageTransitionEvent) => {
      if (event.persisted) {
        suspended = true;
        pauseConnection(activation);
      } else release(activation);
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      suspended = false;
      reconnect();
    };
    reconnectRef.current = () => reconnect(true);
    run(activate());
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      reconnectRef.current = null;
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      document.removeEventListener("visibilitychange", onVisibility);
      release(activation);
    };
  }, [workspaceId, restoreDraft]);

  /** Upload selected files into the workspace; they become attachment references on the next message. */
  async function uploadFiles(files: FileList | File[]) {
    if (!workspaceId) return;
    const wid = workspaceId;
    for (const file of Array.from(files)) {
      const safeName = Array.from(file.name.replace(/[\x00-\x1f\x7f\\/:*?"<>|#%]/g, "_")).slice(0, 40).join("") || "attachment";
      const attachmentName = `${crypto.randomUUID()}-${safeName}`;
      const attachmentPath = `${ATTACHMENTS_DIR}/${attachmentName}`;
      if (maxFileBytes !== null && file.size > maxFileBytes) {
        setAttachments((prev) => [...prev, {
          name: file.name, path: attachmentPath, status: "failed",
          error: { kind: "key", key: "attachmentTooLarge", vars: { actual: formatMebibytes(file.size), limit: formatMebibytes(maxFileBytes) } },
        }]);
        continue;
      }
      const pending: PendingAttachment = { name: file.name, path: attachmentPath, status: "uploading" };
      setAttachments((prev) => [...prev, pending]);
      try {
        const res = await authenticatedFetch(
          `/api/v1/workspaces/${encodeURIComponent(wid)}/files/${encodeURIComponent(ATTACHMENTS_DIR)}/${encodeURIComponent(attachmentName)}`,
          { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: file },
        );
        if (!res.ok) {
          const detail = await uploadError(res);
          const error: UploadErrorValue = { kind: "sized", size: formatMebibytes(file.size), detail };
          setAttachments((prev) => prev.map((a) => (a.path === attachmentPath ? { ...a, status: "failed", error } : a)));
        } else {
          setAttachments((prev) => prev.map((a) => (a.path === attachmentPath ? { ...a, status: "ready" } : a)));
        }
      } catch {
        setAttachments((prev) => prev.map((a) => (a.path === attachmentPath ? { ...a, status: "failed", error: { kind: "key", key: "attachmentNetworkError" } } : a)));
      }
    }
  }

  function removeAttachment(path: string) {
    setAttachments((prev) => prev.filter((a) => a.path !== path));
  }

  async function send() {
    const text = input.trim();
    if (!text || busy || otherBusy) return;
    const lease = activeRef.current;
    if (!lease || lease.released || !lease.ready || !lease.historyReady || !lease.revision || lease.serverBusy || lease.sessionActionPending || sessionMismatchRef.current || lease.turnId !== null || lease.workspaceId !== workspaceId) return;
    if (attachments.some((a) => a.status === "uploading")) return;

    const ready = attachments.filter((a) => a.status === "ready");
    const failed = attachments.filter((a) => a.status === "failed");
    if (failed.length) return; // surface failure instead of silently dropping it

    const body = ready.length
      ? `${text}\n\n附件已保存到工作区，请读取使用：\n${ready.map((a) => `- ${a.path}（${a.name}）`).join("\n")}`
      : text;

    const turnId = crypto.randomUUID();
    const userMsg: Message = { id: idRef.current++, turnId, role: "user", text: body };
    const agentMsg: Message = { id: idRef.current++, turnId, role: "agent", text: "", streaming: true, phase: "running", activities: [] };
    lease.streamingId = agentMsg.id;
    lease.turnId = turnId;
    lease.lastTurnId = turnId;
    retainedTurnRef.current = turnId;
    pendingTurnsRef.current.add(turnId);
    latestActivityKeyRef.current = activityKey(agentMsg);
    setActivityOpen({});
    lease.draft = { text, attachments: ready };
    setSessionNotice("");
    stickToBottomRef.current = true;
    setMessages((prev) => [...prev, userMsg, agentMsg]);
    setInput("");
    setAttachments([]);
    setBusy(true);
    setPhase("running");
    setStopping(false);

    const ownsSend = () => !lease.released && activeRef.current === lease && lease.turnId === turnId && lease.recoveringTurnId !== turnId;
    try {
      const res = await authenticatedFetch(`${agentBase(lease.workspaceId)}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId: lease.clientId, turnId, message: body, revision: lease.revision }),
      });
      if (res.ok || !ownsSend()) return;
      if (res.status >= 500) {
        setMessages((prev) => prev.map((m) => m.id === agentMsg.id
          ? { ...m, notice: SEND_UNCERTAIN_NOTICE }
          : m));
      } else {
        // Surface the server's own message (e.g. disk-quota 413) when present;
        // fall back to the catalog notice for generic failures.
        const detail = res.status === 413
          ? ((await res.json().catch(() => null))?.error?.message as string | undefined)
          : undefined;
        if (!ownsSend()) return;
        setMessages((prev) => prev.map((m) => m.id === agentMsg.id
          ? { ...m, streaming: false, phase: "failed", notice: res.status === 409 ? "noticeSendConflict" : "noticeSendFailed", noticeText: detail }
          : m));
        restoreDraft(lease);
        setBusy(false);
        setStopping(false);
        lease.draft = null;
        lease.streamingId = null;
        lease.turnId = null;
        lease.cancelPending = false;
      }
    } catch {
      if (!ownsSend()) return;
      setMessages((prev) => prev.map((m) => m.id === agentMsg.id
        ? { ...m, notice: SEND_UNCERTAIN_NOTICE }
        : m));
    }
  }

  async function changeSession(action: "new" | "restore", sessionId?: string) {
    const lease = activeRef.current;
    if (!lease || lease.released || !lease.ready || !lease.historyReady || !lease.revision ||
        lease.serverBusy || lease.sessionActionPending || lease.turnId !== null || !sessionSupported || sessionUncertain) return;
    if (unconfirmedTurnRef.current && !window.confirm(ap.confirmDiscardUnconfirmed)) return;
    lease.sessionActionPending = true;
    lease.sessionActionRevision = lease.revision;
    setSessionActionPending(true);
    setSessionNotice("");
    try {
      const res = await authenticatedFetch(`${agentBase(lease.workspaceId)}/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId: lease.clientId, revision: lease.revision, action, ...(sessionId ? { sessionId } : {}) }),
        signal: lease.controller.signal,
      });
      if (lease.released || activeRef.current !== lease) return;
      const body = await res.json().catch(() => ({}));
      if (lease.released || activeRef.current !== lease) return;
      if (!res.ok) {
        lease.sessionActionRevision = null;
        const code = body?.error?.code;
        if (code === "SESSION_NOT_FOUND") setSessionNotice("noticeSessionExpired");
        else if (code === "AGENT_BUSY") setSessionNotice("noticeSessionChanged");
        else setSessionNotice("noticeSessionSwitchFailed");
        if (res.status >= 500) { lease.historyReady = false; setSessionUncertain(true); }
      } else if (body.switched !== true) {
        lease.sessionActionRevision = null;
      }
      // A successful in-place switch publishes its revision over SSE. That
      // snapshot owns the reset and transcript load; a late HTTP response must
      // not put an already-restored conversation back into loading.
    } catch {
      lease.sessionActionRevision = null;
      if (!lease.released && activeRef.current === lease) {
        lease.historyReady = false;
        setSessionUncertain(true);
        setSessionNotice("noticeSessionUnconfirmedSwitch");
      }
    } finally {
      lease.sessionActionPending = false;
      if (!lease.released && activeRef.current === lease) setSessionActionPending(false);
    }
  }

  async function stop() {
    const lease = activeRef.current;
    const turnId = lease?.turnId;
    if (!lease || lease.released || !turnId || lease.cancelPending) return;
    const previousPhase = phase;
    lease.cancelPending = true;
    setStopping(true);
    setPhase("stopping");
    const id = lease.streamingId;
    setMessages((prev) => prev.map((m) => m.id === id ? { ...m, phase: "stopping", notice: undefined } : m));
    try {
      const res = await authenticatedFetch(`${agentBase(lease.workspaceId)}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId: lease.clientId, turnId, revision: lease.revision }),
      });
      if (!res.ok) throw new Error("cancel failed");
    } catch {
      if (lease.released || activeRef.current !== lease || lease.turnId !== turnId || lease.recoveringTurnId === turnId) return;
      lease.cancelPending = false;
      setStopping(false);
      setPhase(previousPhase);
      setMessages((prev) => prev.map((m) => m.id === id ? { ...m, phase: previousPhase, notice: STOP_UNCERTAIN_NOTICE } : m));
    }
  }

  const turnUnconfirmed = messages.some((message) => message.streaming && (message.notice === SEND_UNCERTAIN_NOTICE || message.notice === STOP_UNCERTAIN_NOTICE));
  const workingLabel = phase === "uncertain" ? ap.statusUncertainTask : stopping ? ap.statusStopping : turnUnconfirmed ? ap.statusUncertainTask : phase === "retrying" ? ap.statusRetrying : phase === "compacting" ? ap.statusCompacting : ap.statusWorking;
  const statusLabel =
    conn === "open" ? (sessionMismatch ? ap.statusSessionSwitched : sessionUncertain ? ap.statusSessionUncertain : sessionSwitching || sessionActionPending ? ap.statusSessionSwitching : busy ? workingLabel : otherBusy ? ap.statusOtherBusy : historyState === "error" ? ap.statusHistoryError : historyState === "loading" ? ap.statusHistoryLoading : ap.statusIdle) :
    conn === "connecting" ? ap.statusConnecting :
    conn === "error" ? ap.statusConnError : conn === "stopped" ? ap.statusCloudOff : ap.statusOffline;
  const dotColor =
    conn === "open" ? (busy ? "bg-amber-500 animate-pulse motion-reduce:animate-none" : "bg-[#799b39]") :
    conn === "connecting" ? "bg-amber-500 animate-pulse motion-reduce:animate-none" : "bg-neutral-400";
  let latestAssistantId: number | null = null;
  for (const message of messages) if (message.role === "agent" && message.id !== welcome.id) latestAssistantId = message.id;

  return (
    <div className="flex h-full flex-col bg-[#fffefa]">
      {/* Panel header */}
      <div className="relative flex min-h-14 shrink-0 items-center justify-between gap-2 border-b border-[var(--brand-line)] bg-[var(--brand-paper)] px-4">
        <span className="flex shrink-0 items-center gap-2 whitespace-nowrap text-sm font-bold text-[var(--brand-ink)]">
          <span className="grid h-7 w-7 place-items-center rounded-md bg-[var(--brand-lime)] text-base" aria-hidden="true">✳</span>{ap.title}
        </span>
        <div className="flex min-w-0 items-center gap-1.5">
          <span role="status" aria-live="polite" title={statusLabel} className={`relative flex min-w-0 items-center gap-1.5 overflow-hidden rounded-full border px-2.5 py-1 text-xs ${conn === "open" && !busy && historyState === "ready" ? "border-[#b9cb91] bg-[#eff7dc] text-[#526a36] shadow-[0_0_0_3px_rgba(121,155,57,0.08)]" : "border-[#dce3d3] bg-white text-[var(--brand-muted)]"}`}>
            {conn === "open" && !busy && historyState === "ready" && <span aria-hidden="true" className="absolute inset-y-0 -left-1/2 w-1/2 animate-pulse bg-gradient-to-r from-transparent via-white/60 to-transparent motion-reduce:animate-none" />}
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotColor}`} />
            <span className="relative truncate">{statusLabel}</span>
          </span>
          {(conn === "error" || conn === "stopped" || (conn === "open" && busy && (phase === "uncertain" || turnUnconfirmed))) && canReconnect && (
            <button type="button" onClick={() => reconnectRef.current?.()} className="shrink-0 rounded-full border border-[var(--brand-line)] bg-white px-2.5 py-1 text-xs font-medium hover:bg-[var(--brand-paper)]">
              {conn === "stopped" ? ap.actionStartCloud : ap.actionReconnect}
            </button>
          )}
          {quota && quota.usedBytes !== null && (
            <span
              role="status"
              title={ap.quotaLabel({ used: formatBytes(quota.usedBytes), max: quota.maxBytes === null ? "—" : formatBytes(quota.maxBytes) })}
              className="flex shrink-0 items-center gap-1 rounded-full border border-[#dce3d3] bg-white px-2.5 py-1 text-xs text-[var(--brand-muted)]"
            >
              <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4.03 3 9 3s9-1.34 9-3V5"/><path d="M3 12c0 1.66 4.03 3 9 3s9-1.34 9-3"/></svg>
              <span className="whitespace-nowrap">{ap.quotaLabel({ used: formatBytes(quota.usedBytes), max: quota.maxBytes === null ? "—" : formatBytes(quota.maxBytes) })}</span>
            </span>
          )}
          <SessionMenu
            sessions={sessions}
            active={activeSession}
            busy={sessionActionPending || sessionSwitching}
            disabled={conn !== "open" || historyState !== "ready" || !sessionSupported || sessionUncertain || busy || otherBusy}
            onNew={() => void changeSession("new")}
            onRestore={(id) => void changeSession("restore", id)}
            onOpen={() => activeRef.current?.refreshHistory?.()}
          />
        </div>
        {(conn === "connecting" || (conn === "open" && (sessionSwitching || sessionActionPending || historyState === "loading"))) && (
          <div className={`pointer-events-none absolute inset-x-4 bottom-0 translate-y-full pt-2 ${conn === "connecting" || historyState === "loading" ? "hidden" : ""}`}>
            <div className="flex items-center gap-2 text-xs text-[var(--brand-muted)]" role="status" aria-live="polite">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500 motion-reduce:animate-none" />
              <span className="truncate">{stageLabel(ap, conn === "open" && historyState === "loading" ? "resuming" : agentStage)}</span>
            </div>
            <div className="mt-1 h-0.5 overflow-hidden rounded-full bg-[#e6ebdb]">
              <div className="h-full w-1/3 animate-pulse rounded-full bg-[#799b39] motion-reduce:animate-none" />
            </div>
          </div>
        )}
      </div>

      {/* Messages stay hidden until the agent is connected and its history is
        ready; the startup scene owns the whole chat area, not the input. */}
      {showBootScreen ? (
        <AgentBootScreen stage={conn === "open" && historyState === "loading" ? "resuming" : agentStage} />
      ) : (
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const el = event.currentTarget;
          stickToBottomRef.current = isStreaming || el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-5"
      >
        <div ref={scrollContentRef} className="space-y-4">
        {sessionUncertain && <p role="alert" className="text-sm text-red-600">{ap.alertSessionUncertain}</p>}
        {sessionNotice && <p role="alert" className="text-sm text-red-600">{ap[sessionNotice] as string}</p>}
        {historyState === "error" && <p role="alert" className="text-sm text-red-600">{ap.alertHistoryError}</p>}
        {historyActivityTruncated && <p className="text-xs text-[var(--brand-muted)]">{ap.alertHistoryTruncated}</p>}
        {messages.map((m) => {
          const key = activityKey(m);
          const expanded = activityOpen[key] ?? (m.id === latestAssistantId);
          return <div
            key={m.id}
            className={`flex ${m.role === "user" ? "justify-end" : "justify-start"}`}
          >
            <div
              className={`min-w-0 max-w-[90%] rounded-xl px-4 py-3 text-sm leading-relaxed ${
                m.role === "user"
                  ? "rounded-br-sm bg-[#f0ebfe] text-[#4b4268]"
                  : "rounded-bl-sm border border-[#e1e6d8] bg-[#f5f8ed] text-[#3d4637]"
              }`}
            >
              {!!m.activities?.length && (
                <div className={`${m.text || m.textKey || m.streaming ? "mb-2 border-b border-[#e1e6d8] pb-2 " : ""}text-xs text-[#66715c]`}>
                  <button type="button" aria-expanded={expanded} aria-controls={`activity-${m.id}`}
                    onClick={() => setActivityOpen((previous) => ({ ...previous, [key]: !expanded }))}
                    className="flex items-center gap-1 rounded text-left font-medium hover:text-[var(--brand-ink)]">
                    <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>{ap.activityToggle({ count: String(m.activities.length) })}
                  </button>
                  <section id={`activity-${m.id}`} hidden={!expanded} className="mt-1 space-y-1" aria-label={ap.activityRegion}>
                    {m.activities.map((activity) => {
                      const status = activity.status === "running" && (m.phase === "uncertain" || m.phase === "interrupted") ? "unknown" : activity.status;
                      const metrics = activityMetricsLabel(ap, activity.metrics);
                      return <div key={activity.id} className="flex items-start gap-1.5">
                        <span aria-hidden="true">{status === "running" ? "◌" : status === "failed" ? "!" : status === "unknown" ? "?" : "✓"}</span>
                        <div className="min-w-0 flex-1">
                          <div className="break-all">{activityLabel(ap, activity.name)}{activity.detail?.kind === "path" ? ` · ${activity.detail.value}` : ""} · {status === "running" ? ap.activityStatusRunning : status === "failed" ? ap.activityStatusFailed : status === "unknown" ? ap.activityStatusUnknown : ap.activityStatusDone}</div>
                          {metrics && <div className="mt-0.5 text-[var(--brand-muted)]">{metrics}</div>}
                          {activity.detail?.kind === "command" && <pre className="mt-1 whitespace-pre-wrap break-all rounded bg-white px-2 py-1 font-mono text-[var(--brand-ink)]">{activity.detail.value}</pre>}
                          {(activity.detailTruncated || activity.detail?.truncated) && <div className="mt-0.5">{ap.activityDetailTruncated}</div>}
                          {activity.detail?.escaped && <div className="mt-0.5">{ap.activityDetailEscaped}</div>}
                        </div>
                      </div>;
                    })}
                  </section>
                </div>
              )}
              {m.textKey ? (
                <div className="whitespace-pre-wrap break-words">{ap[m.textKey] as string}</div>
              ) : m.role === "user" ? (
                <div className="whitespace-pre-wrap break-words">{m.text}</div>
              ) : m.text ? (
                <AssistantMarkdown content={m.text} />
              ) : null}
              {m.streaming && m.text && (
                <span aria-hidden="true" className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-neutral-400 align-text-bottom motion-reduce:animate-none" />
              )}
              {m.streaming && !m.text && (
                <div className="text-[var(--brand-muted)]">
                  {m.phase === "stopping" ? ap.streamStopping : m.phase === "uncertain" || m.notice === SEND_UNCERTAIN_NOTICE || m.notice === STOP_UNCERTAIN_NOTICE ? ap.streamUncertain : m.phase === "retrying" ? ap.streamRetrying : m.phase === "compacting" ? ap.streamCompacting : ap.streamWorking}
                </div>
              )}
              {m.phase === "uncertain" && <p className="mt-2 text-xs text-red-600">{ap.alertTurnUncertain}</p>}
              {m.phase === "interrupted" && <p className="mt-2 text-xs text-red-600">{ap.alertTurnInterrupted}</p>}
              {m.phase === "stopped" && <p className="mt-2 text-xs text-neutral-500">{ap.alertTurnStopped}</p>}
              {m.phase === "failed" && !m.notice && !m.noticeText && <p className="mt-2 text-xs text-red-600">{ap.alertTurnFailed}</p>}
              {m.truncated && <p className="mt-2 text-xs text-neutral-500">{ap.alertTurnTruncated}</p>}
              {m.noticeText && <p className="mt-2 text-xs text-red-600">{m.noticeText}</p>}
              {!m.noticeText && m.notice && <p className="mt-2 text-xs text-red-600">{ap[m.notice] as string}</p>}
            </div>
          </div>;
        })}
        </div>
      </div>
      )}

      {/* Input */}
      <form
        className="shrink-0 border-t border-[var(--brand-line)] bg-[var(--brand-paper)] p-3"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        {busy && conn === "open" && phase !== "uncertain" && !sessionUncertain && !turnUnconfirmed && (
          <div data-assistant-waiting="" aria-hidden="true" className="mb-2 flex items-center gap-2 text-xs text-[var(--brand-muted)]">
            <svg viewBox="0 0 48 48" className="h-8 w-8 motion-safe:animate-bounce motion-reduce:animate-none" aria-hidden="true">
              <path d="M24 5v6" stroke="#42385f" strokeWidth="2.5" strokeLinecap="round" />
              <circle cx="24" cy="5" r="3" fill="#b9db70" />
              <rect x="6" y="11" width="36" height="30" rx="10" fill="#f0ebfe" stroke="#42385f" strokeWidth="2.5" />
              <circle cx="17" cy="23" r="2.5" fill="#42385f" /><circle cx="31" cy="23" r="2.5" fill="#42385f" />
              <path d="M19 31q5 5 10 0" fill="none" stroke="#42385f" strokeWidth="2.5" strokeLinecap="round" />
            </svg>
            <span>{workingLabel}…</span>
          </div>
        )}
        {attachments.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-1.5">
            {attachments.map((a) => (
              <span
                key={a.path}
                className={`inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs ${
                  a.status === "failed"
                    ? "border-red-200 bg-red-50 text-red-600"
                    : a.status === "uploading"
                      ? "border-amber-200 bg-amber-50 text-amber-700"
                      : "border-neutral-200 bg-neutral-50 text-neutral-600"
                }`}
              >
                <svg className="h-3 w-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l8.57-8.57A4 4 0 1118 8.84l-8.59 8.57a2 2 0 01-2.83-2.83l8.49-8.48" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <span className="min-w-0 break-all">
                  {a.name}
                  {a.status === "uploading" ? ` · ${ap.attachmentUploading}` : a.status === "failed" && a.error ? <span role="alert"> · {ap.attachmentFailedPrefix}{renderUploadError(ap, a.error)}</span> : ""}
                </span>
                <button
                  type="button"
                  onClick={() => removeAttachment(a.path)}
                  aria-label={ap.attachmentRemove({ name: a.name })}
                  className="shrink-0 rounded-full p-0.5 text-current opacity-60 hover:opacity-100"
                >
                  <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <path d="M18 6L6 18M6 6l12 12" strokeLinecap="round" />
                  </svg>
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="flex items-end gap-2 rounded-lg border border-[#cbd1c0] bg-white p-1.5 shadow-[3px_3px_0_#e5eada] focus-within:border-[var(--brand-purple)] focus-within:ring-2 focus-within:ring-[#e9e4fb]">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              const files = e.target.files;
              if (files?.length) void uploadFiles(files);
              e.target.value = ""; // allow re-selecting the same file
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={conn !== "open"}
            aria-label={ap.actionUpload}
            title={ap.actionUpload}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded text-neutral-500 hover:bg-neutral-100 hover:text-neutral-700 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" width="18" height="18">
              <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l8.57-8.57A4 4 0 1118 8.84l-8.59 8.57a2 2 0 01-2.83-2.83l8.49-8.48" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
            aria-label={ap.inputAriaLabel}
            rows={2}
            placeholder={conn !== "open" ? (conn === "connecting" ? ap.placeholderConnecting : conn === "error" ? ap.placeholderConnError : statusLabel) : sessionMismatch ? ap.placeholderSessionMismatch : busy ? ap.placeholderBusy : otherBusy ? ap.placeholderOtherBusy : ap.placeholderIdle}
            disabled={conn !== "open" || busy || otherBusy || sessionMismatch}
            className="min-w-0 flex-1 resize-none bg-transparent px-1.5 py-1 text-sm text-neutral-800 outline-none placeholder:text-neutral-400 disabled:cursor-not-allowed disabled:text-neutral-400"
          />
          <IconTooltip placement="top" label={phase === "uncertain" && busy ? ap.actionStopUncertain : stopping ? ap.statusStopping : ap.actionStop}>
            <button
              type="button"
              onClick={() => void stop()}
              disabled={!busy || stopping || phase === "uncertain"}
              aria-label={ap.actionStop}
              aria-busy={stopping}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-red-600 hover:bg-red-50 disabled:pointer-events-none disabled:opacity-40"
            >
              <svg viewBox="0 0 24 24" fill="currentColor" className="h-4 w-4" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1" /></svg>
            </button>
          </IconTooltip>
          <IconTooltip placement="top" label={ap.actionSend}>
            <button
              type="submit"
              aria-label={ap.actionSend}
              disabled={busy || otherBusy || sessionSwitching || sessionActionPending || sessionUncertain || sessionMismatch || !input.trim() || conn !== "open" || attachments.some((a) => a.status !== "ready")}
              className="brand-button h-9 w-9 shrink-0 p-0 disabled:pointer-events-none"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4" aria-hidden="true"><path d="M12 19V5m-6 6 6-6 6 6" /></svg>
            </button>
          </IconTooltip>
        </div>
        <p className="mt-1.5 px-0.5 text-[13px] text-neutral-400">
          {ap.inputHint}{maxFileBytes !== null ? ap.inputHintFileLimit({ limit: formatMebibytes(maxFileBytes) }) : ""}
        </p>
      </form>
    </div>
  );
}
