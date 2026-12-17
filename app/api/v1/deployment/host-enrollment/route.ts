import { getPrisma } from "@/app/lib/db";
import { acceptHostEnrollment, validHostFingerprints } from "@/app/lib/deployment/host-enrollment";
import { DeploymentInputError, readDeploymentJson } from "@/app/lib/deployment/inputs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

/** Machine callback: the bearer is never accepted in a URL or written to logs. */
export async function POST(request: Request) {
  // Do not trust caller-controlled forwarded-proto headers. The ingress must
  // preserve the external HTTPS URL and reject plaintext before forwarding.
  if (new URL(request.url).protocol !== "https:") return new Response(null, { status: 404, headers });
  const authorization = request.headers.get("authorization") ?? "";
  const match = /^Bearer ([A-Za-z0-9_.-]{1,512})$/.exec(authorization);
  if (!match) return new Response(null, { status: 404, headers });
  try {
    const body = await readDeploymentJson(request, 2048);
    if (Object.keys(body).length !== 1 || !validHostFingerprints(body.fingerprints)) return new Response(null, { status: 400, headers });
    const accepted = await acceptHostEnrollment(await getPrisma(), match[1], body.fingerprints);
    return new Response(null, { status: accepted ? 204 : 404, headers });
  } catch (error) {
    if (error instanceof DeploymentInputError) return new Response(null, { status: error.status, headers });
    return new Response(null, { status: 503, headers });
  }
}
