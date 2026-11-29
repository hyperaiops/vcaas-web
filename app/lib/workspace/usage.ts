import "server-only";
import fs from "node:fs/promises";
import path from "node:path";

// Env-configurable user quotas (see .env.local / deploy manifests):
//   MAX_WORKSPACES_PER_USER    - max projects one account may create (default 3)
//   WORKSPACE_MAX_AGENT_BYTES  - per-project disk ceiling; over it the agent
//                                refuses new prompts (default 2 GiB)
const DEFAULT_MAX_WORKSPACES = 3;
const DEFAULT_MAX_AGENT_BYTES = 2 * 1024 * 1024 * 1024;

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a positive integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

export function getUserQuotas(): { maxWorkspaces: number; maxAgentBytes: number } {
  return {
    maxWorkspaces: positiveInt("MAX_WORKSPACES_PER_USER", DEFAULT_MAX_WORKSPACES),
    maxAgentBytes: positiveInt("WORKSPACE_MAX_AGENT_BYTES", DEFAULT_MAX_AGENT_BYTES),
  };
}

// Node-native recursive walk (no `du` dependency — macOS du lacks `-sb`, and a
// subprocess per request is harder to bound). Sums st_size of regular files,
// which matches what users perceive as "project size"; directories/symlinks
// contribute nothing. A typical workspace is a few thousand files, so a walk
// completes in tens of milliseconds.
export async function workspaceDiskUsage(rootPath: string): Promise<number> {
  let total = 0;
  async function visit(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    await Promise.all(entries.map(async (entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return visit(full);
      if (!entry.isFile()) return; // skip symlinks, sockets, etc.
      const stat = await fs.stat(full).catch(() => null);
      if (stat) total += stat.size;
    }));
  }
  try {
    await visit(rootPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  return total;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
