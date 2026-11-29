import "server-only";

// Per-user project-count quota. Disk size is NOT enforced here — the hard limit
// is the Longhorn PVC capacity the PiWorker operator provisions per workspace
// (PI_WORKSPACE_STORAGE); the PVC fills up and writes fail with ENOSPC.
//   MAX_WORKSPACES_PER_USER - max projects one account may create (default 3)
//   WORKSPACE_MAX_AGENT_BYTES - display-only ceiling shown next to the Longhorn
//                                actualSize; not enforced (default 2 GiB)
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
