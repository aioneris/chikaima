import type { Store } from "./store.ts";

export interface Limits {
  /** Null: keep forever. */
  maxAgeDays: number | null;
  /** Null: no limit. */
  maxSizeMb: number | null;
}

export interface Expired {
  runs: Array<{ id: string; title: string; lastAt: number }>;
  /** Old comparisons, which hold results of their own. */
  comparisons: string[];
}

const DAY_MS = 86_400_000;

/** Which whole runs are past the limits, oldest first. Nothing that was active in the last day is ever included. */
export function expired(store: Store, limits: Limits, now: number): Expired {
  const runs = store.runSizes();
  const cutoff = limits.maxAgeDays === null ? -Infinity : now - limits.maxAgeDays * DAY_MS;
  const chosen = new Set(runs.filter((run) => run.lastAt < cutoff).map((run) => run.id));
  if (limits.maxSizeMb !== null) {
    const used = store.usedBytes();
    const total = runs.reduce((sum, run) => sum + run.weight, 0);
    const limit = limits.maxSizeMb * 1_000_000;
    // Indexes and other overhead are shared out in proportion to each run's text.
    let left = used * (runs.filter((run) => !chosen.has(run.id)).reduce((sum, run) => sum + run.weight, 0) / (total || 1));
    for (const run of runs) {
      if (left <= limit) break;
      if (chosen.has(run.id)) continue;
      chosen.add(run.id);
      left -= used * (run.weight / total);
    }
  }
  return {
    runs: runs.filter((run) => chosen.has(run.id) && run.lastAt < now - DAY_MS).map(({ id, title, lastAt }) => ({ id, title, lastAt })),
    comparisons: store.comparisons(() => false).filter((comparison) => comparison.createdAt < Math.min(cutoff, now - DAY_MS)).map((comparison) => comparison.id),
  };
}
