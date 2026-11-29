// Template tarball for workspace initialisation (server-only).
//
// New workspaces are seeded by uploading a tar.gz of the committed template/
// directory to the PiWorker bridge (POST /v1/template), which extracts it into
// the agent pod's empty workspace volume. The tarball is built once per server
// process and cached in memory.
//
// The tar writer is a minimal ustar implementation (the app has no `tar`
// dependency): one 512-byte header per entry, contents padded to a 512-byte
// boundary, and two zero blocks to terminate. Only regular files and
// directories are emitted; the skip set mirrors the old local scaffold.

import "server-only";
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";

const SKIP_NAMES = new Set(["node_modules", ".next", "out", ".git", "tsconfig.tsbuildinfo", "package-lock.json"]);

const TEMPLATE_DIR = path.resolve(/* turbopackIgnore: true */ process.env.TEMPLATE_DIR ?? path.join(process.cwd(), "template"));

let cached: Promise<Buffer> | null = null;

/** Gzipped tar of the template directory, built once per process. */
export function getTemplateTarball(): Promise<Buffer> {
  return (cached ??= buildTemplateTarball());
}

async function buildTemplateTarball(): Promise<Buffer> {
  const entries: { name: string; dir: boolean; contents?: Buffer }[] = [];

  async function visit(absolute: string, relative: string): Promise<void> {
    const dirents = await fs.readdir(absolute, { withFileTypes: true });
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of dirents) {
      if (SKIP_NAMES.has(dirent.name)) continue;
      const childAbsolute = path.join(absolute, dirent.name);
      const childRelative = relative ? `${relative}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        entries.push({ name: `${childRelative}/`, dir: true });
        await visit(childAbsolute, childRelative);
      } else if (dirent.isFile()) {
        entries.push({ name: childRelative, dir: false, contents: await fs.readFile(childAbsolute) });
      }
      // Symlinks and other special files are skipped — the bridge would reject
      // them anyway.
    }
  }

  await visit(TEMPLATE_DIR, "");

  const chunks: Buffer[] = [];
  for (const entry of entries) {
    chunks.push(tarHeader(entry.name, entry.dir, entry.contents?.byteLength ?? 0));
    if (entry.contents) {
      chunks.push(entry.contents);
      const pad = (512 - (entry.contents.byteLength % 512)) % 512;
      if (pad) chunks.push(Buffer.alloc(pad));
    }
  }
  chunks.push(Buffer.alloc(1024)); // two zero blocks
  return zlib.gzipSync(Buffer.concat(chunks));
}

// Minimal ustar header: name (100), mode (8), uid (8), gid (8), size (12),
// mtime (12), chksum (8), typeflag (1), linkname (100), magic "ustar\0" + "00",
// uname (32), gname (32), devmajor (8), devminor (8), prefix (155), pad (12).
function tarHeader(name: string, dir: boolean, size: number): Buffer {
  const header = Buffer.alloc(512);
  const nameBytes = Buffer.from(name, "utf8");
  if (nameBytes.byteLength > 100) {
    throw new Error(`template path too long for ustar header: ${name}`);
  }
  nameBytes.copy(header, 0);
  header.write(dir ? "0000755\0" : "0000644\0", 100, "ascii");
  header.write("0000000\0", 108, "ascii");
  header.write("0000000\0", 116, "ascii");
  header.write(size.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  header.write("00000000000\0", 136, "ascii"); // fixed mtime 0: deterministic tarballs
  header.write("        ", 148, "ascii"); // checksum field is spaces while summing
  header.write(dir ? "5" : "0", 156, "ascii");
  header.write("ustar\0" + "00", 257, "ascii");
  header.write("webcontainer\0", 265, "ascii");
  header.write("webcontainer\0", 297, "ascii");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return header;
}
