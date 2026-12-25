import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

import { stableId } from "./ids.ts";
import { cleanText, cleanValue } from "./redact.ts";
import { standings, type Standing } from "./reviews.ts";
import type { Detail, ExportedRun } from "./share.ts";
import type { CheckResult, ComparisonView, EntryState, EntryView, Rating } from "./comparisons.ts";
import { excerpt, likeText, matchExpression, searchTerms, type CommitPrompt, type FileHistoryEntry, type SearchHit, type SearchQuery, type SearchResults } from "./search.ts";
import type { Actor, EventItem, EventKind, LinkMethod, PromptItem, RecordItem, RunInfo, Source, UsageItem } from "./types.ts";

const TEXT_LIMIT = 20_000;
const DIFF_LIMIT = 200_000;
const PROMPT_LIMIT = 200_000;

/** What search covers for an event. The delete trigger must produce exactly the text that was indexed. */
const indexed = (row: string) =>
  [
    `${row}.summary`,
    // An inferred check repeats the text of the command it came from.
    `CASE WHEN ${row}.kind = 'test_result' AND ${row}.source = 'inferred' THEN '' ELSE COALESCE(json_extract(${row}.payload, '$.command'), '') END`,
    ...["text", "message", "output", "diff", "body", "sha"].map((field) => `COALESCE(json_extract(${row}.payload, '$.${field}'), '')`),
    // Values only: field names such as "additions" would match in every entry.
    ...["input", "files"].map((field) => `COALESCE((SELECT group_concat(atom, ' ') FROM json_tree(${row}.payload, '$.${field}') WHERE type = 'text'), '')`),
  ].join(" || ' ' || ");
const UNINDEXED = "('gap', 'session_cost')";
const RUN_TITLE = "COALESCE((SELECT title FROM prompts t WHERE t.run_id = r.id AND t.parent_event_id IS NULL ORDER BY t.ts, t.ord LIMIT 1), '(prompt not recorded)')";

/**
 * Applied in order, tracked by SQLite's user_version. Released entries must never change; add new ones.
 * The WAL, foreign key and ordered migration setup follows the original Chikaima project (MIT).
 */
const MIGRATIONS = [
  `
  CREATE TABLE actors (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL, model TEXT, provider TEXT
  ) STRICT;
  CREATE TABLE runs (
    id TEXT PRIMARY KEY, adapter TEXT NOT NULL, session_key TEXT NOT NULL, cwd TEXT, branch TEXT,
    agent_version TEXT, started_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE prompts (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    parent_id TEXT REFERENCES prompts(id) ON DELETE CASCADE,
    parent_event_id TEXT,
    actor_id TEXT NOT NULL REFERENCES actors(id),
    ts INTEGER NOT NULL, ord INTEGER NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL
  ) STRICT;
  CREATE INDEX prompts_run ON prompts(run_id, ts, ord);
  CREATE INDEX prompts_parent ON prompts(parent_id);
  CREATE TABLE events (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    prompt_id TEXT REFERENCES prompts(id) ON DELETE CASCADE,
    parent_id TEXT,
    actor_id TEXT NOT NULL REFERENCES actors(id),
    ts INTEGER NOT NULL, ord INTEGER NOT NULL,
    kind TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('reported', 'estimated', 'inferred', 'human-entered')),
    summary TEXT NOT NULL, path TEXT, payload TEXT NOT NULL
  ) STRICT;
  CREATE INDEX events_run ON events(run_id, ts, ord);
  CREATE INDEX events_prompt ON events(prompt_id);
  CREATE INDEX events_path ON events(path, ts) WHERE path IS NOT NULL;
  CREATE TABLE usage (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    prompt_id TEXT REFERENCES prompts(id) ON DELETE CASCADE,
    ts INTEGER NOT NULL, model TEXT,
    input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost_usd REAL,
    source TEXT NOT NULL CHECK (source IN ('reported', 'estimated', 'inferred', 'human-entered'))
  ) STRICT;
  CREATE INDEX usage_run ON usage(run_id);
  CREATE INDEX usage_prompt ON usage(prompt_id);
  CREATE TABLE commit_links (
    sha TEXT NOT NULL,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    prompt_id TEXT NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,
    method TEXT NOT NULL CHECK (method IN ('trailer', 'command-output', 'files', 'time')),
    source TEXT NOT NULL,
    PRIMARY KEY (sha, prompt_id)
  ) STRICT;
  CREATE INDEX commit_links_run ON commit_links(run_id);

  CREATE TRIGGER runs_append_only BEFORE UPDATE ON runs BEGIN SELECT RAISE(ABORT, 'history is append-only'); END;
  CREATE TRIGGER prompts_append_only BEFORE UPDATE ON prompts BEGIN SELECT RAISE(ABORT, 'history is append-only'); END;
  CREATE TRIGGER events_append_only BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'history is append-only'); END;
  CREATE TRIGGER usage_append_only BEFORE UPDATE ON usage BEGIN SELECT RAISE(ABORT, 'history is append-only'); END;
  CREATE TRIGGER commit_links_append_only BEFORE UPDATE ON commit_links BEGIN SELECT RAISE(ABORT, 'history is append-only'); END;

  -- Settings, not history: when recording was on, what was deleted, and which logs are fully read.
  CREATE TABLE recording (
    id INTEGER PRIMARY KEY, session_key TEXT, from_ts INTEGER NOT NULL, to_ts INTEGER
  ) STRICT;
  CREATE TABLE deleted_runs (run_id TEXT PRIMARY KEY) STRICT;
  CREATE TABLE sources (path TEXT PRIMARY KEY, session_key TEXT NOT NULL, size INTEGER NOT NULL) STRICT;
  `,
  // The search index holds words only, not a second copy of the text. It is keyed by rowid, so never VACUUM
  // this database without rebuilding it. secure-delete removes a deleted run's words from the file at once.
  `
  CREATE VIRTUAL TABLE prompts_search USING fts5(text, content='');
  CREATE VIRTUAL TABLE events_search USING fts5(text, content='');
  INSERT INTO prompts_search(prompts_search, rank) VALUES ('secure-delete', 1);
  INSERT INTO events_search(events_search, rank) VALUES ('secure-delete', 1);
  CREATE TRIGGER prompts_index AFTER INSERT ON prompts BEGIN
    INSERT INTO prompts_search(rowid, text) VALUES (NEW.rowid, NEW.text);
  END;
  CREATE TRIGGER prompts_unindex AFTER DELETE ON prompts BEGIN
    INSERT INTO prompts_search(prompts_search, rowid, text) VALUES ('delete', OLD.rowid, OLD.text);
  END;
  CREATE TRIGGER events_index AFTER INSERT ON events WHEN NEW.kind NOT IN ${UNINDEXED} BEGIN
    INSERT INTO events_search(rowid, text) VALUES (NEW.rowid, ${indexed("NEW")});
  END;
  CREATE TRIGGER events_unindex AFTER DELETE ON events WHEN OLD.kind NOT IN ${UNINDEXED} BEGIN
    INSERT INTO events_search(events_search, rowid, text) VALUES ('delete', OLD.rowid, ${indexed("OLD")});
  END;
  INSERT INTO prompts_search(rowid, text) SELECT rowid, text FROM prompts;
  INSERT INTO events_search(rowid, text) SELECT e.rowid, ${indexed("e")} FROM events e WHERE e.kind NOT IN ${UNINDEXED};
  CREATE INDEX events_kind ON events(kind, ts);
  CREATE INDEX events_parent ON events(parent_id) WHERE parent_id IS NOT NULL;
  `,
  // Like runs, comparisons are a log: the current state is worked out from the events.
  `
  CREATE TABLE comparisons (
    id TEXT PRIMARY KEY, root TEXT NOT NULL, base_sha TEXT NOT NULL, task TEXT NOT NULL, created_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE comparison_entries (
    id TEXT PRIMARY KEY,
    comparison_id TEXT NOT NULL REFERENCES comparisons(id) ON DELETE CASCADE,
    position INTEGER NOT NULL, adapter TEXT NOT NULL, name TEXT NOT NULL, model TEXT
  ) STRICT;
  CREATE INDEX comparison_entries_comparison ON comparison_entries(comparison_id, position);
  CREATE TABLE comparison_events (
    seq INTEGER PRIMARY KEY,
    entry_id TEXT NOT NULL REFERENCES comparison_entries(id) ON DELETE CASCADE,
    ts INTEGER NOT NULL, kind TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('reported', 'estimated', 'inferred', 'human-entered')),
    -- Not a foreign key: it is known before the run's first event has been read.
    run_id TEXT, payload TEXT NOT NULL
  ) STRICT;
  CREATE INDEX comparison_events_entry ON comparison_events(entry_id, seq);
  CREATE INDEX comparison_events_run ON comparison_events(run_id) WHERE run_id IS NOT NULL;
  CREATE TRIGGER comparisons_append_only BEFORE UPDATE ON comparisons BEGIN SELECT RAISE(ABORT, 'history is append-only'); END;
  CREATE TRIGGER comparison_entries_append_only BEFORE UPDATE ON comparison_entries BEGIN SELECT RAISE(ABORT, 'history is append-only'); END;
  CREATE TRIGGER comparison_events_append_only BEFORE UPDATE ON comparison_events BEGIN SELECT RAISE(ABORT, 'history is append-only'); END;
  `,
  // Which runs came from someone else's file. Those say what others did, so they are no evidence about work done here.
  `
  CREATE TABLE shared_runs (
    run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    shared_by TEXT NOT NULL, exported_at INTEGER NOT NULL, added_at INTEGER NOT NULL,
    detail TEXT NOT NULL CHECK (detail IN ('full', 'activity'))
  ) STRICT;
  `,
  // The index option "secure-delete" made deleting a long run take many seconds. Merging the index after a deletion
  // removes the same words far sooner; see tidy(). Large runs are deleted in steps, and are hidden meanwhile.
  `
  INSERT INTO prompts_search(prompts_search, rank) VALUES ('secure-delete', 0);
  INSERT INTO events_search(events_search, rank) VALUES ('secure-delete', 0);
  CREATE TABLE removing (run_id TEXT PRIMARY KEY) STRICT;
  -- Null: never record this session again. A time: only what came after it, because older activity passed its limit.
  ALTER TABLE deleted_runs ADD COLUMN until_ts INTEGER;
  `,
];

