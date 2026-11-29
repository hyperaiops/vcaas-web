import "server-only";

/**
 * Resolve the commercial QQ group join link from env. Only https URLs on the
 * official QQ group hosts with no credentials/port are accepted; anything else
 * (including unset) yields null so the landing page hides the link.
 */
export function resolveQqGroupUrl(): string | null {
  const value = process.env.COMMERCIAL_QQ_GROUP_URL;
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && ["qm.qq.com", "jq.qq.com"].includes(url.hostname) && !url.username && !url.password && !url.port
      ? url.href : null;
  } catch {
    return null;
  }
}
