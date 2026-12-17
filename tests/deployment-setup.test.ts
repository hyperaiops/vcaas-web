import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { dokkuSetupCommand } from "../app/lib/deployment/dokku-setup";
import { serverSetupCommand } from "../app/lib/deployment/setup-command";
import { generateDeploymentSshKey } from "../app/lib/deployment/ssh-key";
import { sshSetupScript } from "../app/lib/deployment/ssh-setup";
import { createSetupToken, setupKeyHash, verifySetupToken } from "../app/lib/deployment/ssh-setup-token";

test("Ubuntu setup authorizes only the selected account without overwriting existing keys", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deployment-setup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const release = path.join(root, "os-release");
  await mkdir(home);
  await mkdir(bin);
  await writeFile(release, 'ID=ubuntu\nVERSION_ID="24.04"\n');
  await writeFile(path.join(bin, "id"), "#!/bin/sh\nprintf '%s\\n' \"${TEST_CURRENT_USER:-deploy}\"\n", { mode: 0o755 });
  await writeFile(path.join(bin, "getent"), "#!/bin/sh\nprintf 'deploy:x:1000:1000:deploy:%s:/bin/sh\\n' \"${TARGET_HOME:-$HOME}\"\n", { mode: 0o755 });
  await writeFile(path.join(bin, "uname"), "#!/bin/sh\nprintf '%s\\n' x86_64\n", { mode: 0o755 });
  await writeFile(path.join(bin, "dokku"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(path.join(bin, "sudo"), `#!/bin/sh
case "$1" in
  -u) [ "$2" = deploy ] && [ "$3" = -- ] || exit 1; shift 3; exec "$@" ;;
  -v|test|/usr/sbin/sshd) exit 0 ;;
  systemctl) [ "$2" != is-active ] || [ "$4" = ssh.service ]; exit $? ;;
  ss) printf '%s\\n' 'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))'; exit 0 ;;
  env) printf '%s\\n' 'Status: inactive'; exit 0 ;;
  dokku) [ "$*" = 'dokku ssh-keys:add admin' ]; exit $? ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  await writeFile(path.join(bin, "ufw"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(path.join(bin, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(path.join(bin, "wget"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const key = generateDeploymentSshKey().publicKey;
  const script = sshSetupScript("deploy", key);
  assert.ok(script);
  const run = (extra: Record<string, string> = {}) => spawnSync("/bin/sh", { input: script.replaceAll("/etc/os-release", release), encoding: "utf8", env: { ...process.env, HOME: home, TARGET_HOME: home, PATH: `${bin}:${process.env.PATH}`, ...extra } });
  await mkdir(path.join(home, ".ssh"));
  const keys = path.join(home, ".ssh", "authorized_keys");
  await writeFile(keys, "existing key without newline");
  assert.equal(run().status, 0);
  assert.equal(run().status, 0);
  assert.equal(await readFile(keys, "utf8"), `existing key without newline\n${key}\n`);
  assert.equal((await stat(path.join(home, ".ssh"))).mode & 0o777, 0o700);
  assert.equal((await stat(keys)).mode & 0o777, 0o600);
  const rootHome = path.join(root, "root-home");
  await mkdir(rootHome);
  const sudoRun = run({ TEST_CURRENT_USER: "root", HOME: rootHome });
  assert.equal(sudoRun.status, 0, sudoRun.stderr);
  assert.equal(await readFile(keys, "utf8"), `existing key without newline\n${key}\n`);
  await assert.rejects(stat(path.join(rootHome, ".ssh")), { code: "ENOENT" });
  assert.notEqual(run({ TEST_CURRENT_USER: "someone-else" }).status, 0);
  const restricted = `from="192.0.2.1" ${key} existing comment\n`;
  await writeFile(keys, restricted);
  const restrictedRun = run();
  assert.notEqual(restrictedRun.status, 0);
  assert.match(restrictedRun.stderr, /already exists with different settings/);
  assert.equal(await readFile(keys, "utf8"), restricted);
  await writeFile(keys, `existing key without newline\n${key}\n`);
  await writeFile(release, 'ID=debian\nVERSION_ID="12"\n');
  assert.notEqual(run().status, 0);
  assert.equal(await readFile(keys, "utf8"), `existing key without newline\n${key}\n`);
  await writeFile(release, 'ID=ubuntu\nVERSION_ID="24.04"\n');
  await rm(keys);
  const other = path.join(root, "other");
  await writeFile(other, "unchanged");
  await symlink(other, keys);
  assert.notEqual(run().status, 0);
  assert.equal(await readFile(other, "utf8"), "unchanged");
  assert.equal(sshSetupScript("deploy'; touch /tmp/x", key), null);
  assert.equal(sshSetupScript("deploy", `${key}\nmalicious`), null);
});

test("combined setup installs Dokku, authorizes the same SSH key and checks services", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "dokku-setup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  const release = path.join(root, "os-release");
  const dokkuStub = path.join(root, "dokku-stub");
  const calls = path.join(root, "calls");
  const addedKey = path.join(root, "added-key");
  const enrollmentHeader = path.join(root, "enrollment-header");
  const enrollmentBody = path.join(root, "enrollment-body");
  await mkdir(bin);
  await mkdir(home);
  await writeFile(release, 'ID=ubuntu\nVERSION_ID="24.04"\n');
  await writeFile(path.join(bin, "id"), "#!/bin/sh\nprintf '%s\\n' deploy\n", { mode: 0o755 });
  await writeFile(path.join(bin, "getent"), "#!/bin/sh\nprintf 'deploy:x:1000:1000:deploy:%s:/bin/sh\\n' \"$HOME\"\n", { mode: 0o755 });
  await writeFile(path.join(bin, "uname"), "#!/bin/sh\nprintf '%s\\n' x86_64\n", { mode: 0o755 });
  await writeFile(dokkuStub, `#!/bin/sh
case "$*" in
  version) if IFS= read -r line; then exit 1; fi; [ "\${FAIL_VERSION:-0}" != 1 ] || exit 1 ;;
  'ssh-keys:add admin') IFS= read -r key; [ "\${FAIL_KEY:-0}" != 1 ] && [ ! -e "$ADDED_KEY" ] || exit 1; printf '%s\\n' "$key" > "$ADDED_KEY" ;;
  'ssh-keys:list admin')
    [ "\${FAIL_LIST:-0}" != 1 ] || exit 1
    if [ -e "$ADDED_KEY" ]; then
      if [ "\${KEY_CONFLICT:-0}" = 1 ]; then printf '%s\\n' 'SHA256:different NAME="admin"';
      else printf '%s NAME="admin"\\n' "$EXPECTED_FINGERPRINT"; fi
    fi ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  await writeFile(path.join(bin, "wget"), `#!/bin/sh
[ "$*" = '-NP . https://dokku.com/bootstrap.sh' ] || exit 1
[ "\${FAIL_DOWNLOAD:-0}" != 1 ] || exit 1
printf '%s\\n' '#!/bin/sh' 'if IFS= read -r line; then exit 1; fi' 'cp "$MOCK_DOKKU" "$MOCK_BIN/dokku"' 'printf "installed\\n" >> "$CALLS"' > bootstrap.sh
`, { mode: 0o755 });
  await writeFile(path.join(bin, "sudo"), `#!/bin/sh
printf '%s\\n' "$*" >> "$CALLS"
case "$1" in
  -v) [ "\${FAIL_SUDO:-0}" != 1 ]; exit $? ;;
  test) exit 0 ;;
  /usr/sbin/sshd) if [ "$2" = -T ]; then printf '%s\\n' 'hostkey /etc/ssh/ssh_host_ed25519_key'; fi; exit 0 ;;
  ssh-keygen) printf '256 %s test (ED25519)\\n' "$HOST_FINGERPRINT"; exit 0 ;;
  systemctl)
    if IFS= read -r line; then exit 1; fi
    if [ "$2" = is-active ] && [ "$4" = ssh.socket ]; then [ "\${SSH_SOCKET:-0}" = 1 ]; exit $?; fi
    exit 0 ;;
  ss) if [ "\${NO_LISTENER:-0}" != 1 ]; then printf '%s\\n' 'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))'; fi; exit 0 ;;
  env) if [ "\${UFW_ACTIVE:-0}" = 1 ]; then printf '%s\\n' 'Status: active'; else printf '%s\\n' 'Status: inactive'; fi; exit 0 ;;
  ufw) [ "$2 $3" = 'allow 22/tcp' ]; exit $? ;;
  DOKKU_TAG=*) shift ;;
  dokku) ;;
  *) exit 1 ;;
esac
exec "$@"
`, { mode: 0o755 });
  await writeFile(path.join(bin, "docker"), `#!/bin/sh
[ "$1" = info ] && [ "\${FAIL_DOCKER:-0}" != 1 ]
`, { mode: 0o755 });
  await writeFile(path.join(bin, "ufw"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(path.join(bin, "curl"), `#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in
    -H) shift; case "$1" in @*) cp "\${1#@}" "$ENROLLMENT_HEADER" ;; esac ;;
    --data) shift; printf '%s' "$1" > "$ENROLLMENT_BODY" ;;
  esac
  shift
done
printf '%s' "\${HTTP_CODE:-204}"
`, { mode: 0o755 });

  const key = generateDeploymentSshKey().publicKey;
  const fingerprint = `SHA256:${createHash("sha256").update(Buffer.from(key.split(" ")[1], "base64")).digest("base64").replace(/=+$/, "")}`;
  const command = sshSetupScript("deploy", key);
  assert.ok(command);
  const run = (extra: Record<string, string> = {}, script = command) => spawnSync("/bin/sh", {
    input: `#!/bin/sh\n${script.replaceAll("/etc/os-release", release)}\n`, encoding: "utf8",
    env: { ...process.env, HOME: home, PATH: `${bin}:/usr/bin:/bin`, MOCK_DOKKU: dokkuStub, MOCK_BIN: bin, CALLS: calls, ADDED_KEY: addedKey, EXPECTED_FINGERPRINT: fingerprint, HOST_FINGERPRINT: fingerprint, ENROLLMENT_HEADER: enrollmentHeader, ENROLLMENT_BODY: enrollmentBody, ...extra },
  });
  const noSudo = run({ FAIL_SUDO: "1" });
  assert.notEqual(noSudo.status, 0);
  assert.match(noSudo.stderr, /needs sudo access/);
  await assert.rejects(stat(path.join(home, ".ssh")), { code: "ENOENT" });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(await readFile(path.join(home, ".ssh", "authorized_keys"), "utf8"), `\n${key}\n`);
  assert.equal(await readFile(addedKey, "utf8"), `${key}\n`);
  assert.match(await readFile(calls, "utf8"), /DOKKU_TAG=v0\.38\.34 bash bootstrap\.sh/);
  assert.match(first.stdout, /Check server status again/);
  const again = run();
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already installed/);
  assert.equal(await readFile(addedKey, "utf8"), `${key}\n`);
  assert.notEqual(run({ KEY_CONFLICT: "1" }).status, 0);
  assert.notEqual(run({ FAIL_LIST: "1" }).status, 0);
  assert.match(run({ FAIL_VERSION: "1" }).stderr, /installation could not be verified/);
  await rm(addedKey);
  assert.match(run({ FAIL_KEY: "1" }).stderr, /Could not authorize the deployment key/);
  const noDocker = run({ FAIL_DOCKER: "1" });
  assert.notEqual(noDocker.status, 0);
  assert.match(noDocker.stderr, /Docker is unavailable/);
  assert.match(noDocker.stderr, /some steps may already be complete/);
  const enrolledScript = sshSetupScript("deploy", key, { callbackUrl: "https://example.test/api/v1/deployment/host-enrollment", token: "token.example" });
  assert.ok(enrolledScript);
  const enrolled = run({}, enrolledScript);
  assert.equal(enrolled.status, 0, enrolled.stderr);
  assert.deepEqual(JSON.parse(await readFile(enrollmentBody, "utf8")), { fingerprints: [fingerprint] });
  assert.equal(await readFile(enrollmentHeader, "utf8"), "Authorization: Bearer token.example\n");
  assert.notEqual(run({ HTTP_CODE: "403" }, enrolledScript).status, 0);
  assert.equal(run({ SSH_SOCKET: "1", UFW_ACTIVE: "1" }).status, 0);
  const serviceCalls = await readFile(calls, "utf8");
  assert.match(serviceCalls, /systemctl enable --now ssh\.socket/);
  assert.match(serviceCalls, /ufw allow 22\/tcp/);
  const noListener = run({ NO_LISTENER: "1" });
  assert.notEqual(noListener.status, 0);
  assert.match(noListener.stderr, /not listening on port 22/);
  assert.equal(sshSetupScript("deploy", key, { callbackUrl: "http://example.test/", token: "token" }), null);
  await rm(path.join(bin, "dokku"));
  assert.notEqual(run({ FAIL_DOWNLOAD: "1" }).status, 0);
  assert.equal(dokkuSetupCommand(`${key}\nmalicious`), null);
});