/** Runs that did not work in the project folder itself: comparisons use worktrees, and shared runs happened elsewhere. */
const ELSEWHERE = "(SELECT run_id FROM comparison_events WHERE run_id IS NOT NULL UNION SELECT run_id FROM shared_runs UNION SELECT run_id FROM removing)";
const REMOVING = "(SELECT run_id FROM removing)";
/** Rows deleted at a time. Other connections wait for a step to end, so it has to be short. */
const STEP = 200;
/** Reviews can come long after the work, so they do not count as activity. */
const notReview = (row: string) => `NOT (${row}.kind IN ('approval', 'rejection', 'comment', 'withdrawal') AND json_extract(${row}.payload, '$.review') IS 1)`;

export interface Tokens {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
}

export interface RunSummary extends Tokens {
  id: string;
  adapter: string;
  sessionKey: string;
  title: string;
  startedAt: number;
  lastAt: number;
  branch: string | null;
  agentVersion: string | null;
  models: string[];
  promptCount: number;
  /** Whole-session cost as the agent reported it, or null. */
  costUsd: number | null;
  costPartial: boolean;
  shared: SharedInfo | null;
}

export interface SharedInfo {
  by: string;
  exportedAt: number;
  detail: Detail;
}

export interface PromptView extends Tokens {
  id: string;
  parentId: string | null;
  /** The tool call that sent this prompt. */
  parentEventId: string | null;
  ts: number;
  title: string;
  actor: Actor;
  /** False when a subagent's parent prompt was not recorded. */
  parentKnown: boolean;
}

export interface EventView {
  id: string;
  promptId: string | null;
  parentId: string | null;
  ts: number;
  kind: EventKind;
  source: Source;
  summary: string;
  actor: Actor;
  /** Small facts for the list. Text and diffs load when an event is opened. */
  facts: Record<string, unknown>;
  ord: number;
}

export interface RunView extends RunHead {
  events: EventView[];
}

/** A run without its events, which may be many. */
export interface RunHead {
  run: RunSummary;
  prompts: PromptView[];
  commits: Array<{ sha: string; promptId: string; method: LinkMethod; source: Source }>;
  /** Current decisions, by the prompt or event they are about. */
  reviews: Record<string, Standing[]>;
}

export interface Interval {
  sessionKey: string | null;
  from: number;
  to: number | null;
}

type Row = Record<string, SQLInputValue>;
type Condition = [sql: string, ...values: SQLInputValue[]];

