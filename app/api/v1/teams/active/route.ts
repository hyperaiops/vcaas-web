import { cookies } from "next/headers";
import { jsonResponse, errorResponse } from "@/app/lib/workspace/api-helpers";
import { requireUser } from "@/app/lib/auth/access";
import { SESSION_COOKIE } from "@/app/lib/auth/config";
import { setActiveOrg } from "@/app/lib/auth/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// PUT { teamId: string | null } — scope the dashboard to a team, or null for
// the personal space. Membership is checked against the sign-in claims.
export async function PUT(request: Request) {
  const auth = await requireUser(request);
  if (!auth.ok) return auth.response;
  let body: { teamId?: unknown };
  try { body = await request.json(); } catch {
    return errorResponse(400, "INVALID_REQUEST", "请求正文必须是有效的 JSON。");
  }
  const teamId = body?.teamId;
  if (teamId !== null && typeof teamId !== "string") {
    return errorResponse(400, "INVALID_REQUEST", "teamId 必须是字符串或 null。");
  }
  const token = (await cookies()).get(SESSION_COOKIE)!.value;
  if (!(await setActiveOrg(token, teamId))) return errorResponse(404, "TEAM_NOT_FOUND", "你不是该团队的成员。");
  return jsonResponse({ apiVersion: "v1", activeTeamId: teamId });
}
