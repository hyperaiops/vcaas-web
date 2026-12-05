const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** New Pi versions expose sessionId even before the JSONL file is created. */
export function sessionIdFromState(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  if ("sessionId" in value && typeof value.sessionId === "string" && SESSION_ID.test(value.sessionId)) {
    return value.sessionId.toLowerCase();
  }
  if (!("sessionFile" in value) || typeof value.sessionFile !== "string") return null;
  return /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(value.sessionFile)?.[1].toLowerCase() ?? null;
}

export function summarizeSessionPrompt(prompt: string): string {
  return Array.from(prompt.trim().replace(/\s+/gu, " ")).slice(0, 120).join("");
}

/** Session filenames escape ISO timestamp punctuation; keep paths unchanged and
 * normalize only when displaying their date in the UI. */
export function sessionTimestamp(value: string): string {
  return value.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, "T$1:$2:$3.$4Z");
}
