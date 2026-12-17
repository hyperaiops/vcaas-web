import "server-only";

import { resolve4, resolve6 } from "node:dns/promises";
import { isIP } from "node:net";
import { domainToASCII } from "node:url";

/** A trusted, server-controlled resolver. Both methods must return all records. */
export type SshTargetResolver = {
  resolve4(hostname: string): Promise<string[]>;
  resolve6(hostname: string): Promise<string[]>;
};

export type ValidatedSshTarget = Readonly<{
  /** The exact hostname or IP supplied by the caller, for SSH host-key verification. */
  hostname: string;
  port: number;
  /** Connect to this literal address, never to hostname or a re-resolved address. */
  address: string;
  family: 4 | 6;
}>;

const systemResolver: SshTargetResolver = { resolve4, resolve6 };

type Network = readonly [bytes: readonly number[], prefix: number];

// Conservatively reject whole special-purpose ranges, including any globally
// reachable exceptions within them. Keep this policy current as registries change.
const blockedIPv4: readonly Network[] = [
  [[0, 0, 0, 0], 8],        // this network
  [[10, 0, 0, 0], 8],       // private
  [[100, 64, 0, 0], 10],    // shared address space
  [[127, 0, 0, 0], 8],      // loopback
  [[168, 63, 129, 16], 32], // Azure platform virtual IP
  [[169, 254, 0, 0], 16],   // link-local / cloud metadata
  [[172, 16, 0, 0], 12],    // private
  [[192, 0, 0, 0], 24],     // IETF protocol assignments
  [[192, 0, 2, 0], 24],     // documentation
  [[192, 31, 196, 0], 24],  // AS112 anycast
  [[192, 52, 193, 0], 24],  // AMT
  [[192, 88, 99, 0], 24],   // deprecated 6to4 relay
  [[192, 168, 0, 0], 16],   // private
  [[192, 175, 48, 0], 24],  // AS112 anycast
  [[198, 18, 0, 0], 15],    // benchmarking
  [[198, 51, 100, 0], 24],  // documentation
  [[203, 0, 113, 0], 24],   // documentation
  [[224, 0, 0, 0], 4],      // multicast
  [[240, 0, 0, 0], 4],      // reserved and limited broadcast
];

// A conservative subset of globally scoped IPv6 allocations. This also rejects
// much unallocated space, IPv4 translation/transition ranges and new allocations
// outside this subset until reviewed; inclusion does not imply actual routing.
const allowedIPv6: readonly Network[] = [
  [[0x20, 0x01], 16],
  [[0x20, 0x03], 16],
  [[0x24, 0x00], 12],
  [[0x26, 0x00], 12],
  [[0x26, 0x10, 0x00], 23],
  [[0x26, 0x20, 0x00], 23],
  [[0x28, 0x00], 12],
  [[0x2a, 0x00], 12],
  [[0x2c, 0x00], 12],
];
const blockedIPv6: readonly Network[] = [
  [[0x20, 0x01, 0x00], 23],             // IETF protocol assignments, including Teredo
  [[0x20, 0x01, 0x0d, 0xb8], 32],       // documentation
  [[0x26, 0x20, 0x00, 0x4f, 0x80, 0x00], 48], // AS112 anycast
];

function inNetwork(address: readonly number[], [network, prefix]: Network): boolean {
  const wholeBytes = Math.floor(prefix / 8);
  for (let i = 0; i < wholeBytes; i++) {
    if (address[i] !== network[i]) return false;
  }
  const remaining = prefix % 8;
  return remaining === 0 || (address[wholeBytes] & (0xff << (8 - remaining))) ===
    (network[wholeBytes] & (0xff << (8 - remaining)));
}

function validateHostname(hostname: string): string {
  if (typeof hostname !== "string") throw new Error("Invalid SSH hostname");
  // Accept an optional root dot, but always query the absolute name to prevent
  // resolver search domains from changing the destination.
  const name = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  if (name.length > 253 || !/^[\x00-\x7f]+$/.test(name)) throw new Error("Invalid SSH hostname");
  const labels = name.split(".");
  if (labels.length < 2 || labels.some((label) =>
    label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)
  ) || !/^[a-z]/i.test(labels[labels.length - 1])) {
    throw new Error("Invalid SSH hostname");
  }
  const canonical = name.toLowerCase();
  // Reject malformed/noncanonical IDNA A-labels and alternate numeric IP forms.
  if (domainToASCII(canonical) !== canonical || isIP(canonical) !== 0) {
    throw new Error("Invalid SSH hostname");
  }
  return `${canonical}.`;
}

