import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";

import { classifyCommand, outcomeOf } from "../core/classify.ts";
import { created, diffSnippets, fromHunks, type DiffStat, type Hunk } from "../core/diff.ts";
import { stableId } from "../core/ids.ts";
import type { Actor, EventItem, EventKind, FileChangePayload, RecordItem, RunInfo, Source } from "../core/types.ts";
import type { AdapterOptions, AgentAdapter, LogFile, LogParser } from "./types.ts";

export const ADAPTER_ID = "claude-code";
const SYSTEM: Actor = { type: "system", name: "Claude Code", model: null, provider: null };

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

export const eventIdForToolCall = (sessionKey: string, toolUseId: string) => stableId("ev", sessionKey, "call", toolUseId);

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (!isObject(block) ? "" : block.type === "text" ? (str(block.text) ?? "") : block.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
}

export function oneLine(text: string, limit = 140): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/** The person's own words, without the context tags that the editor wraps around them. */
export function promptTitle(text: string): string {
  const command = /<command-name>([^<]+)<\/command-name>/.exec(text);
  if (command) return oneLine(`${command[1]} ${/<command-args>([^<]*)<\/command-args>/.exec(text)?.[1] ?? ""}`);
  const own = text.replace(/<(ide_[a-z_]+|system-reminder|pasted_content)\b[^>]*>[\s\S]*?<\/\1>/g, " ");
  return oneLine(own) || oneLine(text.replace(/<[^>]+>/g, " ")) || "(empty prompt)";
}

/** Amazon and Google put their name in message ids. Other ids do not identify the service, so it stays unknown. */
function providerOf(messageId: string | null): string | null {
  if (messageId?.startsWith("msg_bdrk_")) return "amazon-bedrock";
  if (messageId?.startsWith("msg_vrtx_")) return "google-vertex";
  return null;
}

interface PendingTool {
  name: string;
  input: Json;
  eventId: string;
  promptId: string | null;
}

interface SubagentMeta {
  toolUseId: string | null;
  agentType: string | null;
}

class ClaudeCodeParser implements LogParser {
  readonly run: RunInfo;
  openPromptId: string | null = null;
  private readonly options: AdapterOptions;
  private readonly subagent: SubagentMeta | null;
  private readonly tools = new Map<string, PendingTool>();
  private promptId: string | null = null;
  private lastTs = 0;
  private line = 0;
  private sub = 0;
  private agent: Actor;

  constructor(sessionKey: string, subagent: SubagentMeta | null, options: AdapterOptions) {
    this.options = options;
    this.subagent = subagent;
    this.agent = {
      type: "agent",
      name: subagent ? `Claude Code (${subagent.agentType ?? "subagent"})` : "Claude Code",
      model: null,
      provider: null,
    };
    this.run = {
      id: stableId("run", ADAPTER_ID, sessionKey),
      adapter: ADAPTER_ID,
      sessionKey,
      cwd: null,
      branch: null,
      agentVersion: null,
    };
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
    if (!isObject(entry)) return [];
    const ts = Date.parse(str(entry.timestamp) ?? "");
    if (!Number.isNaN(ts)) this.lastTs = ts;
    this.run.cwd ??= str(entry.cwd);
    this.run.branch ??= str(entry.gitBranch);
    this.run.agentVersion ??= str(entry.version);

    switch (entry.type) {
      case "user":
        return this.user(entry);
      case "assistant":
        return this.assistant(entry);
      case "attachment":
        return this.attachment(entry);
      case "system":
        return this.system(entry);
      case "cost-state":
        return this.cost(entry);
      default:
        return [];
    }
  }

  private id(prefix: string, ...parts: Array<string | number>): string {
    return stableId(prefix, this.run.sessionKey, ...parts);
  }

  private get ord(): number {
    return this.line * 1000 + this.sub++;
  }

  private event(
    kind: EventKind,
    id: string,
    summary: string,
    payload: Json,
    extra: { actor?: Actor; source?: Source; parentEventId?: string | null; promptId?: string | null } = {},
  ): EventItem {
    return {
      type: "event",
      id,
      ts: this.lastTs,
      ord: this.ord,
      kind,
      promptId: extra.promptId === undefined ? this.promptId : extra.promptId,
      parentEventId: extra.parentEventId ?? null,
      actor: extra.actor ?? this.agent,
      source: extra.source ?? "reported",
      summary,
      payload,
    };
  }

  private prompt(uuid: string, text: string): RecordItem[] {
    const id = this.id("pr", uuid);
    this.promptId = id;
    if (!this.subagent) this.openPromptId = id;
    const parent = this.subagent?.toolUseId;
    return [
      {
        type: "prompt",
        id,
        ts: this.lastTs,
        ord: this.ord,
        parentEventId: parent ? eventIdForToolCall(this.run.sessionKey, parent) : null,
        actor: this.subagent ? { ...this.agent, name: "Claude Code", model: null } : this.options.human,
        title: promptTitle(text),
        text,
      },
    ];
  }