export class Store {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private readonly actors = new Set<string>();

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    // Lets the file shrink after deletions. Only takes effect in a new database.
    this.db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    // secure_delete overwrites removed rows, so deleting a run really removes its text from disk.
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.transaction(() => {
      const version = Number((this.db.prepare("PRAGMA user_version").get() as Row).user_version);
      if (version > MIGRATIONS.length) throw new Error("This history was written by a newer version of Chikaima. Update the extension to open it.");
      for (const migration of MIGRATIONS.slice(version)) this.db.exec(migration);
      this.db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    });
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      // Some of these may just have been undone.
      this.actors.clear();
      throw error;
    }
  }

  private sql(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (!statement) this.statements.set(text, (statement = this.db.prepare(text)));
    return statement;
  }

  private all(text: string, ...values: SQLInputValue[]): Row[] {
    return this.sql(text).all(...values) as Row[];
  }

  private get(text: string, ...values: SQLInputValue[]): Row | undefined {
    return this.sql(text).get(...values) as Row | undefined;
  }

  // --- Recording control ---

  isRecording(): boolean {
    return this.get("SELECT 1 FROM recording WHERE session_key IS NULL AND to_ts IS NULL") !== undefined;
  }

  hasEverRecorded(): boolean {
    return this.get("SELECT 1 FROM recording WHERE session_key IS NULL") !== undefined;
  }

  startRecording(now: number): void {
    if (!this.isRecording()) this.sql("INSERT INTO recording (session_key, from_ts) VALUES (NULL, ?)").run(now);
  }

  stopRecording(now: number): void {
    this.sql("UPDATE recording SET to_ts = ? WHERE session_key IS NULL AND to_ts IS NULL").run(now);
  }

  /** Allows a past session to be read, up to now. Also undoes an earlier deletion, because the user asked for it. */
  importSession(sessionKey: string, runId: string, now: number): void {
    this.transaction(() => {
      this.sql("INSERT INTO recording (session_key, from_ts, to_ts) VALUES (?, 0, ?)").run(sessionKey, now);
      this.sql("DELETE FROM deleted_runs WHERE run_id = ?").run(runId);
      this.sql("DELETE FROM sources WHERE session_key = ?").run(sessionKey);
    });
  }

  /** Records one session from now on, whether or not recording is on in general. */
  recordSession(sessionKey: string, from: number): void {
    this.sql("INSERT INTO recording (session_key, from_ts) VALUES (?, ?)").run(sessionKey, from);
  }

  endSession(sessionKey: string, now: number): void {
    this.sql("UPDATE recording SET to_ts = ? WHERE session_key = ? AND to_ts IS NULL").run(now, sessionKey);
  }

  /** Closes sessions left open when the editor quit during a comparison. */
  endAllSessions(now: number): void {
    this.sql("UPDATE recording SET to_ts = ? WHERE session_key IS NOT NULL AND to_ts IS NULL").run(now);
  }

  intervals(): Interval[] {
    return this.all("SELECT session_key, from_ts, to_ts FROM recording").map((row) => ({
      sessionKey: row.session_key as string | null,
      from: Number(row.from_ts),
      to: row.to_ts === null ? null : Number(row.to_ts),
    }));
  }

  /** The moment up to which a run's activity is no longer wanted: Infinity if it was deleted, null if it was not. */
  private unwantedUntil(runId: string): number | null {
    if (this.get("SELECT 1 FROM removing WHERE run_id = ?", runId)) return Infinity;
    const row = this.get("SELECT until_ts FROM deleted_runs WHERE run_id = ?", runId);
    return row ? (row.until_ts === null ? Infinity : Number(row.until_ts)) : null;
  }

  sourceSize(path: string): number | null {
    const row = this.get("SELECT size FROM sources WHERE path = ?", path);
    return row ? Number(row.size) : null;
  }

  markSource(path: string, sessionKey: string, size: number): void {
    this.sql("INSERT INTO sources (path, session_key, size) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET size = excluded.size").run(path, sessionKey, size);
  }

  // --- Writing history ---

  /** Appends items to a run. Items already stored are ignored. Returns how many were new. */
  append(run: RunInfo, all: RecordItem[]): number {
    const until = this.unwantedUntil(run.id);
    const items = until === null ? all : all.filter((item) => item.ts > until);
    const first = items[0];
    if (!first) return 0;
    if (until !== null && !this.get("SELECT 1 FROM runs WHERE id = ?", run.id)) {
      items.unshift({
        type: "event", id: stableId("ev", "expired", run.id, until), ts: first.ts, ord: Math.max(0, first.ord - 1), kind: "gap", promptId: null, parentEventId: null,
        actor: { type: "system", name: "Chikaima", model: null, provider: null }, source: "reported",
        summary: "Earlier activity was deleted, because it passed the limit you set", payload: { reason: "limit", to: until },
      });
    }
    this.sql("INSERT OR IGNORE INTO runs (id, adapter, session_key, cwd, branch, agent_version, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      run.id, run.adapter, run.sessionKey, run.cwd, run.branch, run.agentVersion, first.ts,
    );
    let added = 0;
    for (const item of items) {
      if (item.type === "prompt") added += this.insertPrompt(run.id, item);
      else if (item.type === "event") added += this.insertEvent(run.id, item);
      else added += this.insertUsage(run.id, item);
    }
    return added;
  }

  private actor(actor: Actor): string {
    const id = stableId("ac", actor.type, actor.name, actor.model ?? "", actor.provider ?? "");
    if (!this.actors.has(id)) {
      this.sql("INSERT OR IGNORE INTO actors (id, type, name, model, provider) VALUES (?, ?, ?, ?, ?)").run(id, actor.type, actor.name, actor.model, actor.provider);
      this.actors.add(id);
    }
    return id;
  }

  private knownPrompt(id: string | null): string | null {
    return id && this.get("SELECT 1 FROM prompts WHERE id = ?", id) ? id : null;
  }

  private insertPrompt(runId: string, item: PromptItem): number {
    const parent = item.parentEventId ? this.get("SELECT prompt_id FROM events WHERE id = ? AND run_id = ?", item.parentEventId, runId) : undefined;
    return Number(
      this.sql("INSERT OR IGNORE INTO prompts (id, run_id, parent_id, parent_event_id, actor_id, ts, ord, title, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        item.id, runId, (parent?.prompt_id as string | null | undefined) ?? this.knownPrompt(item.parentPromptId ?? null), item.parentEventId, this.actor(item.actor), item.ts, item.ord,
        cleanText(item.title, 300), cleanText(item.text, PROMPT_LIMIT),
      ).changes,
    );
  }

  private insertEvent(runId: string, item: EventItem): number {
    const { diff, ...rest } = item.payload;
    const payload = cleanValue(rest, TEXT_LIMIT) as Record<string, unknown>;
    if (diff !== undefined) payload.diff = typeof diff === "string" ? cleanText(diff, DIFF_LIMIT) : null;
    return Number(
      this.sql("INSERT OR IGNORE INTO events (id, run_id, prompt_id, parent_id, actor_id, ts, ord, kind, source, summary, path, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        item.id, runId, this.knownPrompt(item.promptId), item.parentEventId, this.actor(item.actor), item.ts, item.ord, item.kind, item.source,
        cleanText(item.summary, 300), typeof payload.path === "string" ? payload.path : null, JSON.stringify(payload),
      ).changes,
    );
  }

  private insertUsage(runId: string, item: UsageItem): number {
    return Number(
      this.sql("INSERT OR IGNORE INTO usage (id, run_id, prompt_id, ts, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        item.id, runId, this.knownPrompt(item.promptId), item.ts, item.model, item.inputTokens, item.outputTokens, item.cacheReadTokens, item.cacheWriteTokens, item.costUsd, item.source,
      ).changes,
    );
  }

  linkCommit(link: { sha: string; runId: string; promptId: string; eventId: string; method: LinkMethod; source: Source }): void {
    this.sql("INSERT OR IGNORE INTO commit_links (sha, run_id, prompt_id, event_id, method, source) VALUES (?, ?, ?, ?, ?, ?)").run(
      link.sha, link.runId, link.promptId, link.eventId, link.method, link.source,
    );
  }

  /**
   * Hides a run at once and remembers that it is unwanted. `removalSteps` then deletes it. Without `until`, the
   * session is never recorded again; with it, only what happens after that moment is.
   */
  beginRemoval(runId: string, until: number | null = null): void {
    this.transaction(() => {
      this.sql("DELETE FROM comparisons WHERE id IN (SELECT n.comparison_id FROM comparison_entries n JOIN comparison_events e ON e.entry_id = n.id WHERE e.run_id = ?)").run(runId);
      this.sql("INSERT INTO deleted_runs (run_id, until_ts) VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET until_ts = excluded.until_ts").run(runId, until);
      this.sql("INSERT OR IGNORE INTO removing (run_id) SELECT id FROM runs WHERE id = ?").run(runId);
    });
  }

  /** Runs whose removal was started, including any the editor closed on. */
  removals(): string[] {
    return this.all("SELECT run_id FROM removing").map((row) => String(row.run_id));
  }

  /** Deletes everything attached to a run, one short transaction per step. Safe to stop and start again. */
  *removalSteps(runId: string): Generator<void> {
    const drop = (table: string, amount: number) => Number(this.sql(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE run_id = ? LIMIT ${amount})`).run(runId).changes) > 0;
    for (const [table, amount] of [["commit_links", STEP], ["usage", STEP * 10], ["events", STEP], ["prompts", STEP]] as const) while (drop(table, amount)) yield;
    this.transaction(() => {
      this.sql("DELETE FROM runs WHERE id = ?").run(runId);
      this.sql("DELETE FROM removing WHERE run_id = ?").run(runId);
    });
    yield* this.tidy();
  }

  /** Makes sure deleted text is gone from the disk: from the search index, the free space and the write-ahead log. */
  *tidy(): Generator<void> {
    const changes = () => Number(this.get("SELECT total_changes() AS n")!.n);
    for (const index of ["prompts_search", "events_search"]) {
      // Negative: merge everything into one piece, a little at a time. Fewer than two changes means it is done.
      for (let pages = -STEP; ; pages = STEP) {
        const before = changes();
        this.sql(`INSERT INTO ${index}(${index}, rank) VALUES ('merge', ?)`).run(pages);
        if (changes() - before < 2) break;
        yield;
      }
    }
    for (let left = Infinity; ; yield) {
      const free = Number(this.get("PRAGMA freelist_count")!.freelist_count);
      if (free === 0 || free >= left) break;
      left = free;
      this.db.exec("PRAGMA incremental_vacuum(2000)");
    }
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  /** Deletes a run in one go. */
  deleteRun(runId: string): void {
    this.beginRemoval(runId);
    for (const _ of this.removalSteps(runId));
  }

  /** Bytes in use, without free space that will be used again. */
  usedBytes(): number {
    const value = (name: string) => Number(Object.values(this.get(`PRAGMA ${name}`)!)[0]);
    return (value("page_count") - value("freelist_count")) * value("page_size");
  }

  /** Runs with their last activity and roughly how much text each holds, oldest first. */
  runSizes(): Array<{ id: string; title: string; lastAt: number; weight: number }> {
    return this.runs().reverse().map(({ id, title, lastAt }) => ({
      id, title, lastAt,
      weight: Number(this.get("SELECT (SELECT COALESCE(SUM(length(payload) + 300), 0) FROM events WHERE run_id = ?1) + (SELECT COALESCE(SUM(length(text) + 300), 0) FROM prompts WHERE run_id = ?1) AS n", id)!.n),
    }));
  }

  // --- Reading history ---

  runs(): RunSummary[] {
    return this.all(`SELECT id FROM runs WHERE id NOT IN ${REMOVING}`).map((row) => this.runSummary(String(row.id))!).sort((a, b) => b.lastAt - a.lastAt);
  }

  runSummary(runId: string): RunSummary | null {
    const row = this.get(
      `SELECT r.*,
        (SELECT title FROM prompts WHERE run_id = r.id AND parent_event_id IS NULL ORDER BY ts, ord LIMIT 1) AS title,
        (SELECT COUNT(*) FROM prompts WHERE run_id = r.id) AS prompt_count,
        (SELECT MIN(ts) FROM events WHERE run_id = r.id) AS first_event,
        (SELECT MIN(ts) FROM prompts WHERE run_id = r.id) AS first_prompt,
        (SELECT ts FROM events e WHERE e.run_id = r.id AND ${notReview("e")} ORDER BY ts DESC LIMIT 1) AS last_event,
        (SELECT MAX(ts) FROM prompts WHERE run_id = r.id) AS last_prompt,
        (SELECT payload FROM events WHERE run_id = r.id AND kind = 'session_cost' ORDER BY ts DESC, ord DESC LIMIT 1) AS cost
       FROM runs r WHERE r.id = ? AND r.id NOT IN ${REMOVING}`,
      runId,
    );
    if (!row) return null;
    const total = this.get("SELECT SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(cache_read_tokens) AS cache_read, SUM(cache_write_tokens) AS cache_write FROM usage WHERE run_id = ?", runId)!;
    const cost = row.cost ? (JSON.parse(String(row.cost)) as { costUsd: number; partial: boolean }) : null;
    const started = Number(row.started_at);
    return {
      id: runId,
      adapter: String(row.adapter),
      sessionKey: String(row.session_key),
      title: (row.title as string | null) ?? "(prompt not recorded)",
      startedAt: Math.min(started, Number(row.first_event ?? started), Number(row.first_prompt ?? started)),
      lastAt: Math.max(started, Number(row.last_event ?? 0), Number(row.last_prompt ?? 0)),
      branch: row.branch as string | null,
      agentVersion: row.agent_version as string | null,
      models: this.all("SELECT DISTINCT model FROM usage WHERE run_id = ? AND model IS NOT NULL", runId).map((entry) => String(entry.model)),
      promptCount: Number(row.prompt_count),
      costUsd: cost?.costUsd ?? null,
      costPartial: cost?.partial ?? false,
      shared: this.sharedInfo(runId),
      ...tokens(total),
    };
  }

  runView(runId: string): RunView | null {
    const head = this.runHead(runId);
    return head && { ...head, events: this.runEvents(runId).events };
  }

  runHead(runId: string): RunHead | null {
    const run = this.runSummary(runId);
    if (!run) return null;
    const usage = new Map(
      this.all(
        "SELECT prompt_id, SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(cache_read_tokens) AS cache_read, SUM(cache_write_tokens) AS cache_write FROM usage WHERE run_id = ? GROUP BY prompt_id",
        runId,
      ).map((row) => [row.prompt_id, tokens(row)]),
    );
    const none: Tokens = { input: null, output: null, cacheRead: null, cacheWrite: null };
    const prompts = this.all(
      "SELECT p.*, a.type AS actor_type, a.name AS actor_name, a.model AS actor_model, a.provider AS actor_provider FROM prompts p JOIN actors a ON a.id = p.actor_id WHERE p.run_id = ? ORDER BY p.ts, p.ord",
      runId,
    ).map((row): PromptView => ({
      id: String(row.id),
      parentId: row.parent_id as string | null,
      parentEventId: row.parent_event_id as string | null,
      ts: Number(row.ts),
      title: String(row.title),
      actor: actorOf(row),
      parentKnown: row.parent_event_id === null || row.parent_id !== null,
      ...(usage.get(row.id!) ?? none),
    }));
    const commits = this.all("SELECT sha, prompt_id, method, source FROM commit_links WHERE run_id = ?", runId).map((row) => ({
      sha: String(row.sha),
      promptId: String(row.prompt_id),
      method: row.method as LinkMethod,
      source: row.source as Source,
    }));
    return { run, prompts, commits, reviews: this.reviewsOf(runId, prompts) };
  }

  private reviewsOf(runId: string, prompts: PromptView[]): Record<string, Standing[]> {
    const read = (kinds: string, only: string) => this.all(
      `SELECT e.*, a.type AS actor_type, a.name AS actor_name, a.model AS actor_model, a.provider AS actor_provider FROM events e JOIN actors a ON a.id = e.actor_id
       WHERE e.run_id = ? AND e.kind IN (${kinds}) ${only} ORDER BY e.ts, e.ord`, runId);
    const reviews = read("'approval', 'rejection', 'withdrawal'", "AND json_extract(e.payload, '$.review') IS 1").map(eventOf);
    if (reviews.length === 0) return {};
    const changes = this.all("SELECT prompt_id, MAX(ts) AS ts FROM events WHERE run_id = ? AND kind = 'file_change' GROUP BY prompt_id", runId);
    return standings(prompts, reviews, changes.map((row) => ({ promptId: row.prompt_id as string | null, ts: Number(row.ts) })));
  }

  /** Events in the order they were stored, starting after `after`, so that a page can ask for only what is new. */
  runEvents(runId: string, after = 0, limit = -1): { events: EventView[]; last: number; more: boolean } {
    const sessionKey = this.runInfo(runId)?.sessionKey;
    // Gaps that a later import filled in are no longer gaps.
    const filled = this.intervals().filter((interval) => interval.sessionKey === sessionKey);
    const rows = this.all(
      `SELECT e.*, e.rowid AS position, a.type AS actor_type, a.name AS actor_name, a.model AS actor_model, a.provider AS actor_provider
       FROM events e JOIN actors a ON a.id = e.actor_id WHERE e.run_id = ? AND e.rowid > ? ORDER BY ${limit < 0 ? "e.ts, e.ord" : "e.rowid"} LIMIT ?`,
      runId, after, limit,
    );
    return {
      events: rows.filter((row) => row.kind !== "gap" || !filled.some((interval) => Number(row.ts) <= (interval.to ?? Infinity))).map(eventOf),
      last: rows.reduce((last, row) => Math.max(last, Number(row.position)), after),
      more: rows.length === limit,
    };
  }

  promptText(runId: string, id: string): string | null {
    return (this.get("SELECT text FROM prompts WHERE run_id = ? AND id = ?", runId, id)?.text as string | undefined) ?? null;
  }

  eventPayload(runId: string, id: string): Record<string, unknown> | null {
    const row = this.get("SELECT payload FROM events WHERE run_id = ? AND id = ?", runId, id);
    return row ? (JSON.parse(String(row.payload)) as Record<string, unknown>) : null;
  }

  /** What a review can be about, or null if it is not in this run. */
  reviewTarget(runId: string, id: string): { kind: "prompt" | "file_change" | "commit"; promptId: string | null } | null {
    if (this.get("SELECT 1 FROM prompts WHERE run_id = ? AND id = ?", runId, id)) return { kind: "prompt", promptId: id };
    const row = this.get("SELECT kind, prompt_id FROM events WHERE run_id = ? AND id = ? AND kind IN ('file_change', 'commit')", runId, id);
    return row ? { kind: row.kind as "file_change" | "commit", promptId: row.prompt_id as string | null } : null;
  }

  // --- Sharing ---

  sharedInfo(runId: string): SharedInfo | null {
    const row = this.get("SELECT * FROM shared_runs WHERE run_id = ?", runId);
    return row ? { by: String(row.shared_by), exportedAt: Number(row.exported_at), detail: row.detail as Detail } : null;
  }

  /** Whether a run worked somewhere other than this project folder. */
  isElsewhere(runId: string): boolean {
    return this.isCompared(runId) || this.sharedInfo(runId) !== null;
  }

  /** Everything recorded about a run, as stored. Prepare it before it leaves this computer. */
  exportRun(runId: string): ExportedRun | null {
    const run = this.runInfo(runId);
    if (!run) return null;
    const withActor = "a.type AS actor_type, a.name AS actor_name, a.model AS actor_model, a.provider AS actor_provider";
    const number = (value: SQLInputValue | undefined) => (value === null || value === undefined ? null : Number(value));
    // A gap that was filled in later is no longer one.
    const visible = new Set(this.runView(runId)!.events.map((event) => event.id));
    return {
      run: { id: runId, adapter: run.adapter, sessionKey: run.sessionKey, branch: run.branch, agentVersion: run.agentVersion, folder: run.cwd },
      prompts: this.all(`SELECT p.*, ${withActor} FROM prompts p JOIN actors a ON a.id = p.actor_id WHERE p.run_id = ? ORDER BY p.ts, p.ord`, runId).map((row) => ({
        id: String(row.id), parentId: row.parent_id as string | null, parentEventId: row.parent_event_id as string | null, ts: Number(row.ts), ord: Number(row.ord),
        actor: actorOf(row), title: String(row.title), text: String(row.text),
      })),
      events: this.all(`SELECT e.*, ${withActor} FROM events e JOIN actors a ON a.id = e.actor_id WHERE e.run_id = ? ORDER BY e.ts, e.ord`, runId).filter((row) => visible.has(String(row.id))).map((row) => ({
        id: String(row.id), promptId: row.prompt_id as string | null, parentId: row.parent_id as string | null, ts: Number(row.ts), ord: Number(row.ord), kind: row.kind as EventKind,
        source: row.source as Source, actor: actorOf(row), summary: String(row.summary), payload: JSON.parse(String(row.payload)) as Record<string, unknown>,
      })),
      usage: this.all("SELECT * FROM usage WHERE run_id = ? ORDER BY ts, id", runId).map((row) => ({
        id: String(row.id), promptId: row.prompt_id as string | null, ts: Number(row.ts), model: row.model as string | null, inputTokens: number(row.input_tokens), outputTokens: number(row.output_tokens),
        cacheReadTokens: number(row.cache_read_tokens), cacheWriteTokens: number(row.cache_write_tokens), costUsd: number(row.cost_usd), source: row.source as Source,
      })),
      commits: this.all("SELECT * FROM commit_links WHERE run_id = ? ORDER BY sha, prompt_id", runId).map((row) => ({
        sha: String(row.sha), promptId: String(row.prompt_id), eventId: String(row.event_id), method: row.method as LinkMethod, source: row.source as Source,
      })),
    };
  }

  /** Adds a run from someone's file, or what is new in it. Also undoes an earlier deletion, because the user asked for it. Returns how many entries were new. */
  addShared(shared: ExportedRun, from: { sharedBy: string; exportedAt: number; detail: Detail }, now: number): number {
    const { run } = shared;
    this.sql("DELETE FROM deleted_runs WHERE run_id = ?").run(run.id);
    const info: RunInfo = { id: run.id, adapter: run.adapter, sessionKey: run.sessionKey, cwd: run.folder, branch: run.branch, agentVersion: run.agentVersion };
    // Only entries of this same run may be pointed at. The rest of the database is none of the file's business.
    const own = new Set(this.all("SELECT id FROM prompts WHERE run_id = ?", run.id).map((row) => String(row.id)));
    const ownEvents = new Set(shared.events.map((event) => event.id));
    let added = 0;
    for (const prompt of [...shared.prompts].sort((a, b) => a.ts - b.ts || a.ord - b.ord)) {
      const parentId = prompt.parentId && own.has(prompt.parentId) ? prompt.parentId : null;
      added += this.append(info, [{ type: "prompt", ...prompt, text: prompt.text ?? "", parentPromptId: parentId, parentEventId: prompt.parentEventId && ownEvents.has(prompt.parentEventId) ? prompt.parentEventId : null }]);
      if (this.promptRun(prompt.id) === run.id) own.add(prompt.id);
    }
    const within = (promptId: string | null) => (promptId && own.has(promptId) ? promptId : null);
    added += this.append(info, [
      ...shared.events.map((event) => ({ type: "event" as const, ...event, promptId: within(event.promptId), parentEventId: event.parentId })),
      ...shared.usage.map((usage) => ({ type: "usage" as const, ...usage, ord: 0, promptId: within(usage.promptId) })),
    ]);
    if (!this.runInfo(run.id)) return 0;
    for (const link of shared.commits) if (within(link.promptId)) this.linkCommit({ ...link, runId: run.id });
    this.sql("INSERT INTO shared_runs (run_id, shared_by, exported_at, added_at, detail) VALUES (?, ?, ?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET shared_by = excluded.shared_by, exported_at = excluded.exported_at, added_at = excluded.added_at WHERE excluded.exported_at > exported_at").run(
      run.id, cleanText(from.sharedBy, 200), from.exportedAt, now, from.detail,
    );
    return added;
  }

  /** Makes room for a fuller copy of a shared run. */
  dropShared(runId: string): void {
    this.sql("DELETE FROM runs WHERE id = ? AND id IN (SELECT run_id FROM shared_runs)").run(runId);
  }

  /** Adds reviews of things that are in the run, and ignores the rest. */
  appendReviews(runId: string, reviews: ExportedRun["events"]): number {
    const run = this.runInfo(runId);
    if (!run) return 0;
    let added = 0;
    for (const review of reviews) {
      const target = typeof review.payload.target === "string" ? this.reviewTarget(runId, review.payload.target) : null;
      if (!target) continue;
      added += this.append(run, [{ type: "event", ...review, promptId: target.promptId, parentEventId: target.kind === "prompt" ? null : String(review.payload.target) }]);
    }
    return added;
  }

  // --- Comparisons ---

  createComparison(comparison: { id: string; root: string; base: string; task: string; entries: Array<{ adapter: string; name: string; model: string | null }> }): string[] {
    return this.transaction(() => {
      this.sql("INSERT INTO comparisons (id, root, base_sha, task, created_at) VALUES (?, ?, ?, ?, ?)").run(comparison.id, comparison.root, comparison.base, cleanText(comparison.task, PROMPT_LIMIT), Date.now());
      return comparison.entries.map((entry, position) => {
        const id = `${comparison.id}_${position + 1}`;
        this.sql("INSERT INTO comparison_entries (id, comparison_id, position, adapter, name, model) VALUES (?, ?, ?, ?, ?, ?)").run(id, comparison.id, position, entry.adapter, entry.name, entry.model);
        return id;
      });
    });
  }

  noteComparison(entryId: string, event: { kind: string; source: Source; payload: Record<string, unknown>; runId?: string | null }): void {
    this.sql("INSERT INTO comparison_events (entry_id, ts, kind, source, run_id, payload) VALUES (?, ?, ?, ?, ?, ?)").run(
      entryId, Date.now(), event.kind, event.source, event.runId ?? null, JSON.stringify(cleanValue(event.payload, TEXT_LIMIT)),
    );
  }

  /** Whether a run was one side of a comparison, and so worked in a separate worktree. */
  isCompared(runId: string): boolean {
    return this.get("SELECT 1 FROM comparison_events WHERE run_id = ?", runId) !== undefined;
  }

  comparisonOfRun(runId: string): string | null {
    return (this.get("SELECT n.comparison_id FROM comparison_entries n JOIN comparison_events e ON e.entry_id = n.id WHERE e.run_id = ? LIMIT 1", runId)?.comparison_id as string | undefined) ?? null;
  }

  comparisons(isRunning: (id: string) => boolean): ComparisonView[] {
    return this.all("SELECT id FROM comparisons ORDER BY created_at DESC, id").map((row) => this.comparison(String(row.id), isRunning(String(row.id)))!);
  }

  comparison(id: string, running: boolean): ComparisonView | null {
    const row = this.get("SELECT * FROM comparisons WHERE id = ?", id);
    if (!row) return null;
    return {
      id, root: String(row.root), base: String(row.base_sha), task: String(row.task), createdAt: Number(row.created_at), running,
      entries: this.all("SELECT * FROM comparison_entries WHERE comparison_id = ? ORDER BY position", id).map((entry) => this.comparisonEntry(entry, running)),
    };
  }

  private comparisonEntry(row: Row, running: boolean): EntryView {
    const states: Record<string, EntryState> = { setup: "setup", started: "working", finished: "working", checking: "checking", done: "done", failed: "failed", cancelled: "cancelled" };
    const view: EntryView = {
      id: String(row.id), position: Number(row.position), adapter: String(row.adapter), name: String(row.name), requestedModel: row.model as string | null, models: [],
      state: "waiting", runId: null, startedAt: null, durationMs: null, costUsd: null, denied: null, message: null, error: null, ref: null, files: null, checks: [], rating: null,
      input: null, output: null, cacheRead: null, cacheWrite: null,
    };
    for (const event of this.all("SELECT ts, kind, run_id, payload FROM comparison_events WHERE entry_id = ? ORDER BY seq", row.id!)) {
      const kind = String(event.kind);
      const payload = JSON.parse(String(event.payload)) as Record<string, unknown>;
      // Cancelling applies to every entry, but does not undo one that had already ended.
      if (kind !== "cancelled" || (view.state !== "done" && view.state !== "failed")) view.state = states[kind] ?? view.state;
      if (kind === "started") view.startedAt = Number(event.ts);
      else if (kind === "session") view.runId = String(event.run_id);
      else if (kind === "check") view.checks.push(payload as unknown as CheckResult);
      else if (kind === "rating") view.rating = payload as unknown as Rating;
      else if (kind === "finished" || kind === "result" || kind === "failed") {
        for (const key of ["durationMs", "costUsd", "denied", "message", "error", "ref", "files"] as const) if (key in payload) Object.assign(view, { [key]: payload[key] });
      }
    }
    if (!running && !["done", "failed", "cancelled"].includes(view.state)) view.state = "interrupted";
    const run = view.runId ? this.runSummary(view.runId) : null;
    if (!run) return { ...view, runId: null };
    return { ...view, models: run.models, input: run.input, output: run.output, cacheRead: run.cacheRead, cacheWrite: run.cacheWrite };
  }

  deleteComparison(id: string): void {
    this.sql("DELETE FROM comparisons WHERE id = ?").run(id);
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  // --- Search, file history and commit lookup ---

  /**
   * Newest matches first. Words are looked for in every entry; a file or commit then narrows that to the prompts
   * behind it. Without words, a file or commit lists the changes themselves, and other filters list prompts.
   */
  search(query: SearchQuery, limit = 200): SearchResults {
    const text = query.text?.trim() ?? "";
    const terms = searchTerms(text);
    if (text && terms.length === 0) return { hits: [], more: false };
    const match = matchExpression(terms);
    const file = query.file?.trim() ? `%${likeText(query.file.trim())}%` : null;
    const commit = query.commit?.trim() ? `${likeText(query.commit.trim())}%` : null;
    const searching = terms.length > 0;

    const touches = (event: string) => `(
      (${event}.kind IN ('file_change', 'human_edit') AND replace(${event}.path, COALESCE(r.cwd, '') || '/', '') LIKE ? ESCAPE '\\')
      OR (${event}.kind = 'commit' AND EXISTS (SELECT 1 FROM json_each(${event}.payload, '$.files') f WHERE json_extract(f.value, '$.path') LIKE ? ESCAPE '\\')))`;
    const usedModel = (prompt: string) => `EXISTS (SELECT 1 FROM usage u WHERE u.prompt_id = ${prompt} AND u.model = ?)`;
    const linked = (prompt: string) => `${prompt} IN (SELECT prompt_id FROM commit_links WHERE sha LIKE ? ESCAPE '\\')`;
    const dates = (entry: string): Condition[] => [
      ...(query.from !== undefined ? [[`${entry}.ts >= ?`, query.from] as Condition] : []),
      ...(query.to !== undefined ? [[`${entry}.ts < ?`, query.to] as Condition] : []),
    ];

    const rows: Row[] = [];
    if (searching || (!file && !commit)) {
      const where: Condition[] = [[`p.run_id NOT IN ${REMOVING}`], ...dates("p")];
      if (searching) where.push(["p.rowid IN (SELECT rowid FROM prompts_search WHERE prompts_search MATCH ?)", match]);
      if (file) where.push([`EXISTS (SELECT 1 FROM events x WHERE x.prompt_id = p.id AND ${touches("x")})`, file, file]);
      if (commit) where.push([linked("p.id"), commit]);
      if (query.model) where.push([usedModel("p.id"), query.model]);
      if (query.actor && searching) where.push(["a.name = ?", query.actor]);
      else if (query.actor) where.push(["(a.name = ? OR EXISTS (SELECT 1 FROM events x JOIN actors y ON y.id = x.actor_id WHERE x.prompt_id = p.id AND y.name = ?))", query.actor, query.actor]);
      rows.push(...this.select(
        `SELECT p.id, 'prompt' AS kind, p.run_id, ${RUN_TITLE} AS run_title, p.title AS prompt_title, p.ts, p.ord, NULL AS source, a.name AS actor, a.model, p.title AS summary, ${searching ? "p.text" : "NULL"} AS body, NULL AS path, r.cwd
         FROM prompts p JOIN runs r ON r.id = p.run_id JOIN actors a ON a.id = p.actor_id`, where, "p", limit + 1));
    }
    if (searching || file || commit) {
      const where: Condition[] = [
        [`e.kind NOT IN ${UNINDEXED}`],
        [`e.run_id NOT IN ${REMOVING}`],
        // A finished shell command repeats the call that ran it.
        ["NOT (e.kind = 'tool_call' AND EXISTS (SELECT 1 FROM events c WHERE c.parent_id = e.id AND c.kind = 'command'))"],
        ...dates("e"),
      ];
      if (searching) where.push(["e.rowid IN (SELECT rowid FROM events_search WHERE events_search MATCH ?)", match]);
      if (file && searching) where.push([`EXISTS (SELECT 1 FROM events x WHERE x.prompt_id = e.prompt_id AND ${touches("x")})`, file, file]);
      else if (file) where.push([touches("e"), file, file]);
      if (commit && searching) where.push([linked("e.prompt_id"), commit]);
      else if (commit) where.push(["e.id IN (SELECT event_id FROM commit_links WHERE sha LIKE ? ESCAPE '\\')", commit]);
      if (query.actor) where.push(["a.name = ?", query.actor]);
      if (query.model) where.push([`(a.model = ? OR (e.kind = 'commit' AND ${usedModel("e.prompt_id")}))`, query.model, query.model]);
      rows.push(...this.select(
        `SELECT e.id, e.kind, e.run_id, ${RUN_TITLE} AS run_title, p.title AS prompt_title, e.ts, e.ord, e.source, a.name AS actor, a.model, e.summary, ${searching ? "e.payload" : "NULL"} AS body, e.path, r.cwd
         FROM events e JOIN runs r ON r.id = e.run_id JOIN actors a ON a.id = e.actor_id LEFT JOIN prompts p ON p.id = e.prompt_id`, where, "e", limit + 1));
    }
    rows.sort((a, b) => Number(b.ts) - Number(a.ts) || Number(b.ord) - Number(a.ord));
    return {
      more: rows.length > limit,
      hits: rows.slice(0, limit).map((row): SearchHit => ({
        id: String(row.id),
        kind: row.kind as SearchHit["kind"],
        runId: String(row.run_id),
        runTitle: String(row.run_title),
        promptTitle: row.prompt_title as string | null,
        ts: Number(row.ts),
        source: row.source as Source | null,
        actor: String(row.actor),
        model: row.model as string | null,
        excerpt: excerpt(searchable(row), terms),
      })),
    };
  }

  private select(from: string, where: Condition[], entry: string, limit: number): Row[] {
    const conditions = where.length > 0 ? `WHERE ${where.map(([condition]) => condition).join(" AND ")}` : "";
    return this.all(`${from} ${conditions} ORDER BY ${entry}.ts DESC, ${entry}.ord DESC LIMIT ?`, ...where.flatMap(([, ...values]) => values), limit);
  }

  /** Names to offer as search filters. */
  searchChoices(): { actors: string[]; models: string[] } {
    return {
      actors: this.all("SELECT DISTINCT a.name FROM actors a WHERE EXISTS (SELECT 1 FROM events WHERE actor_id = a.id) OR EXISTS (SELECT 1 FROM prompts WHERE actor_id = a.id) ORDER BY a.type DESC, a.name").map((row) => String(row.name)),
      models: this.all("SELECT DISTINCT model FROM usage WHERE model IS NOT NULL ORDER BY model").map((row) => String(row.model)),
    };
  }

  /** Every recorded change to a file, newest first, with the commit each one went into when that is known. */
  fileHistory(paths: string[], repository: { root: string; path: string } | null): FileHistoryEntry[] {
    const columns = `SELECT e.id, e.kind, e.run_id, e.prompt_id, ${RUN_TITLE} AS run_title, p.title AS prompt_title, e.ts, e.source, e.summary, e.payload, a.name AS actor, a.type AS actor_type, a.model
      FROM events e JOIN runs r ON r.id = e.run_id JOIN actors a ON a.id = e.actor_id LEFT JOIN prompts p ON p.id = e.prompt_id`;
    const changes = this.all(`${columns} WHERE e.run_id NOT IN ${REMOVING} AND e.kind IN ('file_change', 'human_edit') AND e.path IN (${paths.map(() => "?").join(", ")})`, ...paths);
    const commits = !repository ? [] : this.all(
      `${columns} WHERE e.run_id NOT IN ${REMOVING} AND e.kind = 'commit' AND COALESCE(json_extract(e.payload, '$.root'), ?1) = ?1
         AND EXISTS (SELECT 1 FROM json_each(e.payload, '$.files') f WHERE json_extract(f.value, '$.path') = ?2) ORDER BY e.ts`, repository.root, repository.path);
    const used = new Set<Row>();
    const entries = changes.map((row) => {
      const prompts = this.promptAndParents(row.prompt_id as string | null);
      // Commit times are whole seconds.
      const commit = commits.find((candidate) => prompts.has(String(candidate.prompt_id)) && Number(candidate.ts) + 999 >= Number(row.ts));
      if (commit) used.add(commit);
      return fileEntry(row, commit ?? null, null);
    });
    // Commits whose change to this file nobody reported.
    for (const commit of commits) if (!used.has(commit)) entries.push(fileEntry(commit, commit, repository!.path));
    return entries.sort((a, b) => b.ts - a.ts);
  }

  private promptAndParents(promptId: string | null): Set<string> {
    const rows = this.all("WITH RECURSIVE up(id) AS (SELECT ? UNION SELECT p.parent_id FROM prompts p JOIN up ON p.id = up.id WHERE p.parent_id IS NOT NULL) SELECT id FROM up WHERE id IS NOT NULL", promptId);
    return new Set(rows.map((row) => String(row.id)));
  }

  commitPrompts(sha: string): CommitPrompt[] {
    return this.all(`SELECT l.run_id, l.prompt_id, l.event_id, l.source, p.title FROM commit_links l JOIN prompts p ON p.id = l.prompt_id WHERE l.sha = ? AND l.run_id NOT IN ${REMOVING} ORDER BY p.ts, p.ord`, sha).map((row) => ({
      runId: String(row.run_id),
      promptId: String(row.prompt_id),
      eventId: String(row.event_id),
      title: String(row.title),
      source: row.source as Source,
    }));
  }

  linkedCommits(): Set<string> {
    return new Set(this.all("SELECT DISTINCT sha FROM commit_links").map((row) => String(row.sha)));
  }

  // --- Lookups for linking commits and attributing file changes ---

  runInfo(runId: string): RunInfo | null {
    const row = this.get(`SELECT * FROM runs WHERE id = ? AND id NOT IN ${REMOVING}`, runId);
    if (!row) return null;
    return {
      id: runId,
      adapter: String(row.adapter),
      sessionKey: String(row.session_key),
      cwd: row.cwd as string | null,
      branch: row.branch as string | null,
      agentVersion: row.agent_version as string | null,
    };
  }

  isLinked(sha: string): boolean {
    return this.get("SELECT 1 FROM commit_links WHERE sha = ?", sha) !== undefined;
  }

  promptRun(promptId: string): string | null {
    return (this.get("SELECT run_id FROM prompts WHERE id = ?", promptId)?.run_id as string | undefined) ?? null;
  }

  latestPrompt(runId: string): string | null {
    return (this.get("SELECT id FROM prompts WHERE run_id = ? AND parent_event_id IS NULL ORDER BY ts DESC, ord DESC LIMIT 1", runId)?.id as string | undefined) ?? null;
  }

  commandsBetween(from: number, to: number): Array<{ runId: string; promptId: string; command: string; output: string }> {
    return this.all("SELECT run_id, prompt_id, payload FROM events WHERE kind = 'command' AND prompt_id IS NOT NULL AND ts BETWEEN ? AND ? AND run_id NOT IN (SELECT run_id FROM shared_runs UNION SELECT run_id FROM removing)", from, to).map((row) => {
      const payload = JSON.parse(String(row.payload)) as { command?: string; output?: string };
      return { runId: String(row.run_id), promptId: String(row.prompt_id), command: payload.command ?? "", output: payload.output ?? "" };
    });
  }

  fileChangesBetween(from: number, to: number): Array<{ runId: string; promptId: string; path: string }> {
    return this.all(
      `SELECT DISTINCT run_id, prompt_id, path FROM events WHERE kind = 'file_change' AND prompt_id IS NOT NULL AND path IS NOT NULL AND ts > ? AND ts <= ? AND run_id NOT IN ${ELSEWHERE}`, from, to,
    ).map((row) => ({ runId: String(row.run_id), promptId: String(row.prompt_id), path: String(row.path) }));
  }

  /** Prompts sent by a person that were being worked on at this moment, in the project folder itself. */
  promptsActiveAt(ts: number, slackMs: number): Array<{ runId: string; promptId: string }> {
    return this.all(
      `SELECT p.run_id, p.id, (SELECT MAX(e.ts) FROM events e WHERE e.prompt_id = p.id AND ${notReview("e")}) AS last
       FROM prompts p WHERE p.parent_event_id IS NULL AND p.ts <= ?1
         AND p.run_id NOT IN ${ELSEWHERE}
         AND NOT EXISTS (SELECT 1 FROM prompts n WHERE n.run_id = p.run_id AND n.parent_event_id IS NULL AND n.ts > p.ts AND n.ts <= ?1)`,
      ts,
    ).filter((row) => row.last !== null && Number(row.last) + slackMs >= ts).map((row) => ({ runId: String(row.run_id), promptId: String(row.id) }));
  }

  hasRecentChange(runId: string, path: string, since: number): boolean {
    return this.get("SELECT 1 FROM events WHERE run_id = ? AND path = ? AND ts >= ? AND kind IN ('file_change', 'human_edit')", runId, path, since) !== undefined;
  }
}

function tokens(row: Row): Tokens {
  const value = (key: string) => (row[key] === null || row[key] === undefined ? null : Number(row[key]));
  return { input: value("input"), output: value("output"), cacheRead: value("cache_read"), cacheWrite: value("cache_write") };
}

/** Texts to take an excerpt from, best first. */
function searchable(row: Row): string[] {
  const summary = String(row.path ?? row.summary).replaceAll(`${String(row.cwd ?? "")}/`, "");
  if (typeof row.body !== "string") return [summary];
  if (row.kind === "prompt") return [summary, row.body];
  const payload = JSON.parse(row.body) as Record<string, unknown>;
  const texts = ["text", "message", "command", "output", "diff", "body", "sha"].map((field) => payload[field]).filter((value) => typeof value === "string");
  return [summary, ...texts, ...[payload.input, payload.files].flatMap(textValues)];
}

function textValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(textValues) : [];
}

function fileEntry(row: Row, commit: Row | null, committedPath: string | null): FileHistoryEntry {
  type Payload = { path?: string; sha?: string; linkSource?: Source; operation?: string; additions?: number | null; deletions?: number | null; files?: Payload[] };
  const payload = JSON.parse(String(row.payload)) as Payload;
  const size = committedPath === null ? payload : payload.files?.find((file) => file.path === committedPath);
  const link = commit ? (JSON.parse(String(commit.payload)) as Payload) : null;
  return {
    id: String(row.id),
    kind: row.kind as FileHistoryEntry["kind"],
    runId: String(row.run_id),
    runTitle: String(row.run_title),
    promptTitle: row.prompt_title as string | null,
    ts: Number(row.ts),
    source: row.source as Source,
    actor: String(row.actor),
    actorType: row.actor_type as FileHistoryEntry["actorType"],
    model: row.model as string | null,
    operation: payload.operation ?? null,
    additions: size?.additions ?? null,
    deletions: size?.deletions ?? null,
    commit: commit && link ? { sha: link.sha!, subject: String(commit.summary), source: link.linkSource!, eventId: String(commit.id) } : null,
  };
}

function actorOf(row: Row): Actor {
  return {
    type: row.actor_type as Actor["type"],
    name: String(row.actor_name),
    model: row.actor_model as string | null,
    provider: row.actor_provider as string | null,
  };
}

function eventOf(row: Row): EventView {
  const facts = JSON.parse(String(row.payload)) as Record<string, unknown>;
  for (const key of ["text", "output", "diff", "input", "command", "message", "body"]) delete facts[key];
  return {
    id: String(row.id),
    promptId: row.prompt_id as string | null,
    parentId: row.parent_id as string | null,
    ts: Number(row.ts),
    kind: row.kind as EventKind,
    source: row.source as Source,
    summary: String(row.summary),
    actor: actorOf(row),
    facts,
    ord: Number(row.ord),
  };
}
