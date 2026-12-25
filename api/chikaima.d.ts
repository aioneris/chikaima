/**
 * Chikaima's public API, version 1: read-only access to the recorded history of the open project.
 *
 *   const extension = vscode.extensions.getExtension<ChikaimaExports>("chikaima.chikaima");
 *   const api = (await extension?.activate())?.getAPI(1);
 *   const runs = await api?.runs();
 *
 * Copy this file into your project. Within version 1 nothing here is removed, renamed or given a new meaning.
 * New properties, event kinds and agents may be added, so ignore what you do not know.
 *
 * `null` always means "not known". It never means zero. All times are milliseconds since 1970.
 */
import type { Event } from "vscode";

export interface ChikaimaExports {
  /** Throws if this version of Chikaima does not offer that version of the API. */
  getAPI(version: 1): ChikaimaApi;
}

export interface ChikaimaApi {
  readonly version: 1;
  /** Fires after runs were added, changed or deleted. */
  readonly onDidChangeRuns: Event<RunsChange>;
  /** Most recently active first. */
  runs(): Promise<RunInfo[]>;
  /** One run with all its prompts, events and commits, or undefined if it is not in the history. */
  run(id: string): Promise<RunDetails | undefined>;
  /** Newest first, at most 200 matches. */
  search(query: SearchQuery): Promise<SearchMatch[]>;
  /** Every recorded change to a file, newest first. Takes an absolute path. */
  fileHistory(path: string): Promise<FileChange[]>;
  /** The prompts that led to a commit. Needs the full SHA. */
  promptsForCommit(sha: string): Promise<CommitPrompt[]>;
}

export interface RunsChange {
  /** The runs that changed, or null if any of them may have. */
  runIds: string[] | null;
}

/** How a value came to be known. */
export type Source = "reported" | "estimated" | "inferred" | "human-entered";

export interface Tokens {
  /** New input, without cached tokens. */
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
}

export interface Actor {
  type: "agent" | "human" | "system";
  name: string;
  model: string | null;
  provider: string | null;
}

export interface RunInfo {
  id: string;
  /** For example "claude-code" or "codex". */
  agent: string;
  agentVersion: string | null;
  title: string;
  startedAt: number;
  lastActivityAt: number;
  branch: string | null;
  models: string[];
  promptCount: number;
  tokens: Tokens;
  /** For the whole run, as the agent reported it. */
  costUsd: number | null;
  /** True if the real cost is known to be higher than `costUsd`. */
  costIsPartial: boolean;
  /** Who shared this run, or null if it was recorded here. The name is not verified. */
  sharedBy: string | null;
}

export interface RunDetails extends RunInfo {
  prompts: Prompt[];
  events: RunEvent[];
  commits: Array<{ sha: string; promptId: string; source: Source }>;
}

export interface Prompt {
  id: string;
  /** The prompt whose agent sent this one, for a subagent. */
  parentId: string | null;
  at: number;
  actor: Actor;
  title: string;
  text: string;
  tokens: Tokens;
}

export interface RunEvent {
  id: string;
  promptId: string | null;
  /** The event that caused this one. */
  parentId: string | null;
  at: number;
  /** For example "tool_call", "file_change", "command", "test_result", "commit", "approval" or "rejection". */
  kind: string;
  source: Source;
  actor: Actor;
  summary: string;
  /** Depends on the kind, and is not covered by the promise of stability above. */
  details: Record<string, unknown>;
}

export interface SearchQuery {
  /** Every word must appear. Quotes keep words together. */
  text?: string;
  /** Part of a path. */
  file?: string;
  /** Start of a commit SHA. */
  commit?: string;
  actor?: string;
  model?: string;
  from?: number;
  /** Not included. */
  to?: number;
}

export interface SearchMatch {
  runId: string;
  /** The matching prompt or event. */
  id: string;
  /** "prompt", or the kind of event. */
  kind: string;
  at: number;
  runTitle: string;
  promptTitle: string | null;
  actor: string;
  model: string | null;
  /** Null for prompts. */
  source: Source | null;
  excerpt: string;
}

export interface FileChange {
  runId: string;
  eventId: string;
  at: number;
  kind: string;
  source: Source;
  actor: string;
  model: string | null;
  promptTitle: string | null;
  additions: number | null;
  deletions: number | null;
  commit: { sha: string; subject: string; source: Source } | null;
}

export interface CommitPrompt {
  runId: string;
  promptId: string;
  title: string;
  source: Source;
}
