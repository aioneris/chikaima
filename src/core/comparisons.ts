import type { Tokens } from "./store.ts";

export type EntryState = "waiting" | "setup" | "working" | "checking" | "done" | "failed" | "cancelled" | "interrupted";

export interface CheckResult {
  name: string;
  category: "test" | "build";
  ok: boolean | null;
  exitCode: number | null;
  durationMs: number;
  output: string;
}

export interface Rating {
  /** 1 to 5. */
  stars: number | null;
  rework: "none" | "minor" | "major" | null;
  note: string;
}

export interface EntryView extends Tokens {
  id: string;
  position: number;
  adapter: string;
  name: string;
  requestedModel: string | null;
  /** The model that did the work, from the recorded run. */
  models: string[];
  state: EntryState;
  runId: string | null;
  startedAt: number | null;
  durationMs: number | null;
  costUsd: number | null;
  denied: number | null;
  message: string | null;
  error: string | null;
  ref: string | null;
  files: Array<{ path: string; additions: number | null; deletions: number | null }> | null;
  checks: CheckResult[];
  rating: Rating | null;
}

export interface ComparisonView {
  id: string;
  root: string;
  base: string;
  task: string;
  createdAt: number;
  running: boolean;
  entries: EntryView[];
}

export interface TrendRow {
  name: string;
  model: string | null;
  /** How many finished results this row describes. */
  results: number;
  checksPassed: number;
  checksKnown: number;
  medianDurationMs: number | null;
  medianOutputTokens: number | null;
  medianLinesChanged: number | null;
  medianCostUsd: number | null;
  averageStars: number | null;
  rated: number;
}

function median(values: Array<number | null>): number | null {
  const known = values.filter((value) => value !== null).sort((a, b) => a - b);
  if (known.length === 0) return null;
  const middle = Math.floor(known.length / 2);
  return known.length % 2 === 1 ? known[middle]! : (known[middle - 1]! + known[middle]!) / 2;
}

/** How each agent and model has done over all comparisons. Unfinished work is left out. */
export function trends(comparisons: ComparisonView[]): TrendRow[] {
  const groups = new Map<string, EntryView[]>();
  for (const entry of comparisons.flatMap((comparison) => comparison.entries)) {
    if (entry.state !== "done" && entry.state !== "failed") continue;
    const key = JSON.stringify([entry.name, entry.models[0] ?? entry.requestedModel]);
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  return [...groups].map(([key, entries]) => {
    const [name, model] = JSON.parse(key) as [string, string | null];
    const checks = entries.flatMap((entry) => entry.checks).filter((check) => check.ok !== null);
    const stars = entries.map((entry) => entry.rating?.stars ?? null).filter((value) => value !== null);
    return {
      name, model, results: entries.length,
      checksPassed: checks.filter((check) => check.ok).length, checksKnown: checks.length,
      medianDurationMs: median(entries.map((entry) => entry.durationMs)),
      medianOutputTokens: median(entries.map((entry) => entry.output)),
      medianLinesChanged: median(entries.map((entry) => (entry.files ? entry.files.reduce((sum, file) => sum + (file.additions ?? 0) + (file.deletions ?? 0), 0) : null))),
      medianCostUsd: median(entries.map((entry) => entry.costUsd)),
      averageStars: stars.length > 0 ? stars.reduce((sum, value) => sum + value, 0) / stars.length : null, rated: stars.length,
    };
  }).sort((a, b) => b.results - a.results || a.name.localeCompare(b.name));
}
