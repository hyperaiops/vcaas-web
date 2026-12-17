import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { createDeploymentArchive, type DeploymentArchiveOptions } from "../app/lib/deployment/archive";

const execFile = promisify(execFileCallback);
const trusted = { sourceIsTrustedAndImmutable: true } as const;

async function temporary(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "deployment-archive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function create(root: string, options: DeploymentArchiveOptions = trusted) {
  const result = createDeploymentArchive(root, options);
  const [data, metadata] = await Promise.all([collect(result.stream), result.completed]);
  return { data, metadata };
}

async function fails(root: string, expected: RegExp, options: DeploymentArchiveOptions = trusted) {
  const result = createDeploymentArchive(root, options);
  const [stream, completion] = await Promise.allSettled([collect(result.stream), result.completed]);
  assert.equal(stream.status, "rejected");
  assert.equal(completion.status, "rejected");
  if (completion.status === "rejected") assert.match(String(completion.reason), expected);
}

test("streamed PAX archive round-trips UTF-8/long paths, skips secrets, and preserves execute bits", async (t) => {
  const tmp = await temporary(t);
  const source = path.join(tmp, "source");
  const output = path.join(tmp, "output");
  await mkdir(source);
  await mkdir(output);
  const longDir = "猫".repeat(60);
  const nested = path.join(longDir, "d".repeat(90));
  const filename = "hello, 世界 script.sh";
  await mkdir(path.join(source, nested), { recursive: true });
  await mkdir(path.join(source, "empty"));
  const script = path.join(source, nested, filename);
  await writeFile(script, "#!/bin/sh\nprintf hello\n");
  await chmod(script, 0o6750);
  const before = await lstat(script);
  await writeFile(path.join(source, ".gitignore"), "should-still-ship.txt\n");
  await writeFile(path.join(source, "should-still-ship.txt"), "not ignored");
  await writeFile(path.join(source, "same.txt"), "ordinary");
  await writeFile(path.join(source, "﻿same.txt"), "bom");
  for (const name of [".env", ".env.local", ".env.production", ".env-secret", "secret.pem", "server.key", ".npmrc", "id_ed25519"]) {
    await writeFile(path.join(source, name), "secret");
  }
  for (const name of [".git", ".pi", "node_modules", ".next", "out", "dist", "build", ".ssh"]) {
    await mkdir(path.join(source, name));
    await writeFile(path.join(source, name, "secret.txt"), "secret");
  }
  await writeFile(path.join(source, nested, ".env.local"), "nested secret");

  const { data, metadata } = await create(source);
  assert.equal(metadata.sha256, createHash("sha256").update(data).digest("hex"));
  assert.equal(metadata.compressedBytes, data.length);
  assert.equal(metadata.fileCount, 5);
  assert.equal(metadata.directoryCount, 3);
  assert.equal(metadata.excludedCount, 17);
  assert.equal(metadata.totalFileBytes, Buffer.byteLength("#!/bin/sh\nprintf hello\n") + Buffer.byteLength("should-still-ship.txt\n") + Buffer.byteLength("not ignored") + Buffer.byteLength("ordinary") + Buffer.byteLength("bom"));

  const archive = path.join(tmp, "archive.tar.gz");
  await writeFile(archive, data);
  await execFile("tar", ["-xzpf", archive, "-C", output]);
  assert.equal(await readFile(path.join(output, nested, filename), "utf8"), "#!/bin/sh\nprintf hello\n");
  assert.equal(await readFile(path.join(output, "should-still-ship.txt"), "utf8"), "not ignored");
  assert.equal(await readFile(path.join(output, "same.txt"), "utf8"), "ordinary");
  assert.equal(await readFile(path.join(output, "﻿same.txt"), "utf8"), "bom");
  assert.equal(await readFile(path.join(output, ".gitignore"), "utf8"), "should-still-ship.txt\n");
  assert.ok((await lstat(path.join(output, "empty"))).isDirectory());
  assert.equal((await lstat(path.join(output, nested, filename))).mode & 0o7777, 0o754);
  for (const name of [".env.local", "secret.pem", ".git", ".ssh"]) {
    await assert.rejects(lstat(path.join(output, name)), { code: "ENOENT" });
  }
  await assert.rejects(lstat(path.join(output, nested, ".env.local")), { code: "ENOENT" });
  const after = await lstat(script);
  assert.equal(after.mode, before.mode);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(await readFile(script, "utf8"), "#!/bin/sh\nprintf hello\n");
});

