import type { EventKind, Source } from "./types.ts";

export interface SearchQuery {
  /** Words to find in prompts, replies, commands, output, diffs and commit messages. "Quotes" keep words together. */
  text?: string;
  /** Part of a path, relative to the project. */
  file?: string;
  /** The start of a commit SHA. */
  commit?: string;
  actor?: string;
  model?: string;
  /** Epoch milliseconds: from is included, to is not. */
  from?: number;
  to?: number;
}

export interface SearchHit {
  /** The prompt or event to show in the timeline. */
  id: string;
  kind: "prompt" | EventKind;
  runId: string;
  runTitle: string;
  promptTitle: string | null;
  ts: number;
  source: Source | null;
  actor: string;
  model: string | null;
  excerpt: Excerpt;
}

export interface SearchResults {
  hits: SearchHit[];
  /** True when older matches were left out. */
  more: boolean;
}

/** Text split into plain and matching parts, in order. */
export type Excerpt = Array<{ text: string; match: boolean }>;

export interface FileHistoryEntry {
  /** The event to show in the timeline. */
  id: string;
  kind: "file_change" | "human_edit" | "commit";
  runId: string;
  runTitle: string;
  promptTitle: string | null;
  ts: number;
  source: Source;
  actor: string;
  actorType: "agent" | "human" | "system";
  model: string | null;
  operation: string | null;
  additions: number | null;
  deletions: number | null;
  commit: { sha: string; subject: string; source: Source; eventId: string } | null;
}

export interface CommitPrompt {
  runId: string;
  promptId: string;
  eventId: string;
  title: string;
  source: Source;
}

export function searchTerms(text: string): string[] {
  return [...text.matchAll(/"([^"]+)"|[^\s"]+/g)].map((match) => (match[1] ?? match[0]).trim()).filter((term) => /[\p{L}\p{N}]/u.test(term));
}

/** Every term must appear. Each one also matches longer words that start with it. */
export const matchExpression = (terms: string[]) => terms.map((term) => `"${term.replaceAll('"', '""')}"*`).join(" AND ");

/** Escapes text for LIKE ... ESCAPE '\\'. */
export const likeText = (text: string) => text.replace(/[\\%_]/g, "\\$&");

/** A short piece of the first text that contains a term, with the matches marked. */
export function excerpt(candidates: string[], terms: string[], width = 220): Excerpt {
  // The index ignores punctuation between words, so the excerpt has to as well.
  const patterns = terms.map((term) => (term.match(/[\p{L}\p{N}]+/gu) ?? []).join("[^\\p{L}\\p{N}]+")).filter(Boolean);
  const pattern = patterns.length > 0 ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${patterns.join("|")})`, "giu") : null;
  for (const candidate of pattern ? candidates : []) {
    const at = candidate.search(pattern!);
    if (at < 0) continue;
    const start = Math.max(0, at - 60);
    const piece = (start > 0 ? "…" : "") + candidate.slice(start, start + width).replace(/\s+/g, " ") + (start + width < candidate.length ? "…" : "");
    const parts: Excerpt = [];
    let last = 0;
    for (const match of piece.matchAll(pattern!)) {
      if (match.index > last) parts.push({ text: piece.slice(last, match.index), match: false });
      parts.push({ text: match[0], match: true });
      last = match.index + match[0].length;
    }
    if (last < piece.length) parts.push({ text: piece.slice(last), match: false });
    return parts;
  }
  return [{ text: candidates[0] ?? "", match: false }];
}
