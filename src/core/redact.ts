/**
 * Removes likely secrets before anything is written. This is pattern matching:
 * it catches common key formats, not every possible secret.
 */
const PATTERNS: Array<[label: string, pattern: RegExp]> = [
  ["private-key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g],
  ["anthropic-key", /\bsk-ant-[A-Za-z0-9_-]{16,}/g],
  ["api-key", /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}/g],
  ["stripe-key", /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g],
  ["gitlab-token", /\bglpat-[A-Za-z0-9_-]{20,}/g],
  ["npm-token", /\bnpm_[A-Za-z0-9]{30,}/g],
  ["slack-token", /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g],
  ["google-key", /\bAIza[A-Za-z0-9_-]{30,}/g],
  ["aws-key-id", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
];

const SECRET_NAME = "(?:api[_-]?key|secret(?:[_-]?(?:access[_-]?)?key)?|client[_-]?secret|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|passwd|password|private[_-]?key)";
const BEARER = /\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/=-]{16,}/g;
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@]{1,200}:)[^\s@/]{1,200}@/gi;
/** name = "value" or "name": "value" */
const QUOTED = new RegExp(`(${SECRET_NAME}["']?\\s*(?:=>|[:=])\\s*)(["'\`])(?!\\[REDACTED)[^"'\`\\s]{8,}\\2`, "gi");
/** ENV_STYLE_TOKEN=value. Upper case only, so ordinary code such as `token = next()` is left alone. */
const ENV = /\b([A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD)=)(?!\[REDACTED)[^\s"'`$]{6,}/g;
const SECRET_FIELD = new RegExp(`^${SECRET_NAME}$`, "i");

export function redactText(text: string): string {
  let out = text;
  for (const [label, pattern] of PATTERNS) out = out.replace(pattern, `[REDACTED:${label}]`);
  return out
    .replace(BEARER, "$1$2[REDACTED:credential]")
    .replace(URL_PASSWORD, "$1[REDACTED:password]@")
    .replace(QUOTED, "$1$2[REDACTED:secret]$2")
    .replace(ENV, "$1[REDACTED:secret]");
}

const SHORTENED = /\n\[Chikaima: \d+ more characters were not stored\]$/;

/** Redacts, then shortens. The order matters: cutting first could leave half a key that no pattern matches. */
export function cleanText(text: string, limit: number): string {
  const safe = redactText(text);
  if (safe.length <= limit) return safe;
  // Shared runs were shortened when first recorded, and must not be cut a second time.
  if (safe.length - (SHORTENED.exec(safe)?.[0].length ?? 0) <= limit) return safe;
  return `${safe.slice(0, limit)}\n[Chikaima: ${safe.length - limit} more characters were not stored]`;
}

export function cleanValue(value: unknown, limit: number, field?: string): unknown {
  if (typeof value === "string") {
    if (field && value && SECRET_FIELD.test(field)) return "[REDACTED:secret]";
    return cleanText(value, limit);
  }
  if (Array.isArray(value)) return value.map((entry) => cleanValue(entry, limit, field));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [redactText(key), cleanValue(entry, limit, key)]));
  }
  return value;
}