  private user(entry: Json): RecordItem[] {
    const message = isObject(entry.message) ? entry.message : {};
    const uuid = str(entry.uuid) ?? `line-${this.line}`;
    const blocks = Array.isArray(message.content) ? message.content.filter(isObject) : [];
    const results = blocks.filter((block) => block.type === "tool_result");
    if (results.length > 0) return results.flatMap((block) => this.toolResult(entry, block));

    const text = textOf(message.content);
    if (!text || entry.isMeta === true || entry.isCompactSummary === true || entry.isVisibleInTranscriptOnly === true) return [];
    if (text.startsWith("[Request interrupted")) {
      this.openPromptId = null;
      return [this.event("interrupted", this.id("ev", uuid), "Interrupted by the user", {}, { actor: this.options.human })];
    }
    const origin = isObject(entry.origin) ? str(entry.origin.kind) : null;
    if (entry.promptSource === "system" || (origin && origin !== "human") || text.startsWith("<task-notification>")) {
      return [this.event("notice", this.id("ev", uuid), oneLine(text.replace(/<[^>]+>/g, " ")), { text }, { actor: SYSTEM })];
    }
    if (/^<(local-command-stdout|local-command-stderr|bash-stdout|bash-stderr)>/.test(text)) return [];
    return this.prompt(uuid, text);
  }

  /** A message the person sent while the agent was still working. */
  private attachment(entry: Json): RecordItem[] {
    const item = isObject(entry.attachment) ? entry.attachment : {};
    if (item.type !== "queued_command" || item.commandMode !== "prompt" || item.isMeta === true) return [];
    if (isObject(item.origin) && item.origin.kind !== "human") return [];
    const text = textOf(item.prompt);
    return text ? this.prompt(str(entry.uuid) ?? `line-${this.line}`, text) : [];
  }

  private system(entry: Json): RecordItem[] {
    if (entry.subtype !== "api_error") return [];
    const error = isObject(entry.error) ? entry.error : {};
    const detail = str(error.formatted) ?? str(error.message) ?? "API error";
    const id = this.id("ev", str(entry.uuid) ?? `line-${this.line}`);
    return [this.event("error", id, oneLine(detail), { message: detail, retryAttempt: num(entry.retryAttempt) }, { actor: SYSTEM })];
  }

  /** Claude Code reports cost for a whole session only, so it is never split across prompts. */
  private cost(entry: Json): RecordItem[] {
    const costUsd = num(entry.totalCostUSD);
    if (costUsd === null || this.lastTs === 0) return [];
    const partial = entry.hasUnknownModelCost === true;
    return [
      this.event("session_cost", this.id("ev", "cost", this.line), `Session cost $${costUsd.toFixed(2)}`, { costUsd, partial }, {
        actor: SYSTEM,
        promptId: null,
      }),
    ];
  }

  private assistant(entry: Json): RecordItem[] {
    const message = isObject(entry.message) ? entry.message : {};
    const uuid = str(entry.uuid) ?? `line-${this.line}`;
    const messageId = str(message.id);
    const model = str(message.model);
    const blocks = Array.isArray(message.content) ? message.content.filter(isObject) : [];
    const out: RecordItem[] = [];

    if (model === "<synthetic>") {
      const text = textOf(blocks);
      return text ? [this.event("notice", this.id("ev", uuid), oneLine(text), { text }, { actor: SYSTEM })] : [];
    }
    if (model) this.agent = { ...this.agent, model, provider: providerOf(messageId) };

    blocks.forEach((block, index) => {
      if (block.type === "text" && str(block.text)) {
        const text = String(block.text);
        out.push(this.event("response", this.id("ev", uuid, index), oneLine(text), { text }));
      } else if (block.type === "tool_use" && str(block.id)) {
        out.push(this.toolCall(block));
      }
      // Thinking is deliberately not stored: it is often withheld, and it is not an action.
    });

    // Every line of a multi-part message repeats the same usage; the id keeps it from being counted twice.
    if (messageId && isObject(message.usage)) {
      const usage = message.usage;
      out.push({
        type: "usage",
        id: this.id("us", messageId),
        ts: this.lastTs,
        ord: this.ord,
        promptId: this.promptId,
        model,
        inputTokens: num(usage.input_tokens),
        outputTokens: num(usage.output_tokens),
        cacheReadTokens: num(usage.cache_read_input_tokens),
        cacheWriteTokens: num(usage.cache_creation_input_tokens),
        costUsd: null,
        source: "reported",
      });
    }
    if (!this.subagent) {
      const done = message.stop_reason === "end_turn" || message.stop_reason === "stop_sequence" || message.stop_reason === "refusal";
      this.openPromptId = done ? null : this.promptId;
    }
    return out;
  }

