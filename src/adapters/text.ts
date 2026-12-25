/** Helpers for reading agents' logs, whose shape can change without notice. */
export type Json = Record<string, unknown>;
export const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
export const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
export const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

export function oneLine(text: string, limit = 140): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/** The person's own words, without the context tags that the editor wraps around them. */
export function promptTitle(text: string): string {
  const command = /<command-name>([^<]+)<\/command-name>/.exec(text);
  if (command) return oneLine(`${command[1]} ${/<command-args>([^<]*)<\/command-args>/.exec(text)?.[1] ?? ""}`);
  const own = text.replace(/<(ide_[a-z_]+|system-reminder|pasted_content)\b[^>]*>[\s\S]*?<\/\1>/g, " ");
  return oneLine(own) || oneLine(text.replace(/<[^>]+>/g, " ")) || "(empty prompt)";
}
