import { randomUUID } from "node:crypto";

import { ADAPTER_ID as CLAUDE } from "./claudeCode.ts";
import { ADAPTER_ID as CODEX } from "./codex.ts";
import { isObject, num, oneLine, str } from "./text.ts";

/** What an agent says about its own work on standard output. Its log holds everything else. */
export interface Outcome {
  sessionKey: string | null;
  costUsd: number | null;
  message: string | null;
  error: string | null;
  /** Actions that needed approval, which nobody was there to give. */
  denied: number | null;
}

export interface Launch {
  args: string[];
  stdin: string;
  outcome: Outcome;
  /** Reads one line of output into `outcome`. */
  read(line: string): void;
}

export interface HeadlessAgent {
  adapter: string;
  name: string;
  launch(task: string, model: string | null): Launch;
}

const empty = (): Outcome => ({ sessionKey: null, costUsd: null, message: null, error: null, denied: null });

function parse(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Both agents get the same freedom: they may edit files in their worktree and run commands inside their own
 * sandbox. Anything beyond that is refused, because nobody is watching to approve it.
 */
export const HEADLESS: HeadlessAgent[] = [
  {
    adapter: CLAUDE,
    name: "Claude Code",
    launch(task, model) {
      const outcome = { ...empty(), sessionKey: randomUUID() as string };
      const settings = { sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false } };
      return {
        args: ["-p", "--output-format", "json", "--session-id", outcome.sessionKey, "--permission-mode", "acceptEdits", "--permission-prompts", "none", "--settings", JSON.stringify(settings), ...(model ? ["--model", model] : [])],
        stdin: task,
        outcome,
        read(line) {
          const entry = parse(line);
          if (entry?.type !== "result") return;
          outcome.costUsd = num(entry.total_cost_usd);
          outcome.denied = Array.isArray(entry.permission_denials) ? entry.permission_denials.length : null;
          const text = str(entry.result);
          if (entry.is_error === true) outcome.error = oneLine(text ?? str(entry.subtype) ?? "Claude Code reported an error", 300);
          else outcome.message = text;
        },
      };
    },
  },
  {
    adapter: CODEX,
    name: "Codex",
    launch(task, model) {
      const outcome = empty();
      return {
        args: ["exec", "--json", "--sandbox", "workspace-write", ...(model ? ["--model", model] : []), "-"],
        stdin: task,
        outcome,
        read(line) {
          const entry = parse(line);
          if (entry?.type === "thread.started") outcome.sessionKey = str(entry.thread_id);
          else if (entry?.type === "item.completed" && isObject(entry.item) && entry.item.type === "agent_message") outcome.message = str(entry.item.text);
          else if (entry?.type === "turn.completed") outcome.error = null; // Earlier errors were recovered from.
          else if (entry?.type === "turn.failed" && isObject(entry.error)) outcome.error = oneLine(str(entry.error.message) ?? "Codex reported an error", 300);
          else if (entry?.type === "error") outcome.error = oneLine(str(entry.message) ?? "Codex reported an error", 300);
        },
      };
    },
  },
];

/** Keeps the agent from acting as part of the editor, or of another agent's session, that started Chikaima. */
export function agentEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const inherited = /^(ELECTRON_|VSCODE_|CLAUDECODE$|CLAUDE_CODE_(ENTRYPOINT|SSE_PORT|SESSION_ID|CHILD_SESSION)$|CODEX_(THREAD_ID|SANDBOX|INTERNAL_ORIGINATOR_OVERRIDE)|CHIKAIMA_)/;
  return Object.fromEntries(Object.entries(env).filter(([name]) => !inherited.test(name)));
}
