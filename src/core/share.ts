import { isAbsolute, join, relative, sep } from "node:path";

import { redactText } from "./redact.ts";
import { DECISIONS } from "./reviews.ts";
import type { Store } from "./store.ts";
import type { Actor, EventKind, LinkMethod, Source } from "./types.ts";

const FORMAT = "chikaima-runs";
const VERSION = 1;

/** "activity" leaves out what was said and written: prompts, replies, code, commands, output and comments. */
export type Detail = "full" | "activity";

export interface ExportedRun {
  run: {
    id: string;
    adapter: string;
    sessionKey: string;
    branch: string | null;
    agentVersion: string | null;
    /** In the database an absolute path; in a file, relative to the project. */
    folder: string | null;
  };
  prompts: Array<{ id: string; parentId: string | null; parentEventId: string | null; ts: number; ord: number; actor: Actor; title: string; text: string | null }>;
  events: Array<{
    id: string; promptId: string | null; parentId: string | null; ts: number; ord: number; kind: EventKind; source: Source; actor: Actor;
    summary: string; payload: Record<string, unknown>;
  }>;
  usage: Array<{
    id: string; promptId: string | null; ts: number; model: string | null; inputTokens: number | null; outputTokens: number | null;
    cacheReadTokens: number | null; cacheWriteTokens: number | null; costUsd: number | null; source: Source;
  }>;
  commits: Array<{ sha: string; promptId: string; eventId: string; method: LinkMethod; source: Source }>;
}

export interface SharedFile {
  format: typeof FORMAT;
  version: number;
  detail: Detail;
  sharedBy: string;
  exportedAt: number;
  project: string | null;
  runs: ExportedRun[];
}

// --- Preparing runs to leave this computer ---

/** The payload fields that say what happened without quoting anyone. */
export const FACTS = [
  "path", "operation", "additions", "deletions", "ok", "exitCode", "background", "category", "tool", "sha", "files", "author", "method", "linkSource", "durationMs", "costUsd",
  "partial", "from", "to", "count", "candidates", "configured", "userModified", "review", "target", "via",
];

/**
 * Makes paths relative to the project, hides the home folder, and removes secrets again in case the patterns have
 * improved since the run was recorded. For "activity" it also drops everything that quotes a prompt, reply or file.
 */
export function prepare(exported: ExportedRun, options: { detail: Detail; root: string | null; home: string }): ExportedRun {
  const root = options.root ?? exported.run.folder;
  const windows = root?.includes("\\") ?? false;
  const text = (value: string) => {
    let out = redactText(value);
    if (root) out = replaceFolder(replaceFolder(out, `${root}${windows ? "\\" : "/"}`, "", false), root, ".");
    return replaceFolder(out, options.home, "~");
  };
  const path = (value: string) => (windows ? text(value).replaceAll("\\", "/") : text(value));
  const deep = (value: unknown): unknown => {
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) return value.map(deep);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [text(key), deep(entry)]));
    return value;
  };

  const activity = options.detail === "activity";
  let asked = 0;
  return {
    run: { ...exported.run, folder: exported.run.folder === null || !root ? null : relative(root, exported.run.folder).split(sep).join("/") },
    prompts: exported.prompts.map((prompt) => ({
      ...prompt,
      title: !activity ? text(prompt.title) : prompt.actor.type === "human" ? `Prompt ${++asked}` : "Subagent prompt",
      text: activity || prompt.text === null ? null : text(prompt.text),
    })),
    events: exported.events.filter((event) => !activity || event.kind !== "comment").map((event) => {
      const payload = deep(activity ? Object.fromEntries(Object.entries(event.payload).filter(([key]) => FACTS.includes(key))) : event.payload) as Record<string, unknown>;
      delete payload.root;
      if (typeof event.payload.path === "string") payload.path = path(event.payload.path);
      const filed = event.kind === "file_change" || event.kind === "human_edit";
      return { ...event, payload, summary: filed ? String(payload.path) : activity ? plainSummary(event) : text(event.summary) };
    }),
    usage: exported.usage,
    commits: exported.commits,
  };
}

/** Replaces a folder's path, but not that of a neighbour whose name merely starts the same. */
function replaceFolder(text: string, folder: string, replacement: string, whole = true): string {
  if (folder.length < 2 || !text.includes(folder)) return text;
  return text.split(folder).reduce((out, rest) => out + (whole && /^[\w-]/.test(rest) ? folder : replacement) + rest);
}

function plainSummary({ kind, payload }: ExportedRun["events"][number]): string {
  switch (kind) {
    case "tool_call":
      return String(payload.tool ?? "Tool");
    case "test_result":
      return `${payload.category === "build" ? "Build" : "Tests"} ${payload.ok === true ? "passed" : payload.ok === false ? "failed" : "outcome unknown"}`;
    case "commit":
      return `Commit ${String(payload.sha).slice(0, 8)}`;
    case "approval":
      return "Approved";
    case "rejection":
      return "Rejected";
    case "gap":
      return "Earlier activity was not recorded, because recording was off";
    default:
      return `(${kind.replaceAll("_", " ")} not shared)`;
  }
}

