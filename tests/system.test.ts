import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { authConfig, SESSION_COOKIE } from "../app/lib/auth/config";
import { createSession, revokeSession } from "../app/lib/auth/store";
import { getPrisma } from "../app/lib/db";
import { encryptDeploymentSecret } from "../app/lib/deployment/crypto";
import { validateSshTarget } from "../app/lib/deployment/ssh-target";
import type { TreeResponse } from "../app/lib/workspace/types";
import { systemTestOrigin, useTestDatabase } from "./support/environment";

type WorkspaceList = { workspaces: { id: string; name: string; cloudComputer: string }[] };
type SessionList = {
  revision: string;
  active: string | null;
  resumeSessionId: string | null;
  sessions: { id: string; summary?: string }[];
};
type Transcript = { messages: { role: string; text: string }[] };
type Snapshot = { type: string; revision: string; stage: string; busy: boolean; turn?: { id: string; text: string; phase: string } };
type Server = { id: string; name: string; host: string; port: number; sshUser: string; publicKey: string; hostKey: string | null };
type Configuration = { serverId: string; appName: string; domain: string; mode: "STATIC" | "SSR"; letsencryptEmail: string; version: number; environment: { name: string; kind: "runtime" | "build" }[] };
type SettingsConfiguration = Omit<Configuration, "environment"> & { environment: { name: string; value: string; source: string }[] };
type Keypair = { publicKey: string };
const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const put = (body: unknown): RequestInit => ({ ...post(body), method: "PUT" });

function assertNoSecrets(response: unknown, secrets: string[]) {
  const serialized = JSON.stringify(response);
  for (const secret of secrets.filter(Boolean)) {
    assert.ok(!serialized.includes(JSON.stringify(secret).slice(1, -1)), "A GET response exposed a secret value");
  }
}

async function request(origin: URL, path: string, init: RequestInit = {}, token?: string, timeout = 30_000) {
  const headers = new Headers(init.headers);
  if (token) headers.set("Cookie", `${SESSION_COOKIE}=${token}`);
  if (!["GET", "HEAD", "OPTIONS"].includes(init.method ?? "GET") && !headers.has("Origin")) headers.set("Origin", authConfig().origin);
  return fetch(new URL(path, origin), { ...init, headers, redirect: "manual", signal: init.signal ?? AbortSignal.timeout(timeout) });
}

function legacyKeyEnvelope(pkcs8: string, ownerId: string, serverId: string): string {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
  const previousKey = process.env.DEPLOYMENT_SECRET_PUBLIC_KEY;
  const previousId = process.env.DEPLOYMENT_SECRET_KEY_ID;
  try {
    process.env.DEPLOYMENT_SECRET_PUBLIC_KEY = publicKey.export({ type: "spki", format: "pem" }).toString();
    process.env.DEPLOYMENT_SECRET_KEY_ID = "system-test";
    return encryptDeploymentSecret(pkcs8, { ownerId, resourceType: "server", resourceId: serverId, purpose: "ssh-private-key" });
  } finally {
    if (previousKey === undefined) delete process.env.DEPLOYMENT_SECRET_PUBLIC_KEY;
    else process.env.DEPLOYMENT_SECRET_PUBLIC_KEY = previousKey;
    if (previousId === undefined) delete process.env.DEPLOYMENT_SECRET_KEY_ID;
    else process.env.DEPLOYMENT_SECRET_KEY_ID = previousId;
  }
}

function assertMatchingKeypair(pair: Keypair, storedPkcs8: string) {
  assert.match(storedPkcs8, /^-----BEGIN PRIVATE KEY-----/);
  const publicJwk = createPublicKey(createPrivateKey(storedPkcs8)).export({ format: "jwk" });
  assert.equal(publicJwk.crv, "Ed25519");
  assert.ok(publicJwk.x);
  const [algorithm, publicBlob] = pair.publicKey.split(" ");
  assert.equal(algorithm, "ssh-ed25519");
  const encoded = Buffer.from(publicBlob, "base64");
  assert.equal(encoded.length, 51);
  assert.equal(encoded.readUInt32BE(0), 11);
  assert.equal(encoded.subarray(4, 15).toString(), "ssh-ed25519");
  assert.equal(encoded.readUInt32BE(15), 32);
  assert.deepEqual(encoded.subarray(19), Buffer.from(publicJwk.x, "base64url"));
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
  const anonymousServers = await request(origin, "/api/v1/deployment/servers");
  assert.equal(anonymousServers.status, 401);
  await anonymousServers.body?.cancel();
});

