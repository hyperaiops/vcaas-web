import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { authConfig, SESSION_COOKIE } from "../app/lib/auth/config";
import { createSession, revokeSession } from "../app/lib/auth/store";
import { getPrisma } from "../app/lib/db";
import type { TreeResponse } from "../app/lib/workspace/types";
import { systemTestOrigin, useTestDatabase } from "./support/environment";

type WorkspaceList = { workspaces: { id: string; cloudComputer: string }[] };
type SessionList = {
  revision: string;
  active: string | null;
  resumeSessionId: string | null;
  sessions: { id: string; summary?: string }[];
};
type Transcript = { messages: { role: string; text: string }[] };
type Snapshot = { type: string; revision: string; busy: boolean; turn?: { id: string; text: string; phase: string } };
const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

async function request(origin: URL, path: string, init: RequestInit = {}, token?: string, timeout = 30_000) {
  const headers = new Headers(init.headers);
  if (token) headers.set("Cookie", `${SESSION_COOKIE}=${token}`);
  if (!["GET", "HEAD", "OPTIONS"].includes(init.method ?? "GET")) headers.set("Origin", authConfig().origin);
  return fetch(new URL(path, origin), { ...init, headers, redirect: "manual", signal: init.signal ?? AbortSignal.timeout(timeout) });
}

async function poll<T>(read: () => Promise<T>, accept: (value: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + 90_000;
  do {
    const value = await read();
    if (accept(value)) return value;
    await delay(1_000);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

// Read the real HTTP event stream. No mocked timers, WebSocket, K8s or model.
function snapshots(response: Response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    close: () => reader.cancel().catch(() => {}),
    async until(accept: (snapshot: Snapshot) => boolean): Promise<Snapshot> {
      const deadline = Date.now() + 180_000;
      while (true) {
        const end = buffer.indexOf("\n\n");
        if (end >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
          if (!data) continue;
          const event = JSON.parse(data) as Snapshot;
          if (event.type === "turn_snapshot" && accept(event)) return event;
          continue;
        }
        const remaining = deadline - Date.now();
        assert.ok(remaining > 0, "Timed out waiting for an agent SSE snapshot");
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const result = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Agent SSE timed out")), remaining); }),
          ]);
          assert.equal(result.done, false, "Agent SSE closed before the expected snapshot");
          buffer += decoder.decode(result.value, { stream: true }).replace(/\r\n/g, "\n");
        } finally {
          clearTimeout(timer);
        }
      }
    },
  };
}

test("HTTP entrypoints are healthy and private workspaces require login", async () => {
  const origin = systemTestOrigin();
  const health = await request(origin, "/api/healthz");
  assert.equal(health.status, 200);
  await health.body?.cancel();
  const anonymous = await request(origin, "/api/v1/workspaces");
  assert.equal(anonymous.status, 401);
  await anonymous.body?.cancel();
});

