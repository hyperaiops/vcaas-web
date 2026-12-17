import { authConfig } from "@/app/lib/auth/config";
import { getPrisma } from "@/app/lib/db";
import { getHostEnrollmentForScript } from "@/app/lib/deployment/host-enrollment";
import { sshSetupScript } from "@/app/lib/deployment/ssh-setup";
import { setupKeyHash, verifySetupToken } from "@/app/lib/deployment/ssh-setup-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" };

/** A short-lived capability exposes the server setup script for its current public key. */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const setupToken = url.searchParams.get("token") ?? "";
  const token = verifySetupToken(setupToken);
  if (!token) return new Response("Not found", { status: 404, headers });
  try {
    const db = await getPrisma();
    const server = await db.server.findFirst({
      where: { id: token.serverId, ownerId: token.ownerId }, select: { sshUser: true, publicKey: true, hostKeyConfirmedAt: true },
    });
    if (!server || setupKeyHash(server.sshUser, server.publicKey) !== token.keyHash) {
      return new Response("Not found", { status: 404, headers });
    }
    const enrollmentId = url.searchParams.get("enrollment");
    if (!server.hostKeyConfirmedAt && !enrollmentId) return new Response("Not found", { status: 404, headers });
    const enrollment = enrollmentId ? await getHostEnrollmentForScript(db, setupToken, enrollmentId) : null;
    if (enrollmentId && !enrollment) return new Response("Not found", { status: 404, headers });
    const script = sshSetupScript(server.sshUser, server.publicKey, enrollment ? {
      callbackUrl: new URL("/api/v1/deployment/host-enrollment", authConfig().origin).href,
      token: enrollment.token,
    } : undefined);
    if (!script) return new Response("Not found", { status: 404, headers });
    return new Response(`#!/bin/sh\n${script}\n`, { headers });
  } catch {
    return new Response("Unavailable", { status: 503, headers });
  }
}