test("setup command uses a single curl pipe and surfaces curl errors", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "setup-download-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "curl"), `#!/bin/sh
case "$DOWNLOAD" in
  fail) printf '%s\\n' 'curl: download failed' >&2; exit 22 ;;
  *) printf '#!/bin/sh\\nexit %s\\n' "\${SCRIPT_EXIT:-0}" ;;
esac
`, { mode: 0o755 });
  await writeFile(path.join(bin, "sudo"), "#!/bin/sh\n[ \"$*\" = sh ] || exit 1\nexec \"$@\"\n", { mode: 0o755 });
  const command = serverSetupCommand("https://example.test/api/v1/deployment/setup.sh?token=test");
  const run = (extra: Record<string, string> = {}) => spawnSync("/bin/sh", ["-c", command], {
    encoding: "utf8", env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, ...extra },
  });
  assert.match(command, /^curl .* \| sudo sh$/);
  assert.match(run({ DOWNLOAD: "fail" }).stderr, /curl: download failed/);
  // POSIX shells report the exit status of sh, not the failed curl in the pipe.
  assert.equal(run({ DOWNLOAD: "fail" }).status, 0);
  assert.equal(run({ SCRIPT_EXIT: "7" }).status, 7);
  assert.equal(run().status, 0);
});

test("setup capability is signed, short-lived, and bound to the server key", () => {
  const oldSecret = process.env.AUTH_CLIENT_SECRET;
  const oldKey = process.env.AUTH_SESSION_KEY;
  const now = Date.now;
  process.env.AUTH_CLIENT_SECRET = "test-secret";
  process.env.AUTH_SESSION_KEY = "11".repeat(32);
  try {
    const key = generateDeploymentSshKey().publicKey;
    const token = createSetupToken("12345678-1234-1234-1234-123456789abc", "owner", "deploy", key);
    assert.equal(verifySetupToken(token)?.keyHash, setupKeyHash("deploy", key));
    assert.notEqual(setupKeyHash("deploy", key), setupKeyHash("deploy", generateDeploymentSshKey().publicKey));
    const [payload, mac] = token.split(".");
    const forged = `${payload.slice(0, -1)}${payload.endsWith("A") ? "B" : "A"}.${mac}`;
    assert.equal(verifySetupToken(forged), null);
    assert.equal(verifySetupToken(`${token.slice(0, -1)}!`), null);
    Date.now = () => now() + 16 * 60 * 1000;
    assert.equal(verifySetupToken(token), null);
  } finally {
    Date.now = now;
    if (oldSecret === undefined) delete process.env.AUTH_CLIENT_SECRET; else process.env.AUTH_CLIENT_SECRET = oldSecret;
    if (oldKey === undefined) delete process.env.AUTH_SESSION_KEY; else process.env.AUTH_SESSION_KEY = oldKey;
  }
});