function ipv6Bytes(address: string): { bytes: number[]; canonical: string } {
  // URL serializes valid IPv6 (including dotted suffixes) into hex groups.
  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const [left, right] = canonical.split("::");
  const before = left ? left.split(":") : [];
  const after = right ? right.split(":") : [];
  const groups = right === undefined ? before : [...before, ...Array(8 - before.length - after.length).fill("0"), ...after];
  const bytes = groups.flatMap((group) => {
    const value = parseInt(group, 16);
    return [value >>> 8, value & 0xff];
  });
  return { bytes, canonical };
}

function validateAddress(address: unknown, family: 4 | 6): string {
  if (typeof address !== "string" || address.includes("%") || isIP(address) !== family) {
    throw new Error("Invalid DNS address");
  }
  if (family === 4) {
    const bytes = address.split(".").map(Number);
    if (blockedIPv4.some((network) => inNetwork(bytes, network))) throw new Error("Unsafe DNS address");
    return address;
  }
  const { bytes, canonical } = ipv6Bytes(address);
  // The global-unicast allowlist also excludes all IPv4-mapped/compatible,
  // NAT64, loopback, unspecified, ULA, link-local and multicast addresses.
  if (!allowedIPv6.some((network) => inNetwork(bytes, network)) || blockedIPv6.some((network) => inNetwork(bytes, network))) {
    throw new Error("Unsafe DNS address");
  }
  return canonical;
}

/**
 * Validate an ASCII FQDN or literal IP and SSH port. For FQDNs, resolve both
 * address families and return one validated literal IP. Literals are checked
 * directly without DNS. Any unsafe, malformed, or unexpected-family record
 * rejects the whole result. An ENODATA family is absent; other DNS errors fail
 * closed, even when the other family succeeded. No SSH connection is opened.
 *
 * Security contract: for each connection, connect directly to `address` with
 * `family` and `port` (do not hand `hostname` to a connector, proxy, shell, or
 * remote host for resolution). Authenticate the SSH host key against a trusted
 * key for the original hostname and port; never accept an unknown/changed key
 * automatically. On any retry or new connection, call this function again and
 * pin the newly returned address. The optional resolver is for trusted server
 * code/testing only; it must return complete DNS answers and never be supplied
 * by an untrusted request. DNS can change independently between queries.
 *
 * This static address policy cannot guarantee actual routing, prevent NAT or
 * transparent proxy redirection, attest DNS completeness, or enforce pinning and
 * host-key checking in a caller. Apply independent egress/network controls too.
 */
export async function validateSshTarget(
  hostname: string,
  port: number,
  resolver: SshTargetResolver = systemResolver,
): Promise<ValidatedSshTarget> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid SSH port");
  // Scoped IPv6 addresses are not portable identities and must never be used.
  const family = typeof hostname === "string" && !hostname.includes("%") ? isIP(hostname) : 0;
  if (family === 4 || family === 6) {
    return Object.freeze({ hostname, port, address: validateAddress(hostname, family), family });
  }
  const query = validateHostname(hostname);

  const results = await Promise.allSettled([
    Promise.resolve().then(() => resolver.resolve4(query)),
    Promise.resolve().then(() => resolver.resolve6(query)),
  ]);
  const addresses: { address: string; family: 4 | 6 }[] = [];
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") {
      if (result.reason?.code === "ENODATA") continue;
      throw new Error("Unable to resolve SSH hostname");
    }
    if (!Array.isArray(result.value)) throw new Error("Invalid DNS response");
    const family = index === 0 ? 4 : 6;
    for (const value of result.value) addresses.push({ address: validateAddress(value, family), family });
  }
  if (addresses.length === 0) throw new Error("SSH hostname has no addresses");
  return Object.freeze({ hostname, port, ...addresses[0] });
}
