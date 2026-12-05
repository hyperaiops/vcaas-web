export type CloudComputerState = "on" | "off" | "starting" | "stopping" | "unknown";

type Worker = { metadata?: { deletionTimestamp?: unknown } };
type Workload = {
  metadata?: { deletionTimestamp?: unknown; generation?: number };
  spec?: { replicas?: number };
  status?: { observedGeneration?: number; replicas?: number; readyReplicas?: number; availableReplicas?: number; updatedReplicas?: number };
};

/** A CR's Ready condition can outlive its pod. Read the actual Deployment's
 * desired replicas and observed rollout instead of treating that flag as live. */
export function classifyCloudComputer(worker: Worker | null, workload: Workload | null): CloudComputerState {
  if (!worker) return "off";
  if (worker.metadata?.deletionTimestamp || workload?.metadata?.deletionTimestamp) return "stopping";
  if (!workload) return "starting";
  const desired = workload.spec?.replicas ?? 1;
  const status = workload.status;
  if (desired === 0) return (status?.replicas ?? 0) > 0 ? "stopping" : "off";
  if ((status?.observedGeneration ?? 0) < (workload.metadata?.generation ?? 1)) return "starting";
  return (status?.readyReplicas ?? 0) >= desired && (status?.availableReplicas ?? 0) >= desired &&
    (status?.updatedReplicas ?? 0) >= desired ? "on" : "starting";
}
