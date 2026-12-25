import { open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";

import { classifyCommand, outcomeOf } from "../core/classify.ts";
import { created, splitLines, type DiffStat } from "../core/diff.ts";
import { stableId } from "../core/ids.ts";
import type { Actor, EventItem, EventKind, FileChangePayload, RecordItem, RunInfo, Source, UsageItem } from "../core/types.ts";
import { isObject, num, oneLine, promptTitle, str, type Json } from "./text.ts";
import type { AdapterOptions, AgentAdapter, LogFile, LogParser } from "./types.ts";

export const ADAPTER_ID = "codex";
const SYSTEM: Actor = { type: "system", name: "Codex", model: null, provider: null };

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (!isObject(part) ? "" : (str(part.text) ?? (/image/i.test(String(part.type)) ? "[image]" : "")))).filter(Boolean).join("\n");
}

/**
 * The shell commands in one of Codex's tool scripts, such as `text(await tools.exec_command({cmd:"ls"}))`.
 * Only literal commands are returned; one that the script builds as it runs is left out rather than guessed.
 */
export function commandsIn(script: string): string[] {
  const calls = /tools\.exec_command\(\s*\{[^}]*?["']?\bcmd["']?\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/gs;
  return [...script.matchAll(calls)].flatMap((match) => {
    const literal = match[1]!;
    if (literal.startsWith("`") && /(?<!\\)\$\{/.test(literal)) return [];
    return [unescape(literal.slice(1, -1))];
  });
}

function unescape(text: string): string {
  const named: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0", "\n": "" };
  return text.replace(/\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\s\S]))/g, (_all, long?: string, short?: string, byte?: string, char?: string) => {
    const code = long ?? short ?? byte;
    if (code) return Number.parseInt(code, 16) <= 0x10ffff ? String.fromCodePoint(Number.parseInt(code, 16)) : "";
    return named[char!] ?? char!;
  });
}

interface PendingCall {
  eventId: string;
  promptId: string | null;
  name: string;
  commands: string[];
}

class CodexParser implements LogParser {
  readonly run: RunInfo;
  openPromptId: string | null = null;
  private readonly options: AdapterOptions;
  private readonly calls = new Map<string, PendingCall>();
  private agent: Actor = { type: "agent", name: "Codex", model: null, provider: null };
  /** Codex reviews risky commands with a second agent, which keeps its own log. */
  private reviewer = false;
  private itemized = false;
  private nested = false;
  private promptId: string | null = null;
  private turnId: string | null = null;
  private parentTurnId: string | null = null;
  private turnHasPrompt = false;
  private hasUsageRecords = false;
  private lastTotal = "";
  private threadId = "";
  private lastTs = 0;
  private line = 0;
  private sub = 0;

  constructor(sessionKey: string, options: AdapterOptions) {
    this.options = options;
    this.run = { id: stableId("run", ADAPTER_ID, sessionKey), adapter: ADAPTER_ID, sessionKey, cwd: null, branch: null, agentVersion: null };
  }

  push(raw: string): RecordItem[] {
    this.line++;
    this.sub = 0;
    let entry: unknown;
    try {
      entry = JSON.parse(raw);
    } catch {
      return []; // One malformed line must not stop the rest of the log.
    }
    if (!isObject(entry) || !isObject(entry.payload)) return [];
    const ts = Date.parse(str(entry.timestamp) ?? "");
    if (!Number.isNaN(ts)) this.lastTs = ts;
    const payload = entry.payload;
    switch (entry.type) {
      case "session_meta":
        this.meta(payload);
        return [];
      case "turn_context":
        if (str(payload.model)) this.agent = { ...this.agent, model: str(payload.model) };
        return [];
      case "token_usage_record":
        this.hasUsageRecords = true;
        return this.usage(payload.usage, str(payload.response_id), str(payload.model));
      case "response_item":
        return this.response(payload);
      case "event_msg":
        return this.message(payload);
      default:
        return [];
    }
  }

  private meta(payload: Json): void {
    if (this.threadId) return; // Repeated when a session is resumed.
    this.threadId = str(payload.id) ?? "unknown";
    this.run.cwd = str(payload.cwd);
    this.run.agentVersion = str(payload.cli_version);
    this.run.branch = isObject(payload.git) ? str(payload.git.branch) : null;
    this.itemized = payload.history_mode === "paginated";
    this.reviewer = isObject(payload.source) && isObject(payload.source.subagent) && payload.source.subagent.other === "guardian";
    const nested = isObject(payload.source);
    this.agent = { ...this.agent, name: this.reviewer ? "Codex (approval review)" : nested ? "Codex (subagent)" : "Codex", provider: str(payload.model_provider) };
    this.nested = nested;
  }

