import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  canManageWorkspace, createWorkspace, deleteWorkspace, getAccessibleWorkspace, getPrisma, listWorkspaces,
  updateWorkspaceRevision, getWorkspace,
} from "../app/lib/db";
import { createSession, listMemberships, sessionUser, setActiveOrg } from "../app/lib/auth/store";
import { membershipsFromClaims } from "../app/lib/auth/organizations";

const dir = mkdtempSync(path.join(tmpdir(), "teams-"));
process.env.WORKSPACE_DB_PATH = path.join(dir, "workspaces.db");
process.env.AUTH_CLIENT_SECRET = "test-secret";
process.env.AUTH_SESSION_KEY = "34".repeat(32);
process.env.AUTH_ORIGIN = "https://example.test";
process.env.AUTH_ISSUER = "https://issuer.example.test/oidc";
process.env.AUTH_CLIENT_ID = "test-client-id";
const expiry = () => Math.floor(Date.now() / 1000) + 3600;

after(async () => {
  await (await getPrisma()).$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

// Signs a user in with the given memberships and returns their id and session token.
async function signIn(subject: string, memberships: { orgId: string; name: string; roles: string[] }[]) {
  const session = await createSession(subject, subject, `id-token-${subject}`, expiry(), memberships);
  const user = await sessionUser(session.token);
  assert.ok(user);
  return { id: user.id, token: session.token };
}

test("membershipsFromClaims reads Logto organization claims and drops malformed entries", () => {
  const memberships = membershipsFromClaims(
    { organizations: ["org-a", "org-b", "bad id!", 3], organization_roles: ["org-a:admin", "org-a:member", "org-b:member", "nocolon", ":x"] },
    { organization_data: [{ id: "org-a", name: " Team A " }] },
  );
  assert.deepEqual(memberships, [
    { orgId: "org-a", name: "Team A", roles: ["admin", "member"] },
    { orgId: "org-b", name: "org-b", roles: ["member"] },
  ]);
  assert.deepEqual(membershipsFromClaims({}), []);
});

test("memberships are replaced at sign-in and scope the active team", async () => {
  const alice = await signIn("alice", [{ orgId: "org-a", name: "Team A", roles: ["member"] }]);
  assert.deepEqual(await listMemberships(alice.id), [{ orgId: "org-a", name: "Team A", roles: ["member"] }]);
  assert.equal(await setActiveOrg(alice.token, "org-other"), false);
  assert.equal(await setActiveOrg(alice.token, "org-a"), true);
  assert.equal((await sessionUser(alice.token))?.activeOrgId, "org-a");
  assert.equal(await setActiveOrg(alice.token, null), true);
  assert.equal((await sessionUser(alice.token))?.activeOrgId, null);

  // Leaving the team (next sign-in without it) drops the stale active team.
  assert.equal(await setActiveOrg(alice.token, "org-a"), true);
  await signIn("alice", []);
  assert.deepEqual(await listMemberships(alice.id), []);
  assert.equal((await sessionUser(alice.token))?.activeOrgId, null);
});

test("team workspaces are shared with members; deletion needs the creator or an admin", async () => {
  const owner = await signIn("owner", [{ orgId: "org-t", name: "T", roles: ["member"] }]);
  const peer = await signIn("peer", [{ orgId: "org-t", name: "T", roles: ["member"] }]);
  const admin = await signIn("admin", [{ orgId: "org-t", name: "T", roles: ["admin"] }]);
  const outsider = await signIn("outsider", []);

  const personal = await createWorkspace({ id: "personal-ws", name: "P", rootPath: "/p", ownerId: owner.id });
  const team = await createWorkspace({ id: "team-ws", name: "T", rootPath: "/t", ownerId: owner.id, orgId: "org-t" });

  // Personal space: only the owner.
  assert.ok(await getAccessibleWorkspace(personal.id, owner.id));
  assert.equal(await getAccessibleWorkspace(personal.id, peer.id), null);
  assert.deepEqual((await listWorkspaces(owner.id)).map((w) => w.id), ["personal-ws"]);
  assert.deepEqual(await listWorkspaces(peer.id), []);

  // Team space: every member, never outsiders.
  for (const user of [owner, peer, admin]) {
    assert.ok(await getAccessibleWorkspace(team.id, user.id));
    assert.deepEqual((await listWorkspaces(user.id, "org-t")).map((w) => w.id), ["team-ws"]);
  }
  assert.equal(await getAccessibleWorkspace(team.id, outsider.id), null);
  assert.deepEqual(await listWorkspaces(outsider.id, "org-t"), []);

  // Revisions follow access.
  await updateWorkspaceRevision(team.id, "from-outsider", outsider.id);
  assert.equal((await getWorkspace(team.id))?.revision, null);
  await updateWorkspaceRevision(team.id, "from-peer", peer.id);
  assert.equal((await getWorkspace(team.id))?.revision, "from-peer");

  // canDelete in listings matches canManageWorkspace.
  const canDelete = async (userId: string) => (await listWorkspaces(userId, "org-t"))[0]?.canDelete;
  assert.equal(await canDelete(owner.id), true);
  assert.equal(await canDelete(peer.id), false);
  assert.equal(await canDelete(admin.id), true);
  assert.equal(await canManageWorkspace(team.id, outsider.id), false);

  // A creator who left the team can no longer manage its workspace.
  await signIn("owner", []);
  assert.equal(await canManageWorkspace(team.id, owner.id), false);
  assert.equal(await deleteWorkspace(team.id, owner.id), false);
  assert.equal(await deleteWorkspace(team.id, peer.id), false);
  assert.equal(await deleteWorkspace(team.id, admin.id), true);
  assert.equal(await getWorkspace(team.id), null);
});
