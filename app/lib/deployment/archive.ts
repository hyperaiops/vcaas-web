import "server-only";

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir } from "node:fs/promises";
import path from "node:path";
import { PassThrough, Readable, Transform } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { TextDecoder } from "node:util";
import { createGzip } from "node:zlib";

/** Limits count regular files, all encountered entries (including excluded ones),
 * depth from the root (a direct child is depth 1), and uncompressed file bytes.
 * maxPathBytes bounds each UTF-8 archive path, not the total archive size. */
export type DeploymentArchiveLimits = {
  maxFiles: number;
  maxEntries: number;
  maxDepth: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxPathBytes: number;
};

export const DEFAULT_DEPLOYMENT_ARCHIVE_LIMITS: Readonly<DeploymentArchiveLimits> = Object.freeze({
  maxFiles: 10_000,
  maxEntries: 20_000,
  maxDepth: 32,
  maxFileBytes: 10 * 1024 * 1024,
  maxTotalBytes: 50 * 1024 * 1024,
  maxPathBytes: 4096,
});

export type DeploymentArchiveMetadata = {
  format: "tar.gz";
  fileCount: number;
  directoryCount: number;
  excludedCount: number;
  totalFileBytes: number;
  compressedBytes: number;
  /** Lowercase SHA-256 of exactly the compressed bytes emitted by stream. */
  sha256: string;
};

export type DeploymentArchiveOptions = {
  /** The caller must establish this independently for the whole operation. */
  sourceIsTrustedAndImmutable: true;
  limits?: Partial<DeploymentArchiveLimits>;
};

const BLOCK = 512;
const MAX_TAR_SIZE = 8 ** 11 - 1; // largest size representable by a POSIX ustar size field
const excludedNames = new Set([
  ".git", ".pi", "node_modules", ".next", "out", "dist", "build", ".env",
  ".ssh", ".gnupg", ".aws", ".kube", ".npmrc", ".pypirc", ".netrc",
  "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "authorized_keys", "known_hosts",
]);
const secretExtension = /\.(?:pem|key|p12|pfx|p8|ppk|jks|keystore|der)$/i;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function isExcluded(name: string): boolean {
  const lower = name.toLowerCase();
  return excludedNames.has(lower) || lower.startsWith(".env") || secretExtension.test(lower);
}

function validatedLimits(overrides: Partial<DeploymentArchiveLimits> = {}): DeploymentArchiveLimits {
  const limits = { ...DEFAULT_DEPLOYMENT_ARCHIVE_LIMITS, ...overrides };
  for (const key of Object.keys(DEFAULT_DEPLOYMENT_ARCHIVE_LIMITS) as (keyof DeploymentArchiveLimits)[]) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 0) {
      throw new Error(`Invalid archive limit: ${key}`);
    }
  }
  // These bounds also protect recursion and the archive header representation.
  if (limits.maxDepth > 128 || limits.maxPathBytes > 16_384 || limits.maxFileBytes > MAX_TAR_SIZE) {
    throw new Error("Archive limits exceed supported format bounds");
  }
  return limits;
}

/** Decode raw names without lossy replacement and reject names that are
 * traversal/drive separators or ambiguous when extracted on Windows. */
function safeName(raw: Buffer): string {
  let name: string;
  try {
    name = decoder.decode(raw);
  } catch {
    throw new Error("Archive contains a non-UTF-8 filename");
  }
  if (!name || name === "." || name === ".." || /[\\/:\x00-\x1f\x7f-\x9f]/u.test(name) ||
      /[. ]$/u.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name)) {
    throw new Error(`Unsafe archive filename: ${JSON.stringify(name)}`);
  }
  return name;
}

function octal(header: Buffer, offset: number, length: number, value: number): void {
  const encoded = value.toString(8);
  if (encoded.length > length - 1) throw new Error("Tar field is too large");
  header.write(encoded.padStart(length - 1, "0") + "\0", offset, length, "ascii");
}