  private toolCall(block: Json): EventItem {
    const name = str(block.name) ?? "unknown";
    const input = isObject(block.input) ? block.input : {};
    const toolUseId = String(block.id);
    const eventId = eventIdForToolCall(this.run.sessionKey, toolUseId);
    this.tools.set(toolUseId, { name, input, eventId, promptId: this.promptId });
    // File contents are kept once, as the diff on the resulting file_change event.
    const { old_string: _old, new_string: _new, content: _content, edits: _edits, new_source: _source, ...kept } = input;
    const detail =
      str(input.command) ?? str(input.file_path) ?? str(input.notebook_path) ?? str(input.description) ?? str(input.query) ??
      str(input.url) ?? str(input.pattern) ?? str(input.path) ?? "";
    return this.event("tool_call", eventId, oneLine(`${name} ${detail}`), { tool: name, input: isFileTool(name) ? kept : input });
  }

  private toolResult(entry: Json, block: Json): RecordItem[] {
    const toolUseId = str(block.tool_use_id);
    if (!toolUseId) return [];
    const tool = this.tools.get(toolUseId);
    this.tools.delete(toolUseId);
    const parentEventId = eventIdForToolCall(this.run.sessionKey, toolUseId);
    const promptId = tool?.promptId ?? this.promptId;
    const link = { parentEventId, promptId };
    const failed = block.is_error === true;
    const output = textOf(block.content);
    const detail = isObject(entry.toolUseResult) ? entry.toolUseResult : null;
    const out: RecordItem[] = [];

    const permission = isObject(entry.permissionDecision) ? entry.permissionDecision : null;
    if (permission && str(permission.source)?.startsWith("user")) {
      const accepted = permission.decision === "accept";
      out.push(
        this.event(accepted ? "approval" : "rejection", this.id("ev", "permission", toolUseId), `${accepted ? "Approved" : "Rejected"} ${tool?.name ?? "tool use"}`,
          { tool: tool?.name ?? null, scope: str(permission.grantScope) }, { ...link, actor: this.options.human }),
      );
    }

    if (tool?.name === "Bash" || tool?.name === "PowerShell") {
      const command = str(tool.input.command) ?? "";
      const background = Boolean(detail?.backgroundTaskId) || tool.input.run_in_background === true;
      const exitCode = failed ? (num(Number(/^Exit code (\d+)/.exec(output)?.[1] ?? NaN)) ?? null) : background ? null : 0;
      const ok = failed ? false : background ? null : true;
      const commandId = this.id("ev", "result", toolUseId);
      out.push(this.event("command", commandId, oneLine(command), { command, ok, exitCode, background, output }, link));
      const category = classifyCommand(command, this.options.rules);
      // A command that never ran (blocked, or refused) has no exit code and no test outcome.
      if (category && !(failed && exitCode === null)) {
        const outcome = outcomeOf(command, ok);
        const word = outcome === null ? "outcome unknown" : outcome ? "passed" : "failed";
        out.push(
          this.event("test_result", this.id("ev", "check", toolUseId), `${category === "test" ? "Tests" : "Build"} ${word}`,
            { category, command, ok: outcome, exitCode }, { ...link, parentEventId: commandId, source: "inferred" }),
        );
      }
      return out;
    }

    out.push(
      this.event("tool_result", this.id("ev", "result", toolUseId), oneLine(output) || (failed ? "Failed" : "Done"), { tool: tool?.name ?? null, ok: !failed, output }, link),
    );
    if (!failed && tool && isFileTool(tool.name)) {
      const change = fileChange(tool, detail, output);
      if (change) {
        out.push(
          this.event("file_change", this.id("ev", "file", toolUseId), change.payload.path, change.payload, { ...link, source: change.source }),
        );
      }
    }
    return out;
  }
}

function isFileTool(name: string): boolean {
  return name === "Edit" || name === "Write" || name === "MultiEdit" || name === "NotebookEdit";
}

