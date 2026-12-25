import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

import { stableId } from "./ids.ts";
import { cleanText, cleanValue } from "./redact.ts";
import type { Actor, EventItem, EventKind, LinkMethod, PromptItem, RecordItem, RunInfo, Source, UsageItem } from "./types.ts";

const TEXT_LIMIT = 20_000;
const DIFF_LIMIT = 200_000;
const PROMPT_LIMIT = 200_000;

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
];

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
}

export interface RunView {
  run: RunSummary;
  prompts: PromptView[];
  events: EventView[];
  commits: Array<{ sha: string; promptId: string; method: LinkMethod; source: Source }>;
}

export interface Interval {
  sessionKey: string | null;
  from: number;
  to: number | null;
}

type Row = Record<string, SQLInputValue>;

export class Store {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private readonly actors = new Set<string>();

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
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

  intervals(): Interval[] {
    return this.all("SELECT session_key, from_ts, to_ts FROM recording").map((row) => ({
      sessionKey: row.session_key as string | null,
      from: Number(row.from_ts),
      to: row.to_ts === null ? null : Number(row.to_ts),
    }));
  }

  isDeleted(runId: string): boolean {
    return this.get("SELECT 1 FROM deleted_runs WHERE run_id = ?", runId) !== undefined;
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
  append(run: RunInfo, items: RecordItem[]): number {
    const first = items[0];
    if (!first || this.isDeleted(run.id)) return 0;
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
    const parent = item.parentEventId ? this.get("SELECT prompt_id FROM events WHERE id = ?", item.parentEventId) : undefined;
    return Number(
      this.sql("INSERT OR IGNORE INTO prompts (id, run_id, parent_id, parent_event_id, actor_id, ts, ord, title, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        item.id, runId, (parent?.prompt_id as string | null | undefined) ?? null, item.parentEventId, this.actor(item.actor), item.ts, item.ord,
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

  /** Removes a run and everything attached to it, and remembers not to record that session again. */
  deleteRun(runId: string): void {
    this.transaction(() => {
      this.sql("DELETE FROM runs WHERE id = ?").run(runId);
      this.sql("INSERT OR IGNORE INTO deleted_runs (run_id) VALUES (?)").run(runId);
    });
    // Without this the deleted text would stay in the write-ahead log for a while.
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  // --- Reading history ---

  runs(): RunSummary[] {
    return this.all("SELECT id FROM runs").map((row) => this.runSummary(String(row.id))!).sort((a, b) => b.lastAt - a.lastAt);
  }

  runSummary(runId: string): RunSummary | null {
    const row = this.get(
      `SELECT r.*,
        (SELECT title FROM prompts WHERE run_id = r.id AND parent_event_id IS NULL ORDER BY ts, ord LIMIT 1) AS title,
        (SELECT COUNT(*) FROM prompts WHERE run_id = r.id) AS prompt_count,
        (SELECT MIN(ts) FROM events WHERE run_id = r.id) AS first_event,
        (SELECT MIN(ts) FROM prompts WHERE run_id = r.id) AS first_prompt,
        (SELECT MAX(ts) FROM events WHERE run_id = r.id) AS last_event,
        (SELECT MAX(ts) FROM prompts WHERE run_id = r.id) AS last_prompt,
        (SELECT payload FROM events WHERE run_id = r.id AND kind = 'session_cost' ORDER BY ts DESC, ord DESC LIMIT 1) AS cost
       FROM runs r WHERE r.id = ?`,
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
      ...tokens(total),
    };
  }

  runView(runId: string): RunView | null {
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
    // Gaps that a later import filled in are no longer gaps.
    const filled = this.intervals().filter((interval) => interval.sessionKey === run.sessionKey);
    const events = this.all(
      "SELECT e.*, a.type AS actor_type, a.name AS actor_name, a.model AS actor_model, a.provider AS actor_provider FROM events e JOIN actors a ON a.id = e.actor_id WHERE e.run_id = ? ORDER BY e.ts, e.ord",
      runId,
    )
      .filter((row) => row.kind !== "gap" || !filled.some((interval) => Number(row.ts) <= (interval.to ?? Infinity)))
      .map((row): EventView => {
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
        };
      });
    const commits = this.all("SELECT sha, prompt_id, method, source FROM commit_links WHERE run_id = ?", runId).map((row) => ({
      sha: String(row.sha),
      promptId: String(row.prompt_id),
      method: row.method as LinkMethod,
      source: row.source as Source,
    }));
    return { run, prompts, events, commits };
  }

  promptText(runId: string, id: string): string | null {
    return (this.get("SELECT text FROM prompts WHERE run_id = ? AND id = ?", runId, id)?.text as string | undefined) ?? null;
  }

  eventPayload(runId: string, id: string): Record<string, unknown> | null {
    const row = this.get("SELECT payload FROM events WHERE run_id = ? AND id = ?", runId, id);
    return row ? (JSON.parse(String(row.payload)) as Record<string, unknown>) : null;
  }

  // --- Lookups for linking commits and attributing file changes ---

  runInfo(runId: string): RunInfo | null {
    const row = this.get("SELECT * FROM runs WHERE id = ?", runId);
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
    return this.all("SELECT run_id, prompt_id, payload FROM events WHERE kind = 'command' AND prompt_id IS NOT NULL AND ts BETWEEN ? AND ?", from, to).map((row) => {
      const payload = JSON.parse(String(row.payload)) as { command?: string; output?: string };
      return { runId: String(row.run_id), promptId: String(row.prompt_id), command: payload.command ?? "", output: payload.output ?? "" };
    });
  }

  fileChangesBetween(from: number, to: number): Array<{ runId: string; promptId: string; path: string }> {
    return this.all(
      "SELECT DISTINCT run_id, prompt_id, path FROM events WHERE kind = 'file_change' AND prompt_id IS NOT NULL AND path IS NOT NULL AND ts > ? AND ts <= ?", from, to,
    ).map((row) => ({ runId: String(row.run_id), promptId: String(row.prompt_id), path: String(row.path) }));
  }

  /** Prompts sent by a person that were being worked on at this moment. */
  promptsActiveAt(ts: number, slackMs: number): Array<{ runId: string; promptId: string }> {
    return this.all(
      `SELECT p.run_id, p.id, (SELECT MAX(e.ts) FROM events e WHERE e.prompt_id = p.id) AS last
       FROM prompts p WHERE p.parent_event_id IS NULL AND p.ts <= ?1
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

function actorOf(row: Row): Actor {
  return {
    type: row.actor_type as Actor["type"],
    name: String(row.actor_name),
    model: row.actor_model as string | null,
    provider: row.actor_provider as string | null,
  };
}
