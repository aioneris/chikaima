import { createHash } from "node:crypto";

/** Stable id: reading the same source twice yields the same ids, so re-reading never duplicates history. */
export function stableId(prefix: string, ...parts: Array<string | number>): string {
  return `${prefix}_${createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 24)}`;
}