  private id(prefix: string, ...parts: Array<string | number>): string {
    return stableId(prefix, this.run.sessionKey, ...parts);
  }

  private get ord(): number {
    return this.line * 1000 + this.sub++;
  }

  private event(kind: EventKind, id: string, summary: string, payload: Json, extra: { actor?: Actor; source?: Source; parentEventId?: string | null; promptId?: string | null } = {}): EventItem {
    return {
      type: "event", id, ts: this.lastTs, ord: this.ord, kind,
      promptId: extra.promptId === undefined ? this.promptId : extra.promptId,
      parentEventId: extra.parentEventId ?? null,
      actor: extra.actor ?? this.agent,
      source: extra.source ?? "reported",
      summary, payload,
    };
  }

  private prompt(key: string, text: string): RecordItem[] {
    // A subagent's log names the turn that started it, so the first prompt of a turn is identified by its turn.
    const id = !this.turnHasPrompt && this.turnId ? this.id("pr", "turn", this.turnId) : this.id("pr", this.threadId, key);
    this.turnHasPrompt = true;
    this.promptId = id;
    if (!this.nested) this.openPromptId = id;
    const parent = this.nested ? (this.parentTurnId ?? "unknown") : null;
    return [
      {
        type: "prompt", id, ts: this.lastTs, ord: this.ord,
        parentEventId: parent ? this.id("ev", "turn", parent) : null,
        parentPromptId: parent ? this.id("pr", "turn", parent) : null,
        actor: this.nested ? { type: "agent", name: "Codex", model: null, provider: null } : this.options.human,
        // A review prompt repeats the conversation so far, which is already recorded.
        title: this.reviewer ? "Automatic approval review" : promptTitle(text),
        text: this.reviewer ? "Codex asked a second agent to review an action. Its prompt repeats the conversation, so it is not stored again." : text,
      },
    ];
  }

  private message(payload: Json): RecordItem[] {
    switch (payload.type) {
      case "task_started": {
        const cause = isObject(payload.turn_attribution) ? payload.turn_attribution : {};
        this.turnId = str(payload.turn_id);
        this.parentTurnId = str(cause.parent_turn_id);
        this.turnHasPrompt = false;
        return [];
      }
      case "task_complete":
        this.openPromptId = null;
        return [];
      case "turn_aborted":
        this.openPromptId = null;
        if (payload.reason !== "interrupted") return [this.event("error", this.id("ev", "abort", this.threadId, this.line), `Stopped: ${str(payload.reason) ?? "unknown reason"}`, {}, { actor: SYSTEM })];
        return [this.event("interrupted", this.id("ev", "abort", this.threadId, this.line), "Interrupted by the user", {}, { actor: this.options.human })];
      case "error":
      case "stream_error": {
        const detail = str(payload.message) ?? "Codex reported an error";
        return [this.event("error", this.id("ev", "error", this.threadId, this.line), oneLine(detail), { message: detail }, { actor: SYSTEM })];
      }
      case "item_completed":
        return this.itemized && isObject(payload.item) ? this.item(payload.item) : [];
      // Older sessions have these instead of items.
      case "user_message":
        return this.itemized || !str(payload.message) ? [] : this.prompt(`line-${this.line}`, String(payload.message));
      case "agent_message":
        return this.itemized || !str(payload.message) ? [] : this.reply(`line-${this.line}`, String(payload.message));
      case "patch_apply_end":
        return this.itemized || payload.success !== true || !isObject(payload.changes) ? [] : this.files(str(payload.call_id) ?? `line-${this.line}`, payload.changes);
      case "token_count": {
        // Repeats a usage record when there is one, and sometimes repeats itself.
        const info = isObject(payload.info) ? payload.info : null;
        const total = JSON.stringify(info?.total_token_usage ?? "");
        if (this.hasUsageRecords || !info || total === this.lastTotal) return [];
        this.lastTotal = total;
        return this.usage(info.last_token_usage, null, this.agent.model);
      }
      default:
        return [];
    }
  }

  private item(item: Json): RecordItem[] {
    const key = str(item.id) ?? `line-${this.line}`;
    const text = textOf(item.content);
    switch (item.type) {
      case "UserMessage":
        return text ? this.prompt(key, text) : [];
      case "AgentMessage":
        return text ? this.reply(key, text) : [];
      case "FileChange":
        return item.status === "completed" && isObject(item.changes) ? this.files(key, item.changes) : [];
      default:
        return []; // Reasoning is not stored. Searches and other tools are recorded as the calls that ran them.
    }
  }

