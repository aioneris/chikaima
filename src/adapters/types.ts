import type { CommandRules } from "../core/classify.ts";
import type { Actor, RecordItem, RunInfo } from "../core/types.ts";

/** One append-only log that an agent writes. Runs may span several (a main log plus one per subagent). */
export interface LogFile {
  path: string;
  /** Groups the files of one run. */
  sessionKey: string;
  size: number;
  mtimeMs: number;
}

export interface LogParser {
  /** Feeds one line. Returns nothing for lines that carry no history. */
  push(line: string): RecordItem[];
  readonly run: RunInfo;
  /** The prompt being worked on, or null when the agent is idle. Always null for a subagent log. */
  readonly openPromptId: string | null;
}

export interface AdapterOptions {
  human: Actor;
  rules: CommandRules;
}

/**
 * The interface each supported agent implements. An adapter finds the agent's logs and turns them
 * into the common format. It never writes to the store, so redaction cannot be bypassed.
 */
export interface AgentAdapter {
  readonly id: string;
  readonly displayName: string;
  /** Logs belonging to these folders. Main logs come before the subagent logs that refer to them. */
  discover(folders: string[]): Promise<LogFile[]>;
  createParser(file: LogFile, options: AdapterOptions): Promise<LogParser>;
}
