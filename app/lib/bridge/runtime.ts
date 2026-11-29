// Single runtime mode: the agent always runs as the workspace's PiWorker,
// reached over its Service/WebSocket. There is no local mode — workspace files
// live on the agent's Longhorn volume, so spawning a local `pi` binary against
// local disk is no longer meaningful.
import "server-only";

export class BridgeLifecycleError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