  private reply(key: string, text: string): RecordItem[] {
    return [this.event("response", this.id("ev", this.threadId, "reply", key), oneLine(text), { text })];
  }

  private files(key: string, changes: Json): RecordItem[] {
    const parent = [...this.calls.values()].at(-1) ?? null;
    return Object.entries(changes).flatMap(([path, change], index) => {
      if (!isObject(change)) return [];
      const moved = str(change.move_path);
      const diff = change.type === "add" ? created(str(change.content) ?? "") : change.type === "delete" ? removed(change.content) : typeof change.unified_diff === "string" ? fromUnified(change.unified_diff) : null;
      const payload: FileChangePayload = {
        path: moved ?? path,
        operation: change.type === "add" ? "create" : change.type === "delete" ? "delete" : "modify",
        additions: diff?.additions ?? null, deletions: diff?.deletions ?? null, diff: diff?.diff ?? null,
        ...(moved ? { movedFrom: path } : {}),
      };
      return [this.event("file_change", this.id("ev", this.threadId, "file", key, index), payload.path, payload, { parentEventId: parent?.eventId ?? null, promptId: parent?.promptId ?? this.promptId })];
    });
  }

  private response(payload: Json): RecordItem[] {
    const callId = str(payload.call_id);
    if (!callId) return [];
    if (payload.type === "custom_tool_call" || payload.type === "function_call") {
      const name = str(payload.name) ?? "unknown";
      let input: unknown = payload.input ?? payload.arguments ?? "";
      let commands: string[] = [];
      if (payload.type === "function_call") {
        try {
          input = JSON.parse(String(input));
        } catch {
          // Keep the text as it is.
        }
        const command = isObject(input) ? (input.cmd ?? input.command) : null;
        if (/^(exec_command|shell|shell_command|local_shell)$/.test(name) && command) commands = [Array.isArray(command) ? String(command.at(-1)) : String(command)];
      } else if (name === "exec") commands = commandsIn(String(input));
      const eventId = this.id("ev", this.threadId, "call", callId);
      this.calls.set(callId, { eventId, promptId: this.promptId, name, commands });
      const patch = typeof input === "string" && /apply_patch/.test(name + input);
      const title = commands.length > 0 ? commands.join("; ") : patch ? "apply_patch" : typeof input === "string" ? `${name} ${input}` : `${name} ${JSON.stringify(input)}`;
      // The patch text is kept once, as the diffs on the file changes it caused.
      return [this.event("tool_call", eventId, oneLine(title), { tool: name, input: patch ? "(patch; see the file changes)" : input })];
    }
    if (payload.type === "custom_tool_call_output" || payload.type === "function_call_output") return this.result(callId, textOf(payload.output));
    return [];
  }

  private result(callId: string, output: string): RecordItem[] {
    const call = this.calls.get(callId);
    this.calls.delete(callId);
    const link = { parentEventId: this.id("ev", this.threadId, "call", callId), promptId: call?.promptId ?? this.promptId };
    const failed = /^Script (failed|error)/m.test(output.slice(0, 200));
    if (!call || call.commands.length === 0) {
      return [this.event("tool_result", this.id("ev", this.threadId, "result", callId), oneLine(output) || "Done", { tool: call?.name ?? null, ok: !failed, output }, link)];
    }
    // The script decides what to print, so an exit code is known only when it was printed, and only
    // belongs to a command when there is one of each.
    const codes = [...output.matchAll(/"exit_code"\s*:\s*(-?\d+)|^(?:Process exited with code|Exit code:?) (-?\d+)/gm)].map((match) => Number(match[1] ?? match[2]));
    const exitCode = call.commands.length === 1 && codes.length === 1 ? codes[0]! : null;
    const ok = exitCode === null ? null : exitCode === 0;
    return call.commands.flatMap((command, index) => {
      const commandId = this.id("ev", this.threadId, "result", callId, index);
      const out = [this.event("command", commandId, oneLine(command), { command, ok, exitCode, background: false, output: index === 0 ? output : "" }, link)];
      const category = classifyCommand(command, this.options.rules);
      if (category) {
        const outcome = outcomeOf(command, ok);
        const word = outcome === null ? "outcome unknown" : outcome ? "passed" : "failed";
        out.push(this.event("test_result", this.id("ev", this.threadId, "check", callId, index), `${category === "test" ? "Tests" : "Build"} ${word}`,
          { category, command, ok: outcome, exitCode }, { ...link, parentEventId: commandId, source: "inferred" }));
      }
      return out;
    });
  }