test("SSH targets are validated before connection without resolving unsafe literals", async () => {
  const resolver = {
    resolve4: async (name: string) => { assert.equal(name, "server.example.com."); return ["8.8.8.8"]; },
    resolve6: async (name: string) => { assert.equal(name, "server.example.com."); return ["2606:4700:4700::1111"]; },
  };
  assert.deepEqual(await validateSshTarget("server.example.com", 22, resolver), { hostname: "server.example.com", port: 22, address: "8.8.8.8", family: 4 });
  assert.equal((await validateSshTarget("8.8.8.8", 22, resolver)).address, "8.8.8.8");
  assert.equal((await validateSshTarget("2606:4700:4700::1111", 22, resolver)).family, 6);
  for (const host of ["127.0.0.1", "10.0.0.1", "192.168.1.1", "::1", "fc00::1"]) {
    await assert.rejects(validateSshTarget(host, 22, resolver), /Unsafe DNS address/);
  }
  await assert.rejects(validateSshTarget("server.example.com", 22, { ...resolver, resolve4: async () => ["8.8.8.8", "127.0.0.1"] }), /Unsafe DNS address/);
});

test("mainline: workspace files, streamed reply, session summary/restore and cloud lifecycle", { timeout: 900_000 }, async (t) => {
  useTestDatabase();
  const origin = systemTestOrigin();
  const issuer = authConfig().issuer;
  const prisma = await getPrisma();
  const run = randomUUID();
  const workspaceId = `system-test-${run}`;
  const subjects = [`system-test-owner-${run}`, `system-test-other-${run}`];
  const resources: { ownerToken?: string; stream?: ReturnType<typeof snapshots> } = {};
  let mayHaveWorkspace = false;
  const eventController = new AbortController();

  t.after(async () => {
    eventController.abort();
    await resources.stream?.close();
    try {
      if (mayHaveWorkspace) {
        const response = await request(origin, `/api/v1/workspaces/${workspaceId}`, { method: "DELETE" }, resources.ownerToken, 360_000);
        assert.ok([200, 404].includes(response.status), `Could not clean up temporary workspace ${workspaceId}: HTTP ${response.status}`);
        await response.body?.cancel();
        assert.equal(await prisma.workspace.findUnique({ where: { id: workspaceId } }), null);
        await prisma.workspaceId.deleteMany({ where: { id: workspaceId } });
      }
      const users = await prisma.authUser.findMany({ where: { issuer, subject: { in: subjects } }, select: { id: true } });
      const userIds = users.map((user) => user.id);
      // Also remove servers if an assertion fails before their normal API cleanup.
      await prisma.server.deleteMany({ where: { ownerId: { in: userIds } } });
      assert.equal(await prisma.serverSecret.count({ where: { ownerId: { in: userIds } } }), 0);
      assert.equal(await prisma.deploymentSecret.count({ where: { ownerId: { in: userIds } } }), 0);
      await prisma.authSession.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.authUser.deleteMany({ where: { issuer, subject: { in: subjects } } });
    } finally {
      await prisma.$disconnect();
    }
  });

  // Real sessions are fixtures, not a bypass in the application or a mock IdP.
  const ownerToken = (await createSession(subjects[0], `System test ${run}`, "system-test-id-token", Math.floor(Date.now() / 1000) + 3600)).token;
  resources.ownerToken = ownerToken;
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
  const customName = `我的自定义项目 ${run}`;
  const patch = (name: unknown): RequestInit => ({ ...post({ name }), method: "PATCH" });
  await api(base, patch("other user's change"), 404, otherToken);
  assert.deepEqual(await api(base, patch(customName)), { apiVersion: "v1", workspace: { id: workspaceId, name: customName } });
  const renamed = (await api<WorkspaceList>("/api/v1/workspaces")).workspaces.find((item) => item.id === workspaceId);
  assert.equal(renamed?.name, customName);
  await api(base, patch("   "), 400);
  await api(base, patch("other user's change"), 404, otherToken);
  assert.equal((await prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId } })).name, customName);
  await api(`${base}/deployment`, {}, 404, otherToken);
  const deployment = await api<{ configuration: null }>(`${base}/deployment`);
  assert.equal(deployment.configuration, null);

  t.diagnostic("Save generated SSH keys and deployment variables; verify isolation and secret lifecycle");
  const serversPath = "/api/v1/deployment/servers";
  const serverInput = { name: `System server ${run}`, host: "server.example.com", port: 22, sshUser: "deploy" };
  const { server } = await api<{ server: Server }>(serversPath, post(serverInput), 201);
  const { server: otherServer } = await api<{ server: Server }>(serversPath, post(serverInput), 201, otherToken);
  const owner = await prisma.authUser.findUniqueOrThrow({ where: { issuer_subject: { issuer, subject: subjects[0] } } });
  const storedKey = await prisma.serverSecret.findFirstOrThrow({ where: { serverId: server.id, ownerId: owner.id, purpose: "ssh-private-key" } });
  const otherKey = await prisma.serverSecret.findFirstOrThrow({ where: { serverId: otherServer.id, purpose: "ssh-private-key" } });
  const keyPath = `${serversPath}/${server.id}/keypair`;
  const setupPath = `${serversPath}/${server.id}/setup`;
  async function sensitive<T>(path: string, init: RequestInit, expected = 200, token = ownerToken): Promise<T> {
    const response = await request(origin, path, init, token);
    assert.equal(response.status, expected, `${init.method} ${path}`);
    assert.match(response.headers.get("cache-control") ?? "", /\bno-store\b/i);
    return response.json() as Promise<T>;
  }
  const invalidOrigin = { ...post({}), headers: { "Content-Type": "application/json", Origin: "https://untrusted.invalid" } };
  await sensitive(`${keyPath}/read`, invalidOrigin, 403);
  await sensitive(setupPath, invalidOrigin, 403);
  await sensitive(setupPath, post({}), 404, otherToken);
  const badSetupScript = await request(origin, "/api/v1/deployment/setup.sh?token=invalid");
  assert.equal(badSetupScript.status, 404);
  assert.match(badSetupScript.headers.get("cache-control") ?? "", /\bno-store\b/i);
  await badSetupScript.body?.cancel();
  if (authConfig().origin.startsWith("https://")) {
    const setup = await sensitive<{ command: string; expiresInSeconds: number }>(setupPath, post({}));
    assert.equal(setup.expiresInSeconds, 900);
    assertNoSecrets(setup, [storedKey.value]);
    const match = /'(https:\/\/[^']+\/api\/v1\/deployment\/setup\.sh\?token=[A-Za-z0-9_.-]+(?:&enrollment=[A-Za-z0-9_-]+)?)'/.exec(setup.command);
    assert.ok(match);
    const url = new URL(match[1]);
    assert.ok(url.searchParams.get("enrollment"));
    const script = await request(origin, url.pathname + url.search);
    assert.equal(script.status, 200);
    const body = await script.text();
    assert.ok(body.includes(`key='${server.publicKey}'`));
    assert.ok(body.includes(`printf '%s\\n' '${server.publicKey}' | sudo dokku ssh-keys:add admin`));
    assert.ok(body.includes("sudo DOKKU_TAG=v0.38.34 bash bootstrap.sh"));
    assert.ok(body.includes("/api/v1/deployment/host-enrollment"));
    assert.ok(body.includes("dokku version"));
    assert.ok(body.includes("docker info"));
    assert.ok(!body.includes(storedKey.value));
  } else {
    await sensitive(setupPath, post({}), 503);
  }
  const anonymousKey = await request(origin, `${keyPath}/read`, post({}));
  assert.equal(anonymousKey.status, 401);
  assert.match(anonymousKey.headers.get("cache-control") ?? "", /\bno-store\b/i);
  await anonymousKey.body?.cancel();
  const missingOrigin = await fetch(new URL(`${keyPath}/read`, origin), { ...post({}), headers: { "Content-Type": "application/json", Cookie: `${SESSION_COOKIE}=${ownerToken}` }, redirect: "manual" });
  assert.equal(missingOrigin.status, 403);
  assert.match(missingOrigin.headers.get("cache-control") ?? "", /\bno-store\b/i);
  await missingOrigin.body?.cancel();
  const readKey = await sensitive<Keypair>(`${keyPath}/read`, post({}));
  assert.deepEqual(readKey, { publicKey: server.publicKey });
  assertMatchingKeypair(readKey, storedKey.value);
  assertNoSecrets(await sensitive(`${keyPath}/read`, post({}), 404, otherToken), [storedKey.value]);
  assertNoSecrets(await sensitive(`${keyPath}/reset`, post({ expectedPublicKey: server.publicKey }), 404, otherToken), [storedKey.value]);
  await sensitive(`${keyPath}/reset`, { ...post({ expectedPublicKey: server.publicKey }), headers: { "Content-Type": "application/json", Origin: "https://untrusted.invalid" } }, 403);

  // Until remote revocation is recoverable, even concurrent attempts must fail
  // without rotating the local pair or claiming that the server was changed.
  const beforeServer = await prisma.server.findUniqueOrThrow({ where: { id: server.id } });
  const resets = await Promise.all([0, 1].map(() => request(origin, `${keyPath}/reset`, post({ expectedPublicKey: server.publicKey }), ownerToken)));
  assert.deepEqual(resets.map((response) => response.status), [503, 503]);
  for (const response of resets) {
    assert.match(response.headers.get("cache-control") ?? "", /\bno-store\b/i);
    const result = await response.json();
    assert.equal(result.error.code, "KEYPAIR_RESET_UNAVAILABLE");
    assertNoSecrets(result, [storedKey.value]);
  }
  assert.deepEqual(await prisma.server.findUniqueOrThrow({ where: { id: server.id } }), beforeServer);
  assert.deepEqual(await prisma.serverSecret.findFirstOrThrow({ where: { serverId: server.id, ownerId: owner.id, purpose: "ssh-private-key" } }), storedKey);
  assert.deepEqual(await sensitive<Keypair>(`${keyPath}/read`, post({})), { publicKey: server.publicKey });
  await sensitive(`${keyPath}/reset`, post({ expectedPublicKey: otherServer.publicKey }), 409);

  // Invalid and historical encrypted/opaque data must not be silently replaced.
  const keyWhere = { serverId_ownerId_purpose: { serverId: server.id, ownerId: owner.id, purpose: "ssh-private-key" } };
  for (const value of [legacyKeyEnvelope(storedKey.value, owner.id, server.id), "-----BEGIN PRIVATE KEY-----\ninvalid\n-----END PRIVATE KEY-----\n", otherKey.value]) {
    await prisma.serverSecret.update({ where: keyWhere, data: { value } });
    const beforeSecret = await prisma.serverSecret.findUniqueOrThrow({ where: keyWhere });
    await sensitive(`${keyPath}/read`, post({}), 409);
    await sensitive(setupPath, post({}), 409);
    await sensitive(`${keyPath}/reset`, post({ expectedPublicKey: server.publicKey }), 409);
    assert.deepEqual(await prisma.server.findUniqueOrThrow({ where: { id: server.id } }), beforeServer);
    assert.deepEqual(await prisma.serverSecret.findUniqueOrThrow({ where: keyWhere }), beforeSecret);
  }
  await prisma.serverSecret.update({ where: keyWhere, data: { value: storedKey.value } });
  const ownerServers = await api<{ servers: Server[] }>(serversPath);
  const otherServers = await api<{ servers: Server[] }>(serversPath, {}, 200, otherToken);
  assert.deepEqual(ownerServers.servers.map((item) => item.id), [server.id]);
  assert.deepEqual(otherServers.servers.map((item) => item.id), [otherServer.id]);
  assert.deepEqual(Object.keys(ownerServers.servers[0]).sort(), ["host", "hostKey", "id", "name", "port", "publicKey", "sshUser"].sort());
  assertNoSecrets({ server, otherServer, ownerServers, otherServers }, [storedKey.value, otherKey.value]);
  await api(`${serversPath}/${server.id}`, { method: "DELETE" }, 404, otherToken);
  for (const [index, host] of ["8.8.8.8", "2606:4700:4700::1111", "127.0.0.1", "10.0.0.1"].entries()) {
    const { server: savedServer } = await api<{ server: Server }>(serversPath, post({ ...serverInput, name: `host-${index}-${run}`, host }), 201);
    assert.equal(savedServer.host, host);
    if (host === "127.0.0.1") {
      const checkPath = `${serversPath}/${savedServer.id}/connection`;
      await sensitive(checkPath, invalidOrigin, 403);
      await sensitive(checkPath, post({}), 404, otherToken);
      await sensitive(checkPath, post({ confirmFingerprint: "invalid" }), 400);
      assert.deepEqual(await sensitive(checkPath, post({})), { status: "unsafe_target" });
      assert.equal((await prisma.server.findUniqueOrThrow({ where: { id: savedServer.id } })).hostKey, null);
    }
    await api(`${serversPath}/${savedServer.id}`, { method: "DELETE" });
  }

  const firstValue = `runtime-secret-${run}\n第二行`;
  const buildValue = `build-secret-${run}`;
  const replacement = `replacement-secret-${run}`;
  const emptyBefore = `will-be-empty-${run}`;
  const secretValues = [firstValue, buildValue, replacement, emptyBefore, storedKey.value];
  const appName = `test-${run}`;
  const settings = { serverId: server.id, appName, domain: `${appName}.example.com`, mode: "SSR", letsencryptEmail: "devops@vibe-coding.host" };
  const deploymentPath = `${base}/deployment`;
  assert.deepEqual(await sensitive(`${deploymentPath}/settings/read`, post({})), { configuration: null });
  const initialEnvironment = [
    { name: "KEEP", kind: "runtime", value: firstValue },
    { name: "REMOVE", kind: "build", value: buildValue },
    { name: "EMPTY", kind: "runtime", value: emptyBefore },
    { name: "INITIALLY_EMPTY", kind: "build", value: "" },
  ];
  await api(deploymentPath, put({ ...settings, version: null, environment: initialEnvironment }), 404, otherToken);
  assert.deepEqual(await api(deploymentPath, put({ ...settings, letsencryptEmail: "ignored@example.com", version: null, environment: initialEnvironment })), { saved: true, version: 1 });
  const configRow = await prisma.workspaceDeployment.findFirstOrThrow({ where: { workspaceId, ownerId: owner.id } });
  assert.equal(configRow.acmeEmail, "devops@vibe-coding.host");
  async function secretRows() {
    const rows = await prisma.deploymentSecret.findMany({ where: { deploymentId: configRow.id, ownerId: owner.id }, orderBy: { purpose: "asc" } });
    return Object.fromEntries(rows.map((row) => [row.purpose, row.value]));
  }
  assert.deepEqual(await secretRows(), { "env:runtime:KEEP": firstValue, "env:build:REMOVE": buildValue, "env:runtime:EMPTY": emptyBefore, "env:build:INITIALLY_EMPTY": "" });
  async function readConfiguration(expectedEnvironment: Configuration["environment"], version: number) {
    const response = await api<{ configuration: Configuration }>(deploymentPath);
    assertNoSecrets(response, secretValues);
    assert.deepEqual(response.configuration, { ...settings, version, environment: expectedEnvironment });
  }
  const initialMetadata: Configuration["environment"] = [
    { name: "INITIALLY_EMPTY", kind: "build" }, { name: "REMOVE", kind: "build" },
    { name: "EMPTY", kind: "runtime" }, { name: "KEEP", kind: "runtime" },
  ];
  await readConfiguration(initialMetadata, 1);
  await api(deploymentPath, {}, 404, otherToken);
  await api(deploymentPath, put({ ...settings, serverId: otherServer.id, version: 1, environment: initialEnvironment }), 404);
  // Omitted values preserve existing secrets; a supplied empty value replaces one.
  const updatedEnvironment = [
    { name: "KEEP", kind: "runtime" },
    { name: "REMOVE", kind: "build", value: replacement },
    { name: "EMPTY", kind: "runtime", value: "" },
    { name: "INITIALLY_EMPTY", kind: "build" },
  ];
  assert.deepEqual(await api(deploymentPath, put({ ...settings, version: 1, environment: updatedEnvironment })), { saved: true, version: 2 });
  assert.deepEqual(await secretRows(), { "env:runtime:KEEP": firstValue, "env:build:REMOVE": replacement, "env:runtime:EMPTY": "", "env:build:INITIALLY_EMPTY": "" });
  await readConfiguration(initialMetadata, 2);
  // An omitted entry is deleted; changing a nonempty secret persists its replacement.
  const reducedEnvironment = [
    { name: "KEEP", kind: "runtime", value: replacement },
    { name: "EMPTY", kind: "runtime" },
    { name: "INITIALLY_EMPTY", kind: "build" },
  ];
  assert.deepEqual(await api(deploymentPath, put({ ...settings, version: 2, environment: reducedEnvironment })), { saved: true, version: 3 });
  assert.deepEqual(await secretRows(), { "env:runtime:KEEP": replacement, "env:runtime:EMPTY": "", "env:build:INITIALLY_EMPTY": "" });
  await readConfiguration(initialMetadata.filter((item) => item.name !== "REMOVE"), 3);
  assert.deepEqual(await api(deploymentPath, put({ ...settings, version: 3, environment: [] })), { saved: true, version: 4 });
  assert.deepEqual(await secretRows(), {});
  await readConfiguration([], 4);
  // Seed legacy build and runtime rows, plus an unmanaged purpose from a future/older feature.
  assert.deepEqual(await api(deploymentPath, put({ ...settings, version: 4, environment: [
    { name: "KEEP_OLD", kind: "runtime", value: firstValue },
    { name: "REMOVE_OLD", kind: "build", value: buildValue },
    { name: "EMPTY_OLD", kind: "runtime", value: emptyBefore },
  ] })), { saved: true, version: 5 });
  const unknownValue = `unmanaged-secret-${run}`;
  secretValues.push(unknownValue);
  const now = new Date().toISOString();
  await prisma.deploymentSecret.create({ data: { deploymentId: configRow.id, ownerId: owner.id, purpose: "env:future:KEEP", value: unknownValue, createdAt: now, updatedAt: now } });
  const settingsPath = `${deploymentPath}/settings`;
  const readPath = `${settingsPath}/read`;
  const legacyRows = await secretRows();
  await sensitive(readPath, invalidOrigin, 403);
  const anonymousSettings = await request(origin, readPath, post({}));
  assert.equal(anonymousSettings.status, 401);
  assert.match(anonymousSettings.headers.get("cache-control") ?? "", /\bno-store\b/i);
  await anonymousSettings.body?.cancel();
  assertNoSecrets(await sensitive(readPath, post({}), 404, otherToken), secretValues);
  await sensitive(settingsPath, put({ ...settings, version: 5, environment: [] }), 404, otherToken);
  await sensitive(settingsPath, put({ ...settings, serverId: otherServer.id, version: 5, environment: [] }), 404);
  await api(deploymentPath, put({ ...settings, domain: "wrong.example.com", version: 5, environment: [] }), 400);
  const oldSettings = await sensitive<{ configuration: SettingsConfiguration }>(readPath, post({}));
  assert.deepEqual(oldSettings.configuration, { ...settings, version: 5, environment: [
    { name: "REMOVE_OLD", value: buildValue, source: "env:build:REMOVE_OLD" },
    { name: "EMPTY_OLD", value: emptyBefore, source: "env:runtime:EMPTY_OLD" },
    { name: "KEEP_OLD", value: firstValue, source: "env:runtime:KEEP_OLD" },
  ] });
  const updated = [
    { name: "KEEP_OLD", value: replacement, source: "env:runtime:KEEP_OLD" },
    { name: "EMPTY_OLD", value: "", source: "env:runtime:EMPTY_OLD" },
    { name: "NEW_EMPTY", value: "" },
    { name: "RENAMED", value: firstValue, source: "env:build:REMOVE_OLD" },
  ];
  await sensitive(settingsPath, put({ ...settings, version: 4, environment: updated }), 409);
  await sensitive(settingsPath, put({ ...settings, version: 5, environment: [updated[0], { name: "keep_old", value: "duplicate" }] }), 400);
  await sensitive(settingsPath, put({ ...settings, version: 5, environment: [{ name: "A", value: "a", source: "env:runtime:KEEP_OLD" }, { name: "B", value: "b", source: "env:runtime:KEEP_OLD" }] }), 400);
  await sensitive(settingsPath, put({ ...settings, version: 5, environment: [{ name: "BAD", value: "x", source: "env:runtime:MISSING" }] }), 409);
  assert.deepEqual(await secretRows(), legacyRows, "Rejected writes must preserve old and unknown data");
  assert.deepEqual(await sensitive<{ configuration: SettingsConfiguration }>(readPath, post({})), oldSettings);
  // The simplified editor omits the legacy mode and per-project email fields.
  assert.deepEqual(await sensitive(settingsPath, put({ serverId: server.id, domain: settings.domain, version: 5, environment: updated })), { saved: true, version: 6, appName });
  assert.deepEqual(await secretRows(), { "env:future:KEEP": unknownValue, "env:runtime:KEEP_OLD": replacement, "env:runtime:EMPTY_OLD": "", "env:build:NEW_EMPTY": "", "env:build:RENAMED": firstValue });
  const newSettings = await sensitive<{ configuration: SettingsConfiguration }>(readPath, post({}));
  assert.deepEqual(newSettings.configuration, { ...settings, version: 6, environment: [
    { name: "NEW_EMPTY", value: "", source: "env:build:NEW_EMPTY" },
    { name: "RENAMED", value: firstValue, source: "env:build:RENAMED" },
    { name: "EMPTY_OLD", value: "", source: "env:runtime:EMPTY_OLD" },
    { name: "KEEP_OLD", value: replacement, source: "env:runtime:KEEP_OLD" },
  ] });
  await readConfiguration([
    { name: "NEW_EMPTY", kind: "build" }, { name: "RENAMED", kind: "build" },
    { name: "EMPTY_OLD", kind: "runtime" }, { name: "KEEP_OLD", kind: "runtime" },
  ], 6);
  // A second save uses the new source returned after rename, including a multiline value.
  assert.deepEqual(await sensitive(settingsPath, put({ ...settings, version: 6, environment: newSettings.configuration.environment })), { saved: true, version: 7, appName });
  assert.deepEqual(await sensitive<{ configuration: SettingsConfiguration }>(readPath, post({})), { configuration: { ...newSettings.configuration, version: 7 } });
  assert.equal((await secretRows())["env:build:RENAMED"], firstValue);
  // Removing entries deletes only managed values, never the unknown purpose.
  assert.deepEqual(await sensitive(settingsPath, put({ ...settings, version: 7, environment: [{ name: "EMPTY_OLD", value: "", source: "env:runtime:EMPTY_OLD" }] })), { saved: true, version: 8, appName });
  assert.deepEqual(await secretRows(), { "env:future:KEEP": unknownValue, "env:runtime:EMPTY_OLD": "" });
  await readConfiguration([{ name: "EMPTY_OLD", kind: "runtime" }], 8);
  const derivedAppName = `renamed-${run}`;
  assert.deepEqual(await sensitive(settingsPath, put({ ...settings, appName: "ignored-old-name", domain: `${derivedAppName}.example.com`, version: 8, environment: [{ name: "EMPTY_OLD", value: "", source: "env:runtime:EMPTY_OLD" }] })), { saved: true, version: 9, appName: derivedAppName });
  const derived = await sensitive<{ configuration: SettingsConfiguration }>(readPath, post({}));
  assert.equal(derived.configuration.appName, derivedAppName);
  assert.equal(derived.configuration.domain, `${derivedAppName}.example.com`);
  assert.equal(derived.configuration.version, 9);
  assertNoSecrets(await api(deploymentPath), secretValues);

  const file = "system-smoke.txt";
  const contents = `Persistent workspace file ${run}`;
  await api(`${base}/files/${file}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contents }) });
  const tree = await api<TreeResponse>(`${base}/tree`);
  assert.ok(tree.root.kind === "directory");
  const saved = tree.root.children[file];
  assert.ok(saved?.kind === "file");
  assert.equal(saved.contents, contents);

  t.diagnostic("Start the real PiWorker connection and consume an actual streamed agent turn");
  const originalLease = { clientId: randomUUID(), issuedAt: Date.now() };
  const openStream = async (clientId: string) => {
    const stream = snapshots(await request(origin, `${agent}/events?clientId=${clientId}`, { signal: eventController.signal }, ownerToken));
    resources.stream = stream;
    return stream;
  };
  await api(`${agent}/start`, post(originalLease), 200, ownerToken, 360_000);
  let stream = await openStream(originalLease.clientId);
  const initial = await stream.until((snapshot) => snapshot.stage === "ready" && !snapshot.busy && typeof snapshot.revision === "string");
  await poll(() => api<WorkspaceList>("/api/v1/workspaces"), (list) => list.workspaces.some((workspace) => workspace.id === workspaceId && workspace.cloudComputer === "on"), "cloud computer On");
  const delayedTurnId = randomUUID();
  await api(`${agent}/start`, post({ ...originalLease, existingOnly: true, recoveringTurnId: delayedTurnId }));
  await api(`${agent}/cancel`, post({ clientId: originalLease.clientId, turnId: delayedTurnId }));
  const discarded = await api<{ error: { code: string } }>(`${agent}/prompt`, post({ clientId: originalLease.clientId, turnId: delayedTurnId, message: "This delayed prompt must not run" }), 409);
  assert.equal(discarded.error.code, "TURN_INTERRUPTED");

  const turnId = randomUUID();
  const marker = `SMOKE_${run}`;
  const prompt = `${marker}: 只回复 ${marker}，不要调用工具，不要修改文件。`;
  await api(`${agent}/prompt`, post({ clientId: originalLease.clientId, turnId, message: prompt, revision: initial.revision }));
  await stream.close();
  stream = await openStream(originalLease.clientId);
  const completed = await stream.until((snapshot) => snapshot.turn?.id === turnId && !snapshot.busy);
  assert.equal(completed.revision, initial.revision, "SSE reconnect must not restart the session");
  assert.equal(completed.turn?.phase, "done");
  assert.ok(completed.turn?.text.includes(marker), "The streamed assistant reply must be visible to the client");

  t.diagnostic("Verify the first-question summary is persisted, then create and restore sessions");
  const originalListPath = `${agent}/session?clientId=${originalLease.clientId}`;
  const first = await poll(() => api<SessionList>(originalListPath), (list) => list.sessions.some((session) => session.id === list.active && session.summary?.includes(marker)), "persisted session summary");
  const firstSession = first.sessions.find((session) => session.id === first.active)!;
  await poll(
    () => prisma.agentSession.findUnique({ where: { workspaceId_sessionId: { workspaceId, sessionId: firstSession.id } } }),
    (summary) => !!summary?.summary.includes(marker),
    "summary stored in MySQL, not only returned by the live bridge",
  );
  const original = await api<Transcript>(`${originalListPath}&sessionId=${firstSession.id}`);
  assert.equal(original.messages.filter((message) => message.role === "user" && message.text.includes(marker)).length, 1, "Reconnecting must not replay a prompt");
  assert.ok(original.messages.some((message) => message.role === "assistant" && message.text.includes(marker)));

  t.diagnostic("Leave and reenter with a fresh page lease while the cloud computer stays warm");
  await stream.close();
  await api(`${agent}/stop`, post({ ...originalLease, keepWarm: true }));
  const released = await request(origin, `${agent}/events?clientId=${originalLease.clientId}`, {}, ownerToken);
  assert.equal(released.status, 204, "The old page lease must not be reusable");
  const lease = { clientId: randomUUID(), issuedAt: Date.now() };
  await api(`${agent}/start`, post({ ...lease, existingOnly: true }));
  stream = await openStream(lease.clientId);
  const reentered = await stream.until((snapshot) => snapshot.stage === "ready" && !snapshot.busy);
  assert.equal(reentered.revision, completed.revision, "Warm reentry must preserve the agent generation");
  const listPath = `${agent}/session?clientId=${lease.clientId}`;
  const transcriptPath = `${listPath}&sessionId=${firstSession.id}`;
  assert.equal((await api<SessionList>(listPath)).active, firstSession.id);
  assert.deepEqual((await api<Transcript>(transcriptPath)).messages, original.messages);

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

  t.diagnostic("Reconnect a busy page without waiting for or replaying its old turn");
  const unfinishedTurnId = randomUUID();
  await api(`${agent}/prompt`, post({ clientId: lease.clientId, turnId: unfinishedTurnId, revision: restored.revision, message: "请先用 bash 执行 sleep 30，完成后只回复 OK，不修改文件。" }));
  await stream.until((snapshot) => snapshot.busy && snapshot.turn?.id === unfinishedTurnId);
  const observer = { clientId: randomUUID(), issuedAt: Date.now() };
  const observation = await api<{ interruptedOnEntry: boolean }>(`${agent}/start`, post({ ...observer, existingOnly: true }));
  assert.equal(observation.interruptedOnEntry, false, "A second tab must not interrupt a turn owned by a subscribed tab");
  const disconnected = await api<{ error: { code: string } }>(`${agent}/prompt`, post({ clientId: observer.clientId, turnId: randomUUID(), message: "A page without SSE must not issue work" }), 409);
  assert.equal(disconnected.error.code, "AGENT_DISCONNECTED");
  await api(`${agent}/stop`, post({ ...observer, keepWarm: true }));
  await stream.close();
  await api(`${agent}/start`, post({ ...lease, existingOnly: true, recoveringTurnId: unfinishedTurnId }), 200, ownerToken, 60_000);
  stream = await openStream(lease.clientId);
  const recovered = await stream.until((snapshot) => snapshot.stage === "ready" && !snapshot.busy);
  assert.equal(recovered.turn?.id, unfinishedTurnId);
  assert.equal(recovered.turn?.phase, "interrupted");
  assert.equal(recovered.revision, restored.revision, "Restarting Pi RPC must resume the same saved session");
  const recoveredHistory = await api<Transcript>(transcriptPath);
  assert.deepEqual(recoveredHistory.messages.slice(0, original.messages.length), original.messages);
  await api(`${agent}/session`, post({ clientId: lease.clientId, revision: recovered.revision, action: "new" }));

  t.diagnostic("Stop compute without deleting files, then delete only the temporary workspace and revoke login");
  await api(`${agent}/stop`, post(lease), 200, ownerToken, 360_000);
  await stream.close();
  eventController.abort();
  await poll(() => api<WorkspaceList>("/api/v1/workspaces"), (list) => list.workspaces.some((workspace) => workspace.id === workspaceId && workspace.cloudComputer === "off"), "cloud computer Off");
  const offLease = { clientId: randomUUID(), issuedAt: Date.now() };
  await api(`${agent}/start`, post({ ...offLease, existingOnly: true }), 409);
  assert.equal((await api<WorkspaceList>("/api/v1/workspaces")).workspaces.find((workspace) => workspace.id === workspaceId)?.cloudComputer, "off", "Automatic reconnect must not power on a stopped worker");
  assert.ok(await prisma.workspace.findUnique({ where: { id: workspaceId } }), "Stopping compute must preserve the workspace");
  await api(base, { method: "DELETE" }, 200, ownerToken, 360_000);
  assert.equal(await prisma.workspace.findUnique({ where: { id: workspaceId } }), null);
  assert.equal(await prisma.agentSession.count({ where: { workspaceId } }), 0);
  assert.equal(await prisma.deploymentSecret.count({ where: { deploymentId: configRow.id } }), 0);
  assert.equal(await prisma.serverSecret.count({ where: { serverId: server.id, ownerId: owner.id } }), 1, "Workspace deletion must preserve the server key");
  assert.ok(!(await api<WorkspaceList>("/api/v1/workspaces")).workspaces.some((workspace) => workspace.id === workspaceId));
  await prisma.workspaceId.deleteMany({ where: { id: workspaceId } });
  mayHaveWorkspace = false;
  await api(`${serversPath}/${server.id}`, { method: "DELETE" });
  await api(`${serversPath}/${otherServer.id}`, { method: "DELETE" }, 200, otherToken);
  assert.equal(await prisma.serverSecret.count({ where: { serverId: { in: [server.id, otherServer.id] } } }), 0, "Deleting servers must delete their generated keys");
  await revokeSession(ownerToken);
  await api("/api/v1/workspaces", {}, 401);
});
