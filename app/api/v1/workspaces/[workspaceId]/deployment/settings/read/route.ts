import { requireOwnedWorkspace } from "@/app/lib/auth/access";
import { getPrisma } from "@/app/lib/db";
import { managedEnvironmentPurpose } from "@/app/lib/deployment/settings";
import { errorResponse, jsonResponse } from "@/app/lib/workspace/api-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ workspaceId: string }> };

export async function POST(request: Request, { params }: Context) {
  const { workspaceId } = await params;
  const auth = await requireOwnedWorkspace(workspaceId, request).catch(() => null);
  if (!auth) return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "项目部署设置暂时不可用。");
  if (!auth.ok) return auth.response;
  try {
    // Read the configuration and its values from one consistent snapshot.
    const db = await getPrisma();
    const configuration = await db.$transaction((tx) => tx.workspaceDeployment.findFirst({
      where: { workspaceId, ownerId: auth.user.id },
      select: {
        serverId: true, appName: true, domain: true, mode: true, acmeEmail: true, version: true,
        secrets: { select: { purpose: true, value: true }, orderBy: { purpose: "asc" } },
      },
    }), { isolationLevel: "RepeatableRead" });
    if (!configuration) return jsonResponse({ configuration: null });
    const environment = configuration.secrets.flatMap(({ purpose, value }) => {
      const match = managedEnvironmentPurpose(purpose);
      return match ? [{ name: match.name, value, source: purpose }] : [];
    });
    return jsonResponse({ configuration: {
      serverId: configuration.serverId,
      appName: configuration.appName,
      domain: configuration.domain,
      mode: configuration.mode,
      letsencryptEmail: configuration.acmeEmail,
      version: configuration.version,
      environment,
    } }, 200, { "x-content-type-options": "nosniff" });
  } catch {
    return errorResponse(503, "DEPLOYMENT_UNAVAILABLE", "项目部署设置暂时不可用。");
  }
}