  private usage(value: unknown, responseId: string | null, model: string | null): UsageItem[] {
    if (!isObject(value)) return [];
    const input = num(value.input_tokens);
    const cacheRead = num(value.cached_input_tokens);
    const cacheWrite = num(value.cache_write_input_tokens);
    return [
      {
        type: "usage", id: this.id("us", this.threadId, responseId ?? `line-${this.line}`), ts: this.lastTs, ord: this.ord, promptId: this.promptId, model,
        // Codex counts cached tokens as part of the input. Chikaima keeps them apart, so that agents compare fairly.
        inputTokens: input === null ? null : Math.max(0, input - (cacheRead ?? 0) - (cacheWrite ?? 0)),
        outputTokens: num(value.output_tokens), cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, costUsd: null, source: "reported",
      },
    ];
  }
}

function fromUnified(diff: string): DiffStat {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && line.startsWith("+")) additions++;
    else if (inHunk && line.startsWith("-")) deletions++;
  }
  return { additions, deletions, diff: diff.trimEnd() };
}

function removed(content: unknown): DiffStat | null {
  if (typeof content !== "string") return null;
  const lines = splitLines(content);
  return { additions: 0, deletions: lines.length, diff: lines.map((line) => `-${line}`).join("\n") };
}

interface Head {
  cwd: string;
  sessionKey: string;
  nested: boolean;
}

export class CodexAdapter implements AgentAdapter {
  readonly id = ADAPTER_ID;
  readonly displayName = "Codex";
  private readonly root: string;
  /** The first line of a log never changes, and neither does the list of logs for a past day. */
  private readonly heads = new Map<string, Head>();
  private readonly pastDays = new Map<string, string[]>();

  constructor(home = process.env.CODEX_HOME || join(homedir(), ".codex")) {
    this.root = join(home, "sessions");
  }

  async discover(folders: string[]): Promise<LogFile[]> {
    const roots = new Set<string>();
    for (const folder of folders) {
      roots.add(folder);
      roots.add(await realpath(folder).catch(() => folder));
    }
    const found: Array<LogFile & { birthMs: number; nested: boolean }> = [];
    for (const path of await this.logs()) {
      const head = this.heads.get(path) ?? (await readHead(path));
      if (!head) continue; // Not written yet.
      this.heads.set(path, head);
      if (![...roots].some((root) => head.cwd === root || head.cwd.startsWith(root + sep))) continue;
      const info = await stat(path).catch(() => null);
      if (info) found.push({ path, sessionKey: head.sessionKey, size: info.size, mtimeMs: info.mtimeMs, birthMs: info.birthtimeMs, nested: head.nested });
    }
    return found.sort((a, b) => Number(a.nested) - Number(b.nested) || a.birthMs - b.birthMs);
  }

  /** Logs are stored in sessions/year/month/day. */
  private async logs(): Promise<string[]> {
    const list = (path: string) => readdir(path).catch(() => [] as string[]);
    const recent = new Date(Date.now() - 2 * 86_400_000);
    const cutoff = [recent.getFullYear(), recent.getMonth() + 1, recent.getDate()].map((part) => String(part).padStart(2, "0")).join("/");
    const out: string[] = [];
    for (const year of await list(this.root)) {
      for (const month of await list(join(this.root, year))) {
        for (const day of await list(join(this.root, year, month))) {
          const directory = join(this.root, year, month, day);
          let logs = this.pastDays.get(directory);
          if (!logs) {
            logs = (await list(directory)).filter((name) => name.endsWith(".jsonl")).map((name) => join(directory, name));
            if (`${year}/${month}/${day}` < cutoff) this.pastDays.set(directory, logs);
          }
          out.push(...logs);
        }
      }
    }
    return out;
  }

  createParser(file: LogFile, options: AdapterOptions): Promise<LogParser> {
    return Promise.resolve(new CodexParser(file.sessionKey, options));
  }
}

async function readHead(path: string): Promise<Head | null> {
  const handle = await open(path).catch(() => null);
  if (!handle) return null;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(8192), 0, 8192, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const field = (name: string) => {
      const match = new RegExp(`"${name}":("(?:[^"\\\\]|\\\\.)*")`).exec(text);
      return match ? (JSON.parse(match[1]!) as string) : null;
    };
    const cwd = field("cwd");
    const id = field("id") ?? /([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/.exec(path)?.[1];
    if (!cwd || !id) return null;
    const sessionKey = field("session_id") ?? id;
    return { cwd, sessionKey, nested: sessionKey !== id };
  } finally {
    await handle.close();
  }
}