test("mainline: workspace files, streamed reply, session summary/restore and cloud lifecycle", { timeout: 900_000 }, async (t) => {
  useTestDatabase();
  const origin = systemTestOrigin();
  const issuer = authConfig().issuer;
  const prisma = await getPrisma();
  const run = randomUUID();
  const workspaceId = `system-test-${run}`;
  const subjects = [`system-test-owner-${run}`, `system-test-other-${run}`];
  let ownerToken: string | undefined;
  let mayHaveWorkspace = false;
  let stream: ReturnType<typeof snapshots> | undefined;
  const eventController = new AbortController();

  t.after(async () => {
    eventController.abort();
    await stream?.close();
    try {
      if (mayHaveWorkspace) {
        const response = await request(origin, `/api/v1/workspaces/${workspaceId}`, { method: "DELETE" }, ownerToken, 360_000);
        assert.ok([200, 404].includes(response.status), `Could not clean up temporary workspace ${workspaceId}: HTTP ${response.status}`);
        await response.body?.cancel();
        assert.equal(await prisma.workspace.findUnique({ where: { id: workspaceId } }), null);
        await prisma.workspaceId.deleteMany({ where: { id: workspaceId } });
      }
      const users = await prisma.authUser.findMany({ where: { issuer, subject: { in: subjects } }, select: { id: true } });
      await prisma.authSession.deleteMany({ where: { userId: { in: users.map((user) => user.id) } } });
      await prisma.authUser.deleteMany({ where: { issuer, subject: { in: subjects } } });
    } finally {
      await prisma.$disconnect();
    }
  });

  // Real sessions are fixtures, not a bypass in the application or a mock IdP.
  ownerToken = (await createSession(subjects[0], `System test ${run}`, "system-test-id-token", Math.floor(Date.now() / 1000) + 3600)).token;
  const otherToken = (await createSession(subjects[1], "Other system-test user", "system-test-other-token", Math.floor(Date.now() / 1000) + 3600)).token;
  async function api<T>(path: string, init: RequestInit = {}, expected = 200, token = ownerToken, timeout = 30_000): Promise<T> {
    const response = await request(origin, path, init, token, timeout);
    if (response.status !== expected) {
      await response.body?.cancel();
      assert.fail(`${init.method ?? "GET"} ${path}: expected HTTP ${expected}, received ${response.status}`);
    }
    return response.json() as Promise<T>;
  }
  const base = `/api/v1/workspaces/${workspaceId}`;
  const agent = `${base}/agent`;

  t.diagnostic("Create and isolate a temporary workspace; verify real bridge-backed file access");
  const before = await api<WorkspaceList>("/api/v1/workspaces");
  assert.deepEqual(before.workspaces, [], "The app must use the same test database and test auth settings as the runner");
  mayHaveWorkspace = true;
  await api("/api/v1/workspaces", post({ id: workspaceId, name: `System smoke ${run}` }), 201, ownerToken, 360_000);
  await api(base, {}, 404, otherToken);
  const file = "system-smoke.txt";
  const contents = `Persistent workspace file ${run}`;
  await api(`${base}/files/${file}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contents }) });
  const tree = await api<TreeResponse>(`${base}/tree`);
  assert.ok(tree.root.kind === "directory");
  const saved = tree.root.children[file];
  assert.ok(saved?.kind === "file");
  assert.equal(saved.contents, contents);

  t.diagnostic("Start the real PiWorker connection and consume an actual streamed agent turn");
  const lease = { clientId: randomUUID(), issuedAt: Date.now() };
  await api(`${agent}/start`, post(lease), 200, ownerToken, 360_000);
  stream = snapshots(await request(origin, `${agent}/events?clientId=${lease.clientId}`, { signal: eventController.signal }, ownerToken));
  const initial = await stream.until((snapshot) => !snapshot.busy && typeof snapshot.revision === "string");
  await poll(() => api<WorkspaceList>("/api/v1/workspaces"), (list) => list.workspaces.some((workspace) => workspace.id === workspaceId && workspace.cloudComputer === "on"), "cloud computer On");
  const turnId = randomUUID();
  const marker = `SMOKE_${run}`;
  const prompt = `${marker}: 只回复 ${marker}，不要调用工具，不要修改文件。`;
  await api(`${agent}/prompt`, post({ clientId: lease.clientId, turnId, message: prompt, revision: initial.revision }));
  const completed = await stream.until((snapshot) => snapshot.turn?.id === turnId && !snapshot.busy);
  assert.equal(completed.turn?.phase, "done");
  assert.ok(completed.turn?.text.includes(marker), "The streamed assistant reply must be visible to the client");

  t.diagnostic("Verify the first-question summary is persisted, then create and restore sessions");
  const listPath = `${agent}/session?clientId=${lease.clientId}`;
  const first = await poll(() => api<SessionList>(listPath), (list) => list.sessions.some((session) => session.id === list.active && session.summary?.includes(marker)), "persisted session summary");
  const firstSession = first.sessions.find((session) => session.id === first.active)!;
  await poll(
    () => prisma.agentSession.findUnique({ where: { workspaceId_sessionId: { workspaceId, sessionId: firstSession.id } } }),
    (summary) => !!summary?.summary.includes(marker),
    "summary stored in MySQL, not only returned by the live bridge",
  );
  const transcriptPath = `${listPath}&sessionId=${firstSession.id}`;
  const original = await api<Transcript>(transcriptPath);
  assert.ok(original.messages.some((message) => message.role === "user" && message.text.includes(marker)));
  assert.ok(original.messages.some((message) => message.role === "assistant" && message.text.includes(marker)));

  const fresh = await api<{ switched: boolean; revision: string }>(`${agent}/session`, post({ clientId: lease.clientId, revision: first.revision, action: "new" }));
  assert.equal(fresh.switched, true);
  await stream.until((snapshot) => snapshot.revision === fresh.revision);
  const empty = await api<SessionList>(listPath);
  assert.equal(empty.resumeSessionId, null);
  assert.notEqual(empty.active, firstSession.id, "A new empty session must not masquerade as the latest saved session");
  const restored = await api<{ switched: boolean; revision: string }>(`${agent}/session`, post({ clientId: lease.clientId, revision: empty.revision, action: "restore", sessionId: firstSession.id }));
  assert.equal(restored.switched, true);
  await stream.until((snapshot) => snapshot.revision === restored.revision);
  const restoredList = await api<SessionList>(listPath);
  assert.equal(restoredList.active, firstSession.id);
  assert.equal(restoredList.sessions.find((session) => session.id === firstSession.id)?.summary, firstSession.summary);
  assert.deepEqual((await api<Transcript>(transcriptPath)).messages, original.messages, "Restored user and assistant text must match the saved conversation");

  t.diagnostic("Stop compute without deleting files, then delete only the temporary workspace and revoke login");
  await api(`${agent}/stop`, post(lease), 200, ownerToken, 360_000);
  await stream.close();
  eventController.abort();
  await poll(() => api<WorkspaceList>("/api/v1/workspaces"), (list) => list.workspaces.some((workspace) => workspace.id === workspaceId && workspace.cloudComputer === "off"), "cloud computer Off");
  assert.ok(await prisma.workspace.findUnique({ where: { id: workspaceId } }), "Stopping compute must preserve the workspace");
  await api(base, { method: "DELETE" }, 200, ownerToken, 360_000);
  assert.equal(await prisma.workspace.findUnique({ where: { id: workspaceId } }), null);
  assert.equal(await prisma.agentSession.count({ where: { workspaceId } }), 0);
  assert.ok(!(await api<WorkspaceList>("/api/v1/workspaces")).workspaces.some((workspace) => workspace.id === workspaceId));
  await prisma.workspaceId.deleteMany({ where: { id: workspaceId } });
  mayHaveWorkspace = false;
  await revokeSession(ownerToken);
  await api("/api/v1/workspaces", {}, 401);
});