export function toFile(runs: ExportedRun[], about: { detail: Detail; sharedBy: string; project: string | null; now: number }): string {
  const file: SharedFile = { format: FORMAT, version: VERSION, detail: about.detail, sharedBy: about.sharedBy, exportedAt: about.now, project: about.project, runs };
  return `${JSON.stringify(file)}\n`;
}

// --- Reading a file from someone else. Nothing in it is trusted. ---

export class ShareError extends Error {}

type Json = Record<string, unknown>;

const KINDS: EventKind[] = [
  "response", "tool_call", "tool_result", "file_change", "command", "test_result", "commit", "human_edit", "approval", "rejection", "comment", "withdrawal", "interrupted", "notice", "error", "gap", "session_cost",
];
const SOURCES: Source[] = ["reported", "estimated", "inferred", "human-entered"];
const METHODS: LinkMethod[] = ["trailer", "command-output", "files", "time"];
const ACTORS: Actor["type"][] = ["agent", "human", "system"];

function fail(where: string): never {
  throw new ShareError(`This file is damaged or was not made by Chikaima (${where}).`);
}
const object = (value: unknown, where: string): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : fail(where));
const list = (value: unknown, where: string): unknown[] => (Array.isArray(value) ? value : fail(where));
const string = (value: unknown, where: string): string => (typeof value === "string" ? value : fail(where));
const maybeString = (value: unknown, where: string) => (value === null || value === undefined ? null : string(value, where));
const id = (value: unknown, where: string): string => (typeof value === "string" && /^[\w-]{1,100}$/.test(value) ? value : fail(where));
const maybeId = (value: unknown, where: string) => (value === null || value === undefined ? null : id(value, where));
const whole = (value: unknown, where: string): number => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : fail(where));
const time = (value: unknown, where: string): number => (whole(value, where) <= 8.64e15 ? (value as number) : fail(where));
const maybeWhole = (value: unknown, where: string) => (value === null || value === undefined ? null : whole(value, where));
const maybeNumber = (value: unknown, where: string) => (value === null || value === undefined ? null : typeof value === "number" && Number.isFinite(value) ? value : fail(where));
const one = <T extends string>(choices: readonly T[], value: unknown, where: string): T => (choices.includes(value as T) ? (value as T) : fail(where));

function actor(value: unknown): Actor {
  const entry = object(value, "actor");
  return { type: one(ACTORS, entry.type, "actor type"), name: string(entry.name, "actor name").slice(0, 200), model: maybeString(entry.model, "model"), provider: maybeString(entry.provider, "provider") };
}

/** Checks the fields that pages rely on, so a damaged file is refused now and does not break a page later. */
function payloadOf(kind: EventKind, value: unknown): Json {
  const payload = { ...object(value, "event payload") };
  for (const field of ["text", "message", "command", "output", "diff", "body", "path", "sha", "author", "target"]) if (field in payload) maybeString(payload[field], field);
  for (const field of ["additions", "deletions", "exitCode", "durationMs", "costUsd", "from", "to", "count", "candidates"]) if (field in payload) maybeNumber(payload[field], field);
  if (kind === "file_change" || kind === "human_edit") string(payload.path, "path");
  if (kind === "commit") {
    if (!/^[0-9a-f]{7,64}$/.test(string(payload.sha, "sha"))) fail("sha");
    payload.files = list(payload.files ?? [], "files").map((value) => {
      const file = object(value, "file");
      return { path: string(file.path, "path"), additions: maybeNumber(file.additions, "additions"), deletions: maybeNumber(file.deletions, "deletions") };
    });
  }
  if (kind === "session_cost" && typeof payload.costUsd !== "number") fail("cost");
  if (payload.via !== undefined) payload.via = { by: string(object(payload.via, "via").by, "via").slice(0, 200) };
  return payload;
}

