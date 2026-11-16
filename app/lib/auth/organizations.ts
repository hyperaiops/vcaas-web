import "server-only";
import type { Membership } from "./store";

const MAX_TEAMS = 100;
const isId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);

// Builds team memberships from Logto claims:
//   organizations:      ["<orgId>", ...]               (ID token)
//   organization_roles: ["<orgId>:<role>", ...]        (ID token)
//   organization_data:  [{ id, name, ... }, ...]       (userinfo; names only)
// Unknown or malformed entries are dropped; a missing name falls back to the ID.
export function membershipsFromClaims(claims: Record<string, unknown>, userinfo: Record<string, unknown> = {}): Membership[] {
  const orgIds = Array.isArray(claims.organizations) ? claims.organizations.filter(isId).slice(0, MAX_TEAMS) : [];
  const roles = new Map<string, string[]>();
  for (const entry of Array.isArray(claims.organization_roles) ? claims.organization_roles : []) {
    if (typeof entry !== "string") continue;
    const split = entry.indexOf(":");
    const orgId = entry.slice(0, split);
    const role = entry.slice(split + 1);
    if (split < 1 || !isId(orgId) || !role || role.length > 128) continue;
    roles.set(orgId, [...(roles.get(orgId) ?? []), role]);
  }
  const names = new Map<string, string>();
  for (const source of [claims.organization_data, userinfo.organization_data]) {
    for (const org of Array.isArray(source) ? source : []) {
      if (org && typeof org === "object" && isId(org.id) && typeof org.name === "string" && org.name.trim()) {
        names.set(org.id, org.name.trim().slice(0, 128));
      }
    }
  }
  return [...new Set(orgIds)].map((orgId) => ({ orgId, name: names.get(orgId) ?? orgId, roles: roles.get(orgId) ?? [] }));
}