function fileChange(tool: PendingTool, detail: Json | null, output: string): { payload: FileChangePayload; source: Source } | null {
  const path = str(detail?.filePath) ?? str(tool.input.file_path) ?? str(tool.input.notebook_path);
  if (!path) return null;
  const build = (operation: FileChangePayload["operation"], stat: DiffStat | null, source: Source) => ({
    payload: {
      path,
      operation,
      additions: stat?.additions ?? null,
      deletions: stat?.deletions ?? null,
      diff: stat?.diff ?? null,
      userModified: detail?.userModified === true,
    },
    source,
  });

  const content = str(tool.input.content);
  const isNew = tool.name === "Write" && (detail?.type === "create" || (!detail && /created successfully/.test(output)));
  if (isNew) return build("create", created(content ?? ""), "reported");

  const hunks = Array.isArray(detail?.structuredPatch) ? (detail.structuredPatch as Hunk[]) : null;
  if (hunks) return build("modify", fromHunks(hunks), "reported");

  // Subagent logs omit the patch, so work it out from the text the agent asked to replace.
  const before = tool.input.old_string;
  const after = tool.input.new_string;
  if (tool.name === "Edit" && typeof before === "string" && typeof after === "string" && tool.input.replace_all !== true) {
    return build("modify", diffSnippets(before, after), "estimated");
  }
  return build("modify", null, "reported");
}

/** Claude Code names a project's log folder after its path, with every other character replaced by a dash. */
export const encodeFolder = (folder: string) => folder.replace(/[^A-Za-z0-9]/g, "-");

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly id = ADAPTER_ID;
  readonly displayName = "Claude Code";
  private readonly root: string;
  /** Whether a log folder that only looks like a subfolder of the project really is one. */
  private readonly verified = new Map<string, boolean>();

  constructor(configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")) {
    this.root = join(configDir, "projects");
  }

  async discover(folders: string[]): Promise<LogFile[]> {
    const names = await readdir(this.root).catch(() => [] as string[]);
    const roots = new Set<string>();
    for (const folder of folders) {
      roots.add(folder);
      roots.add(await realpath(folder).catch(() => folder));
    }
    const main: LogFile[] = [];
    const nested: DatedLogFile[] = [];
    for (const name of names) {
      const exact = [...roots].some((root) => encodeFolder(root) === name);
      if (!exact && ![...roots].some((root) => name.startsWith(`${encodeFolder(root)}-`))) continue;
      const directory = join(this.root, name);
      const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
      const logs = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"));
      // "app-old" also starts with "app-", so ask the log which folder it belongs to.
      if (!exact && !(await this.isInside(name, logs.map((log) => join(directory, log.name)), roots))) continue;
      for (const log of logs) await addFile(main, join(directory, log.name), basename(log.name, ".jsonl"));
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const subagents = join(directory, entry.name, "subagents");
        for (const file of await readdir(subagents).catch(() => [] as string[])) {
          if (file.endsWith(".jsonl")) await addFile(nested, join(subagents, file), entry.name);
        }
      }
    }
    // Oldest first, so an outer subagent is read before one that it started.
    nested.sort((a, b) => a.birthMs - b.birthMs);
    return [...main, ...nested];
  }

  private async isInside(name: string, logs: string[], roots: Set<string>): Promise<boolean> {
    const known = this.verified.get(name);
    if (known !== undefined) return known;
    for (const log of logs) {
      const cwd = await firstCwd(log);
      if (cwd === null) continue;
      const inside = [...roots].some((root) => cwd === root || cwd.startsWith(root + sep));
      this.verified.set(name, inside);
      return inside;
    }
    return false;
  }

  async createParser(file: LogFile, options: AdapterOptions): Promise<LogParser> {
    let meta: SubagentMeta | null = null;
    if (basename(dirname(file.path)) === "subagents") {
      const raw = await readFile(file.path.replace(/\.jsonl$/, ".meta.json"), "utf8").catch(() => "{}");
      let parsed: unknown = {};
      try {
        parsed = JSON.parse(raw);
      } catch {
        // Still being written; the link to the parent stays unknown.
      }
      meta = { toolUseId: isObject(parsed) ? str(parsed.toolUseId) : null, agentType: isObject(parsed) ? str(parsed.agentType) : null };
    }
    return new ClaudeCodeParser(file.sessionKey, meta, options);
  }
}

type DatedLogFile = LogFile & { birthMs: number };

async function addFile(list: LogFile[], path: string, sessionKey: string): Promise<void> {
  const info = await stat(path).catch(() => null);
  if (info) (list as DatedLogFile[]).push({ path, sessionKey, size: info.size, mtimeMs: info.mtimeMs, birthMs: info.birthtimeMs });
}

async function firstCwd(path: string): Promise<string | null> {
  const handle = await open(path).catch(() => null);
  if (!handle) return null;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(65536), 0, 65536, 0);
    const match = /"cwd":("(?:[^"\\]|\\.)*")/.exec(buffer.subarray(0, bytesRead).toString("utf8"));
    return match ? (JSON.parse(match[1]!) as string) : null;
  } finally {
    await handle.close();
  }
}
