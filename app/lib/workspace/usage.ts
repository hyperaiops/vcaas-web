import "server-only";

// Per-user project-count quota. Disk size is NOT enforced here — the hard limit
// is the Longhorn PVC capacity the PiWorker operator provisions per workspace
// (PI_WORKSPACE_STORAGE); the PVC fills up and writes fail with ENOSPC.
//   MAX_WORKSPACES_PER_USER - max projects one account may create (default 3)
const DEFAULT_MAX_WORKSPACES = 3;

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a positive integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

export function getUserQuotas(): { maxWorkspaces: number } {
  return { maxWorkspaces: positiveInt("MAX_WORKSPACES_PER_USER", DEFAULT_MAX_WORKSPACES) };
}
