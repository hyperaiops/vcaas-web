import { currentUser } from "@/app/lib/auth/access";
import { listMemberships } from "@/app/lib/auth/store";
import WorkspaceDashboard from "./components/WorkspaceDashboard";
import LoginLanding from "./components/LoginLanding";
import { resolveQqGroupUrl } from "./lib/landing-links";

export const dynamic = "force-dynamic";

export default async function Home() {
  const user = await currentUser();
  if (user) {
    const teams = (await listMemberships(user.id)).map(({ orgId, name, roles }) => ({ id: orgId, name, roles }));
    return <WorkspaceDashboard userName={user.name} teams={teams} initialTeamId={user.activeOrgId} />;
  }
  return <LoginLanding groupUrl={resolveQqGroupUrl()} />;
}