export function parseShared(content: string): SharedFile {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    fail("not JSON");
  }
  const file = object(value, "no content");
  if (file.format !== FORMAT) throw new ShareError("This is not a file of shared Chikaima runs.");
  if (typeof file.version !== "number" || file.version > VERSION) throw new ShareError("This file was made by a newer version of Chikaima. Update the extension to open it.");
  return {
    format: FORMAT, version: file.version, detail: one(["full", "activity"], file.detail, "detail"), sharedBy: string(file.sharedBy, "name").slice(0, 200),
    exportedAt: time(file.exportedAt, "date"), project: maybeString(file.project, "project"),
    runs: list(file.runs, "runs").map((value): ExportedRun => {
      const entry = object(value, "run");
      const run = object(entry.run, "run");
      return {
        run: {
          id: id(run.id, "run id"), adapter: id(run.adapter, "agent"), sessionKey: string(run.sessionKey, "session"), branch: maybeString(run.branch, "branch"),
          agentVersion: maybeString(run.agentVersion, "version"), folder: maybeString(run.folder, "folder"),
        },
        prompts: list(entry.prompts, "prompts").map((value) => {
          const prompt = object(value, "prompt");
          return {
            id: id(prompt.id, "prompt id"), parentId: maybeId(prompt.parentId, "parent"), parentEventId: maybeId(prompt.parentEventId, "parent"), ts: time(prompt.ts, "time"), ord: whole(prompt.ord, "order"),
            actor: actor(prompt.actor), title: string(prompt.title, "title"), text: maybeString(prompt.text, "text"),
          };
        }),
        events: list(entry.events, "events").map((value) => {
          const event = object(value, "event");
          const kind = one(KINDS, event.kind, "event kind");
          return {
            id: id(event.id, "event id"), promptId: maybeId(event.promptId, "prompt"), parentId: maybeId(event.parentId, "parent"), ts: time(event.ts, "time"), ord: whole(event.ord, "order"), kind,
            source: one(SOURCES, event.source, "source"), actor: actor(event.actor), summary: string(event.summary, "summary"), payload: payloadOf(kind, event.payload),
          };
        }),
        usage: list(entry.usage, "usage").map((value) => {
          const usage = object(value, "usage");
          return {
            id: id(usage.id, "usage id"), promptId: maybeId(usage.promptId, "prompt"), ts: time(usage.ts, "time"), model: maybeString(usage.model, "model"),
            inputTokens: maybeWhole(usage.inputTokens, "tokens"), outputTokens: maybeWhole(usage.outputTokens, "tokens"),
            cacheReadTokens: maybeWhole(usage.cacheReadTokens, "tokens"), cacheWriteTokens: maybeWhole(usage.cacheWriteTokens, "tokens"),
            costUsd: maybeNumber(usage.costUsd, "cost"), source: one(SOURCES, usage.source, "source"),
          };
        }),
        commits: list(entry.commits, "commits").map((value) => {
          const link = object(value, "commit");
          return { sha: id(link.sha, "sha"), promptId: id(link.promptId, "prompt"), eventId: id(link.eventId, "event"), method: one(METHODS, link.method, "method"), source: one(SOURCES, link.source, "source") };
        }),
      };
    }),
  };
}

/** A path from the file as a place in this project. Anything pointing elsewhere stays as plain text. */
function localPath(path: string, root: string | null): string {
  if (!root || path === "" || path.startsWith("~") || isAbsolute(path) || /^([A-Za-z]:|[\\/])/.test(path) || path.split(/[\\/]/).includes("..")) return path;
  return join(root, path);
}

export interface ImportResult {
  added: string[];
  updated: string[];
  /** Runs recorded here that gained only reviews. */
  reviewed: string[];
  unchanged: string[];
}

/**
 * Adds shared runs to the history. A run that was recorded here is the better record, so a file can only add
 * reviews to it. Reading the same file twice changes nothing.
 */
export function importShared(store: Store, file: SharedFile, root: string | null, now: number): ImportResult {
  const result: ImportResult = { added: [], updated: [], reviewed: [], unchanged: [] };
  store.transaction(() => {
    for (const shared of file.runs) {
      const local = {
        ...shared,
        run: { ...shared.run, folder: root ? (shared.run.folder ? localPath(shared.run.folder, root) : root) : null },
        events: shared.events.map((event) => {
          const payload = { ...event.payload };
          if (typeof payload.path === "string") payload.path = localPath(payload.path, root);
          if (event.kind === "commit" && root) payload.root = root;
          return { ...event, payload, summary: event.payload.path === event.summary && typeof payload.path === "string" ? payload.path : event.summary };
        }),
      };
      const known = store.sharedInfo(shared.run.id);
      const { id: runId } = shared.run;
      if (!store.runInfo(runId)) {
        store.addShared(local, file, now);
        result.added.push(runId);
      } else if (known?.detail === "activity" && file.detail === "full") {
        // The fuller copy replaces the outline. Reviews made here are kept.
        const reviews = store.exportRun(runId)!.events.filter((event) => event.payload.review === true);
        store.dropShared(runId);
        store.addShared(local, file, now);
        store.appendReviews(runId, reviews);
        result.updated.push(runId);
      } else if (known && known.detail === file.detail) {
        (store.addShared(local, file, now) > 0 ? result.updated : result.unchanged).push(runId);
      } else {
        const reviews = local.events
          .filter((event) => event.payload.review === true && event.actor.type === "human" && (DECISIONS as readonly string[]).includes(event.kind))
          .map((event) => ({ ...event, source: "human-entered" as const, payload: { ...event.payload, via: { by: file.sharedBy } } }));
        (store.appendReviews(runId, reviews) > 0 ? result.reviewed : result.unchanged).push(runId);
      }
    }
  });
  return result;
}
