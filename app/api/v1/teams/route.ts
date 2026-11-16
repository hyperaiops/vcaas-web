import { jsonResponse } from "@/app/lib/workspace/api-helpers";
import { requireUser } from "@/app/lib/auth/access";
import { listMemberships } from "@/app/lib/auth/store";
import type { TeamSummary } from "@/app/lib/workspace/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Teams are Logto organizations, captured from the sign-in claims.
export async function GET() {
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const teams: TeamSummary[] = (await listMemberships(auth.user.id)).map(({ orgId, name, roles }) => ({ id: orgId, name, roles }));
  return jsonResponse({ apiVersion: "v1", activeTeamId: auth.user.activeOrgId, teams });
}