// Only fixed ASCII names are written in ustar headers. Real paths are supplied
// in POSIX PAX extended headers, including short and non-ASCII names.
function header(name: string, type: "0" | "5" | "x", size: number, mode: number): Buffer {
  const block = Buffer.alloc(BLOCK);
  block.write(name, 0, 100, "ascii");
  octal(block, 100, 8, mode);
  octal(block, 108, 8, 0); // uid/gid, timestamps and owner names are normalized
  octal(block, 116, 8, 0);
  octal(block, 124, 12, size);
  octal(block, 136, 12, 0);
  block.fill(0x20, 148, 156);
  block.write(type, 156, 1, "ascii");
  block.write("ustar\0", 257, 6, "ascii");
  block.write("00", 263, 2, "ascii");
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  block.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return block;
}

function paxPath(value: string): Buffer {
  const body = Buffer.from(` path=${value}\n`, "utf8");
  let length = body.length + 1;
  while (true) {
    const next = body.length + String(length).length;
    if (next === length) break;
    length = next;
  }
  return Buffer.concat([Buffer.from(String(length), "ascii"), body]);
}

function padding(size: number): Buffer {
  return Buffer.alloc((BLOCK - size % BLOCK) % BLOCK);
}

type Counts = { fileCount: number; directoryCount: number; excludedCount: number; totalFileBytes: number; entries: number };

async function* archiveTar(root: string, limits: DeploymentArchiveLimits, counts: Counts): AsyncGenerator<Buffer> {
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("Archive root must be a real directory");
  let sequence = 0;

  async function* walk(directory: string, prefix: string, depth: number): AsyncGenerator<Buffer> {
    // Node supports raw Buffer names at runtime, although @types/node omits this overload.
    const dir = await opendir(directory, { encoding: "buffer" as BufferEncoding });
    for await (const entry of dir) {
      if (++counts.entries > limits.maxEntries) throw new Error("Archive entry limit exceeded");
      const name = safeName(entry.name as unknown as Buffer);
      const relative = prefix ? `${prefix}/${name}` : name;
      if (depth > limits.maxDepth) throw new Error("Archive depth limit exceeded");
      if (Buffer.byteLength(relative, "utf8") > limits.maxPathBytes) throw new Error("Archive path limit exceeded");
      if (isExcluded(name)) {
        counts.excludedCount++;
        continue;
      }
      const full = path.join(directory, name);
      const stat = await lstat(full);
      if (!stat.isFile() && !stat.isDirectory()) throw new Error(`Unsupported archive entry: ${relative}`);
      if (stat.isDirectory() && Buffer.byteLength(relative, "utf8") + 1 > limits.maxPathBytes) {
        throw new Error("Archive path limit exceeded");
      }
      if (stat.isFile()) {
        if (++counts.fileCount > limits.maxFiles) throw new Error("Archive file count limit exceeded");
        if (!Number.isSafeInteger(stat.size) || stat.size > limits.maxFileBytes || stat.size > MAX_TAR_SIZE) {
          throw new Error(`Archive file size limit exceeded: ${relative}`);
        }
        if (stat.size > limits.maxTotalBytes - counts.totalFileBytes) throw new Error("Archive total size limit exceeded");
        counts.totalFileBytes += stat.size;
      } else {
        counts.directoryCount++;
      }

      const id = ++sequence;
      const pax = paxPath(stat.isDirectory() ? `${relative}/` : relative);
      yield header(`PaxHeaders/${id}`, "x", pax.length, 0o644);
      yield pax;
      yield padding(pax.length);
      const mode = stat.isDirectory() ? 0o755 : 0o644 | (stat.mode & 0o111);
      yield header(`PaxEntry/${id}`, stat.isDirectory() ? "5" : "0", stat.isDirectory() ? 0 : stat.size, mode);

      if (stat.isDirectory()) {
        yield* walk(full, relative, depth + 1);
      } else {
        // O_NOFOLLOW rejects a swapped final symlink; NONBLOCK avoids hanging on
        // a swapped FIFO. This is defense in depth, NOT an atomic snapshot.
        const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const opened = await file.stat();
          if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) {
            throw new Error(`Archive source changed: ${relative}`);
          }
          let remaining = stat.size;
          while (remaining > 0) {
            const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
            const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
            if (!bytesRead) throw new Error(`Archive source truncated: ${relative}`);
            remaining -= bytesRead;
            yield buffer.subarray(0, bytesRead);
          }
          const after = await file.stat();
          if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
            throw new Error(`Archive source changed: ${relative}`);
          }
        } finally {
          await file.close();
        }
        yield padding(stat.size);
      }
    }
  }

  yield* walk(root, "", 1);
  yield Buffer.alloc(BLOCK * 2);
}

