import { join } from "node:path";

import { commitsSince, readCommit, type Commit } from "./git.ts";
import { stableId } from "./ids.ts";
import type { Store } from "./store.ts";
import type { LinkMethod, Source } from "./types.ts";

/** Logs arrive slightly after the fact. Wait this long before settling for a weaker match. */
const SETTLE_MS = 15_000;
const TIME_SLACK_MS = 5_000;
const GIVE_UP_MS = 10 * 60_000;

interface Match {
  method: LinkMethod;
  source: Source;
  prompts: Array<{ runId: string; promptId: string }>;
}

/** Links commits to the prompts behind them, strongest evidence first. */
export class CommitLinker {
  private readonly details = new Map<string, Commit>();
  /** Commits with no match, old enough that no more evidence is coming. */
  private readonly unmatched = new Set<string>();
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** Looks at every commit again, after an import added history. */
  reset(): void {
    this.unmatched.clear();
  }

  /** Returns the ids of runs that gained a commit. */
  async link(root: string, now: number): Promise<Set<string>> {
    const changed = new Set<string>();
    const intervals = this.store.intervals();
    if (intervals.length === 0) return changed;
    const since = Math.min(...intervals.map((interval) => interval.from));
    for (const { sha, ts, previousTs, made } of await commitsSince(root, since)) {
      if (this.unmatched.has(sha) || this.store.isLinked(sha)) continue;
      let commit = this.details.get(sha);
      if (!commit) {
        const read = await readCommit(root, sha);
        if (!read) continue;
        this.details.set(sha, (commit = read));
      }
      const match = this.match(root, commit, ts, previousTs, made, now - ts >= SETTLE_MS);
      if (!match) {
        if (now - ts > GIVE_UP_MS) this.unmatched.add(sha);
        continue;
      }
      const actor = { type: "human" as const, name: commit.author, model: null, provider: null };
      this.store.transaction(() => {
        for (const { runId, promptId } of match.prompts) {
          const run = this.store.runInfo(runId);
          if (!run) continue;
          // Commit times are whole seconds, so allow for the rounded-off part.
          const wanted = intervals.some((interval) =>
            (interval.sessionKey === null || interval.sessionKey === run.sessionKey) && ts + 999 >= interval.from && ts < (interval.to ?? Infinity));
          if (!wanted) {
            this.unmatched.add(sha);
            continue;
          }
          const eventId = stableId("ev", "commit", sha, promptId);
          this.store.append(run, [
            {
              type: "event", id: eventId, ts, ord: Number.MAX_SAFE_INTEGER, kind: "commit", promptId, parentEventId: null,
              // Git names the author, who is not necessarily whoever ran the command.
              actor, source: "reported", summary: commit.subject,
              payload: { sha, root, body: commit.body, author: commit.author, files: commit.files, method: match.method, linkSource: match.source },
            },
          ]);
          this.store.linkCommit({ sha, runId, promptId, eventId, method: match.method, source: match.source });
          changed.add(runId);
        }
      });
    }
    return changed;
  }

  private match(root: string, commit: Commit, ts: number, previousTs: number, made: boolean, settled: boolean): Match | null {
    const named = commit.promptIds.flatMap((promptId) => {
      const runId = this.store.promptRun(promptId);
      return runId ? [{ runId, promptId }] : [];
    });
    if (named.length > 0) return { method: "trailer", source: "reported", prompts: named };

    // Weaker evidence is about commits made here, not ones brought in from elsewhere.
    if (!made) return null;

    // git prints "[branch abc1234] subject" after a commit. Commit times are in whole seconds.
    const printed = this.store.commandsBetween(ts - 60_000, ts + 10 * 60_000).filter(({ command, output }) => {
      const sha = /^\[[^\]\n]* ([0-9a-f]{7,40})\]/m.exec(output)?.[1];
      return /\bgit\b[\s\S]*\bcommit\b/.test(command) && sha !== undefined && commit.sha.startsWith(sha);
    });
    if (printed.length > 0) return { method: "command-output", source: "inferred", prompts: unique(printed) };
    if (!settled) return null;

    const committed = new Set(commit.files.flatMap(({ path }) => [path, join(root, path)]));
    const changes = this.store.fileChangesBetween(previousTs, ts + 999).filter(({ path }) => committed.has(path));
    if (changes.length > 0) return { method: "files", source: "inferred", prompts: unique(changes) };

    const active = this.store.promptsActiveAt(ts + 999, TIME_SLACK_MS);
    return active.length > 0 ? { method: "time", source: "inferred", prompts: active } : null;
  }
}

function unique(matches: Array<{ runId: string; promptId: string }>): Match["prompts"] {
  return [...new Map(matches.map(({ runId, promptId }) => [promptId, { runId, promptId }])).values()];
}
