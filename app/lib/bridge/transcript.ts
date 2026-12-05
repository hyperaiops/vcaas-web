export type TranscriptMessage = { role: "user" | "assistant"; text: string };

/** Pi RPC uses content strings or blocks; the persisted transcript uses text.
 * Only conversation text belongs in chat, not thinking or tool payloads. */
export function parseTranscriptMessages(value: unknown): TranscriptMessage[] {
  if (!Array.isArray(value)) throw new Error("Invalid session transcript");
  return value.flatMap((item: unknown) => {
    if (!item || typeof item !== "object" || !("role" in item)) return [];
    if (item.role !== "user" && item.role !== "assistant" && item.role !== "agent") return [];
    let text: string;
    if ("text" in item && typeof item.text === "string") text = item.text;
    else if ("content" in item && typeof item.content === "string") text = item.content;
    else if ("content" in item && Array.isArray(item.content)) {
      text = item.content.flatMap((part: unknown) => {
        if (!part || typeof part !== "object" || !("type" in part) || part.type !== "text" ||
            !("text" in part) || typeof part.text !== "string") return [];
        return [part.text];
      }).join("\n");
    } else return [];
    return text.trim() ? [{ role: item.role === "user" ? "user" as const : "assistant" as const, text }] : [];
  });
}
