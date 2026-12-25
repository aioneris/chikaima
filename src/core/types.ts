/** Where a recorded value came from. Shown next to every value in the UI. */
export type Source = "reported" | "estimated" | "inferred" | "human-entered";

export type EventKind =
  | "response"
  | "tool_call"
  | "tool_result"
  | "file_change"
  | "command"
  | "test_result"
  | "commit"
  | "human_edit"
  | "approval"
  | "rejection"
  | "comment"
  | "withdrawal"
  | "interrupted"
  | "notice"
  | "error"
  | "gap"
  | "session_cost";

export interface Actor {
  type: "agent" | "human" | "system";
  name: string;
  model: string | null;
  /** Null when the agent does not say which service handled the request. */
  provider: string | null;
}

export interface RunInfo {
  id: string;
  adapter: string;
  sessionKey: string;
  cwd: string | null;
  branch: string | null;
  agentVersion: string | null;
}

interface Stamped {
  id: string;
  /** Epoch milliseconds. */
  ts: number;
  /** Position in the source; breaks ties between equal timestamps. */
  ord: number;
}

export interface PromptItem extends Stamped {
  type: "prompt";
  /** The tool call that sent this prompt, for a subagent. */
  parentEventId: string | null;
  /** The prompt that sent this one, when the agent names that instead of a tool call. */
  parentPromptId?: string | null;
  actor: Actor;
  title: string;
  text: string;
}

export interface EventItem extends Stamped {
  type: "event";
  kind: EventKind;
  promptId: string | null;
  /** The event that caused this one. */
  parentEventId: string | null;
  actor: Actor;
  source: Source;
  summary: string;
  payload: Record<string, unknown>;
}

export interface UsageItem extends Stamped {
  type: "usage";
  promptId: string | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costUsd: number | null;
  source: Source;
}

/** The common format every agent adapter produces. */
export type RecordItem = PromptItem | EventItem | UsageItem;

export interface FileChangePayload extends Record<string, unknown> {
  path: string;
  operation: "create" | "modify" | "delete" | "unknown";
  additions: number | null;
  deletions: number | null;
  diff: string | null;
}

export type LinkMethod = "trailer" | "command-output" | "files" | "time";
