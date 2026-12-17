import "server-only";

/** Generate a short command that only follows HTTPS redirects. */
export function serverSetupCommand(url: string): string {
  const safeUrl = url.replace(/'/g, "'\\''");
  return `curl -fsSL --proto-redir '=https' '${safeUrl}' | sudo sh`;
}