test("rejects links, special files, unsafe names, and non-UTF-8 names", async (t) => {
  const tmp = await temporary(t);
  const root = path.join(tmp, "root");
  await mkdir(root);
  await symlink("/etc/passwd", path.join(root, "link"));
  await fails(root, /Unsupported archive entry/);
  await rm(path.join(root, "link"));
  await execFile("mkfifo", [path.join(root, "pipe")]);
  await fails(root, /Unsupported archive entry/);
  await rm(path.join(root, "pipe"));
  await symlink("/etc/passwd", path.join(root, ".env.link"));
  assert.equal((await create(root)).metadata.excludedCount, 1);
  await rm(path.join(root, ".env.link"));
  await writeFile(path.join(root, "escape\\name"), "x");
  await fails(root, /Unsafe archive filename/);
  await rm(path.join(root, "escape\\name"));
  // Some filesystems (notably APFS) refuse to create invalid UTF-8 names.
  try {
    await writeFile(Buffer.concat([Buffer.from(root + "/"), Buffer.from([0xff])]), "x");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EILSEQ") return;
    throw error;
  }
  await fails(root, /non-UTF-8/);
});

test("enforces limits on files, entries, depth, paths and source bytes", async (t) => {
  const root = await temporary(t);
  await mkdir(path.join(root, "dir"));
  await writeFile(path.join(root, "dir", "one"), "1234");
  await writeFile(path.join(root, "dir", "two"), "5678");
  for (const [limits, error] of [
    [{ maxFiles: 1 }, /file count limit/],
    [{ maxEntries: 1 }, /entry limit/],
    [{ maxDepth: 1 }, /depth limit/],
    [{ maxPathBytes: 4 }, /path limit/],
    [{ maxPathBytes: 3 }, /path limit/],
    [{ maxFileBytes: 3 }, /file size limit/],
    [{ maxTotalBytes: 7 }, /total size limit/],
  ] as const) {
    await fails(root, error, { ...trusted, limits });
  }
  assert.throws(() => createDeploymentArchive(root, { ...trusted, limits: { maxDepth: Infinity } }), /Invalid archive limit/);
  assert.throws(() => createDeploymentArchive(root, { ...trusted, limits: { maxDepth: 129 } }), /format bounds/);
});

test("requires an absolute root and caller assertion; root links and cancellation fail", async (t) => {
  const tmp = await temporary(t);
  const root = path.join(tmp, "root");
  await mkdir(root);
  assert.throws(() => createDeploymentArchive("relative", trusted), /absolute path/);
  assert.throws(() => createDeploymentArchive(root + "/..", trusted), /dot segments/);
  assert.throws(() => createDeploymentArchive(root, {} as DeploymentArchiveOptions), /explicitly confirmed/);
  await symlink(root, path.join(tmp, "root-link"));
  await fails(path.join(tmp, "root-link"), /real directory/);
  await fails(path.join(tmp, "root-link") + "/", /real directory/);
  await writeFile(path.join(root, "large"), Buffer.alloc(1024 * 1024));
  const result = createDeploymentArchive(root, trusted);
  const completed = assert.rejects(result.completed);
  result.stream.destroy();
  await completed;

  // Even when gzip has already ended, unread buffered bytes are not a
  // successfully delivered archive; cancellation must still reject metadata.
  const unread = createDeploymentArchive(root, trusted);
  const finishedWriting = once(unread.stream, "finish");
  let settled = false;
  const unreadCompletion = unread.completed.then(
    () => { settled = true; },
    () => { settled = true; },
  );
  await finishedWriting;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  const rejected = assert.rejects(unread.completed);
  unread.stream.destroy();
  await rejected;
  await unreadCompletion;
});
