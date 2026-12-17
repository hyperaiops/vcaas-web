import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { test } from "node:test";
import { Server as SshServer, utils } from "ssh2";
import { checkSshConnection } from "../app/lib/deployment/ssh-check";
import { generateDeploymentSshKey, toOpenSshPrivateKey } from "../app/lib/deployment/ssh-key";
import { validateSshTarget, type ValidatedSshTarget } from "../app/lib/deployment/ssh-target";

// A real local SSH server, with synthetic keys and no connection to user servers.
test("SSH host verification, authentication and Dokku diagnostics", async (t) => {
  const hostKey = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey;
  const pair = generateDeploymentSshKey();
  const expected = utils.parseKey(pair.publicKey);
  assert.ok(!(expected instanceof Error) && !Array.isArray(expected));
  let authAttempts = 0;
  const commands: string[] = [];
  let exitCode = 0;
  let sendMarker = true;
  const server = new SshServer({ hostKeys: [hostKey] }, (client) => {
    client.on("error", () => {});
    client.on("authentication", (ctx) => {
      authAttempts++;
      if (ctx.method !== "publickey" || ctx.username !== "tester" || !ctx.key.data.equals(expected.getPublicSSH())) {
        ctx.reject();
        return;
      }
      if (ctx.signature && (!ctx.blob || !expected.verify(ctx.blob, ctx.signature, ctx.hashAlgo))) {
        ctx.reject();
        return;
      }
      ctx.accept();
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("exec", (acceptExec, _reject, info) => {
          commands.push(info.command);
          const stream = acceptExec();
          const marker = exitCode === 0 ? "WEBIDE_DOKKU_READY" : exitCode === 20 ? "WEBIDE_DOKKU_MISSING" : exitCode === 21 ? "WEBIDE_DOKKU_UNAVAILABLE" : "WEBIDE_DOCKER_UNAVAILABLE";
          if (sendMarker) stream.write(`${marker}\n`);
          stream.exit(exitCode);
          stream.end();
        });
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const target: ValidatedSshTarget = { hostname: "local-test", address: "127.0.0.1", port: address.port, family: 4 };
  const signal = () => AbortSignal.timeout(10_000);

  await assert.rejects(validateSshTarget("127.0.0.1", address.port), /Unsafe/);
  const discovery = await checkSshConnection(target, "tester", undefined, null, [], signal(), async () => true);
  assert.equal(discovery.status, "host_unverified");
  if (discovery.status !== "host_unverified") throw new Error("Missing test fingerprint");
  assert.match(discovery.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
  assert.equal(authAttempts, 0, "An unverified host must not receive authentication");
  assert.equal(commands.length, 0);

  const key = toOpenSshPrivateKey(pair.privateKey);
  const mismatch = await checkSshConnection(target, "tester", key, null, [`SHA256:${"A".repeat(43)}`], signal(), async () => true);
  assert.equal(mismatch.status, "host_unverified");
  assert.equal(authAttempts, 0, "A non-enrolled host must not receive authentication");
  const connected = await checkSshConnection(target, "tester", key, null, [discovery.fingerprint], signal(), async () => true);
  assert.deepEqual(connected, { status: "connected", fingerprint: discovery.fingerprint, dokku: "ready" });
  assert.equal(commands.length, 1);
  assert.equal(commands[0], [
    "command -v dokku >/dev/null 2>&1 || { printf 'WEBIDE_DOKKU_MISSING\\n'; exit 20; }",
    "dokku version >/dev/null 2>&1 || { printf 'WEBIDE_DOKKU_UNAVAILABLE\\n'; exit 21; }",
    "command -v docker >/dev/null 2>&1 || { printf 'WEBIDE_DOCKER_UNAVAILABLE\\n'; exit 22; }",
    "docker info >/dev/null 2>&1 || { printf 'WEBIDE_DOCKER_UNAVAILABLE\\n'; exit 23; }",
    "printf 'WEBIDE_DOKKU_READY\\n'",
  ].join("; "));

  const beforeMismatch = authAttempts;
  const changed = await checkSshConnection(target, "tester", key, `SHA256:${"A".repeat(43)}`, [], signal(), async () => true);
  assert.deepEqual(changed, { status: "host_changed", fingerprint: discovery.fingerprint });
  assert.equal(authAttempts, beforeMismatch, "A changed host must not receive authentication");
  assert.equal(commands.length, 1);

  const otherKey = toOpenSshPrivateKey(generateDeploymentSshKey().privateKey);
  const rejected = await checkSshConnection(target, "tester", otherKey, discovery.fingerprint, [], signal(), async () => true);
  assert.equal(rejected.status, "auth_failed");
  assert.equal(commands.length, 1);

  const stale = await checkSshConnection(target, "tester", key, discovery.fingerprint, [], signal(), async () => false);
  assert.equal(stale.status, "configuration_changed");
  assert.equal(commands.length, 1, "A stale configuration must not run a command");

  exitCode = 20;
  const absent = await checkSshConnection(target, "tester", key, discovery.fingerprint, [], signal(), async () => true);
  assert.deepEqual(absent, { status: "connected", fingerprint: discovery.fingerprint, dokku: "not_installed" });
  exitCode = 23;
  const dockerUnavailable = await checkSshConnection(target, "tester", key, discovery.fingerprint, [], signal(), async () => true);
  assert.deepEqual(dockerUnavailable, { status: "connected", fingerprint: discovery.fingerprint, dokku: "docker_unavailable" });

  // A forced SSH command that exits successfully without our marker is not a
  // successful Dokku diagnostic.
  exitCode = 0;
  sendMarker = false;
  const forcedCommand = await checkSshConnection(target, "tester", key, discovery.fingerprint, [], signal(), async () => true);
  assert.deepEqual(forcedCommand, { status: "connected", fingerprint: discovery.fingerprint, dokku: "unknown" });

  // Even an enrolled key cannot override a previously trusted host identity.
  sendMarker = true;
  const beforeReplacement = authAttempts;
  const revalidated = await checkSshConnection(target, "tester", key, `SHA256:${"A".repeat(43)}`, [discovery.fingerprint], signal(), async () => true);
  assert.equal(revalidated.status, "host_changed");
  assert.equal(authAttempts, beforeReplacement);
});

test("an unresponsive SSH target is cancelled", async (t) => {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const target: ValidatedSshTarget = { hostname: "local-test", address: "127.0.0.1", port: address.port, family: 4 };
  const result = await checkSshConnection(target, "tester", undefined, null, [], AbortSignal.timeout(100), async () => true);
  assert.equal(result.status, "timeout");
});
