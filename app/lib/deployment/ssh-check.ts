import "server-only";

import { createHash } from "node:crypto";
import { Socket } from "node:net";
import { Client } from "ssh2";
import type { ValidatedSshTarget } from "./ssh-target";

export type DokkuStatus = "ready" | "not_installed" | "unavailable" | "docker_unavailable" | "unknown";
export type SshCheckResult =
  | { status: "host_unverified" | "host_changed"; fingerprint: string }
  | { status: "connected"; fingerprint: string; dokku: DokkuStatus }
  | { status: "auth_failed" | "unreachable" | "timeout" | "configuration_changed" };

// Fixed read-only diagnostics only; never interpolate user input or return the
// output. Docker may be unavailable because of permissions, not just downtime.
const DOKKU_CHECK = [
  "command -v dokku >/dev/null 2>&1 || { printf 'WEBIDE_DOKKU_MISSING\\n'; exit 20; }",
  "dokku version >/dev/null 2>&1 || { printf 'WEBIDE_DOKKU_UNAVAILABLE\\n'; exit 21; }",
  "command -v docker >/dev/null 2>&1 || { printf 'WEBIDE_DOCKER_UNAVAILABLE\\n'; exit 22; }",
  "docker info >/dev/null 2>&1 || { printf 'WEBIDE_DOCKER_UNAVAILABLE\\n'; exit 23; }",
  "printf 'WEBIDE_DOKKU_READY\\n'",
].join("; ");

/** Calculate the host fingerprint for comparison before authentication. */
export function sshHostFingerprint(key: Buffer): string {
  return `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
}

/**
 * Connect only to an address already validated and pinned by the caller.
 * Unknown or changed host keys are rejected before user authentication. Once
 * the caller revalidates the configuration, run only fixed Dokku diagnostics.
 */
export function checkSshConnection(
  target: ValidatedSshTarget,
  username: string,
  privateKey: string | undefined,
  trustedFingerprint: string | null,
  pendingFingerprints: readonly string[],
  signal: AbortSignal,
  onAuthenticated: (fingerprint: string) => Promise<boolean>,
): Promise<SshCheckResult> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve({ status: "timeout" }); return; }
    const client = new Client();
    const socket = new Socket();
    let observed: string | null = null;
    let rejectedHost: "host_unverified" | "host_changed" | null = null;
    let authenticated = false;
    let finished = false;

    function finish(result: SshCheckResult) {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", onAbort);
      try { client.end(); } catch { /* The handshake may not have started. */ }
      socket.destroy();
      resolve(result);
    }
    const unknownDokku = (): SshCheckResult => authenticated && observed
      ? { status: "connected", fingerprint: observed, dokku: "unknown" }
      : { status: "unreachable" };
    const onAbort = () => finish(authenticated ? unknownDokku() : { status: "timeout" });
    signal.addEventListener("abort", onAbort, { once: true });
    socket.on("connect", () => {
      const address = socket.remoteAddress;
      try {
        const sameAddress = target.family === 4 ? address === target.address :
          !!address && new URL(`http://[${address}]/`).hostname === new URL(`http://[${target.address}]/`).hostname;
        if (!sameAddress) finish({ status: "unreachable" });
      } catch { finish({ status: "unreachable" }); }
    });
    socket.on("error", () => { if (!finished) finish(unknownDokku()); });
    client.on("ready", () => {
      if (!observed || !privateKey) { finish({ status: "unreachable" }); return; }
      const fingerprint = observed;
      void onAuthenticated(fingerprint).then((valid) => {
        if (finished) return;
        if (!valid) { finish({ status: "configuration_changed" }); return; }
        authenticated = true;
        try {
          client.exec(DOKKU_CHECK, (error, stream) => {
            if (finished) { stream?.close(); return; }
            if (error) { finish(unknownDokku()); return; }
            let exitCode: number | null = null;
            let output = "";
            stream.on("data", (chunk: Buffer) => {
              if (output.length + chunk.length > 4096) { finish(unknownDokku()); return; }
              output += chunk.toString("utf8");
            });
            stream.stderr.on("data", () => {});
            stream.on("exit", (code) => { if (typeof code === "number") exitCode = code; });
            stream.on("error", () => finish(unknownDokku()));
            stream.on("close", (code: unknown) => {
              const status = typeof code === "number" ? code : exitCode;
              const lines = output.split(/\r?\n/);
              const dokku: DokkuStatus = status === 0 && lines.includes("WEBIDE_DOKKU_READY") ? "ready" :
                status === 20 && lines.includes("WEBIDE_DOKKU_MISSING") ? "not_installed" :
                status === 21 && lines.includes("WEBIDE_DOKKU_UNAVAILABLE") ? "unavailable" :
                (status === 22 || status === 23) && lines.includes("WEBIDE_DOCKER_UNAVAILABLE") ? "docker_unavailable" : "unknown";
              finish({ status: "connected", fingerprint, dokku });
            });
          });
        } catch { finish(unknownDokku()); }
      }).catch(() => finish({ status: "configuration_changed" }));
    });
    client.on("error", (error: Error & { level?: string }) => {
      if (authenticated) finish(unknownDokku());
      else if (rejectedHost && observed) finish({ status: rejectedHost, fingerprint: observed });
      else if (signal.aborted || error.level === "client-timeout") finish({ status: "timeout" });
      else if (error.level === "client-authentication") finish({ status: "auth_failed" });
      else finish({ status: "unreachable" });
    });
    client.on("close", () => {
      if (authenticated) finish(unknownDokku());
      else if (rejectedHost && observed) finish({ status: rejectedHost, fingerprint: observed });
      else finish({ status: "unreachable" });
    });
    try {
      // A literal, policy-checked address is supplied to net.Socket; ssh2 must
      // not resolve the caller's hostname again after validation.
      socket.connect({ host: target.address, port: target.port, family: target.family });
      client.connect({
        sock: socket,
        username,
        privateKey,
        authHandler: ["publickey"],
        readyTimeout: 12_000,
        hostVerifier: (key: Buffer) => {
          observed = sshHostFingerprint(key);
          if (trustedFingerprint) {
            if (observed === trustedFingerprint) return true;
            rejectedHost = "host_changed";
            return false;
          }
          if (pendingFingerprints.includes(observed)) return true;
          rejectedHost = "host_unverified";
          return false;
        },
      });
    } catch {
      finish({ status: "unreachable" });
    }
  });
}