/**
 * Stream a POSIX PAX tar.gz from a caller-verified trusted, read-only,
 * immutable directory, using a POSIX filesystem. This function does not establish immutability or make
 * a snapshot: never use it directly on a live/untrusted workspace or bridge.
 * Root and contained ancestors must remain trusted and unchanged until
 * `completed` settles. Hard links/mounts must be trusted by the caller too.
 *
 * Excluded names are skipped at any depth; excluded directories are not walked.
 * Other symlinks and special files fail the whole archive. This is a fixed
 * denylist, not secret detection. .gitignore is neither consulted nor enforced;
 * it may itself be archived. File read bits are normalized to 0644 and original
 * execute bits retained; directory modes are 0755, and special bits are removed.
 * No git command or source modification is performed.
 *
 * Consume `stream` immediately and await `completed`; both report errors. A
 * failed/cancelled stream is only a partial archive and must not be published.
 * Destroy the stream to cancel. Metadata and SHA-256 are available only after
 * successful completion. Also await success of the final destination/upload;
 * reading the stream alone does not establish that the destination stored it.
 * The stream is single-use and is not reproducible by
 * contract (filesystem iteration order is unspecified).
 */
export function createDeploymentArchive(root: string, options: DeploymentArchiveOptions): {
  stream: Readable;
  completed: Promise<DeploymentArchiveMetadata>;
} {
  if (options?.sourceIsTrustedAndImmutable !== true) throw new Error("A trusted immutable source must be explicitly confirmed");
  if (!path.isAbsolute(root)) throw new Error("Archive root must be an absolute path");
  // Dot segments can resolve differently across symlinks; do not silently
  // replace the caller's intended root with a different lexical path.
  if (root.split(path.sep).some((component) => component === "." || component === "..")) {
    throw new Error("Archive root cannot contain dot segments");
  }
  // Strip trailing separators so lstat cannot follow a root symlink via '/'.
  root = path.resolve(root);
  if (typeof constants.O_NOFOLLOW !== "number" || typeof constants.O_NONBLOCK !== "number") {
    throw new Error("Archive requires POSIX O_NOFOLLOW and O_NONBLOCK support");
  }
  const limits = validatedLimits(options.limits);
  const counts: Counts = { fileCount: 0, directoryCount: 0, excludedCount: 0, totalFileBytes: 0, entries: 0 };
  const hash = createHash("sha256");
  let compressedBytes = 0;
  const checksum = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      compressedBytes += chunk.length;
      callback(null, chunk);
    },
  });
  const stream = new PassThrough();
  // Waiting for the writable side alone would succeed while unread output is
  // still buffered. A cancellation must reject even after compression finishes.
  const completed = Promise.all([
    pipeline(Readable.from(archiveTar(root, limits, counts), { objectMode: false }), createGzip(), checksum, stream),
    finished(stream),
  ]).then((): DeploymentArchiveMetadata => ({
      format: "tar.gz",
      fileCount: counts.fileCount,
      directoryCount: counts.directoryCount,
      excludedCount: counts.excludedCount,
      totalFileBytes: counts.totalFileBytes,
      compressedBytes,
      sha256: hash.digest("hex"),
    }));
  return { stream, completed };
}
