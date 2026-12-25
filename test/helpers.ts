import { mkdir, mkdtemp, realpath, rm, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

import { ClaudeCodeAdapter, encodeFolder } from "../src/adapters/claudeCode.ts";
import { compileRules, DEFAULT_BUILD_PATTERNS, DEFAULT_TEST_PATTERNS } from "../src/core/classify.ts";
import { Ingester } from "../src/core/ingest.ts";
import { Store } from "../src/core/store.ts";
import type { Actor } from "../src/core/types.ts";

export const human: Actor = { type: "human", name: "ada", model: null, provider: null };
export const options = { human, rules: compileRules(DEFAULT_TEST_PATTERNS, DEFAULT_BUILD_PATTERNS) };

export async function temporary(t: TestContext): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "chikaima-test-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Writes logs shaped like Claude Code's. Times are seconds after `base`. */
export class FakeSession {
  readonly path: string;
  readonly session: string;
  readonly cwd: string;
  readonly base: number;
  private count = 0;

  constructor(config: string, cwd: string, session: string, base: number, subagent?: string) {
    const directory = join(config, "projects", encodeFolder(cwd));
    this.path = subagent ? join(directory, session, "subagents", `agent-${subagent}.jsonl`) : join(directory, `${session}.jsonl`);
    this.session = session;
    this.cwd = cwd;
    this.base = base;
  }

  async line(at: number, entry: Record<string, unknown>): Promise<string> {
    const uuid = `${this.session}-${this.path.length}-${++this.count}`;
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, `${JSON.stringify({ uuid, timestamp: new Date(this.base + at * 1000).toISOString(), cwd: this.cwd, sessionId: this.session, version: "2.1.0", gitBranch: "main", ...entry })}\n`);
    return uuid;
  }

  prompt = (at: number, text: string) => this.line(at, { type: "user", promptSource: "sdk", message: { role: "user", content: [{ type: "text", text }] } });

  say = (at: number, id: string, blocks: unknown[], stop = "tool_use", usage = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 40 }) =>
    this.line(at, { type: "assistant", message: { id, model: "claude-opus-5-6", role: "assistant", content: blocks, stop_reason: stop, usage } });

  result = (at: number, toolUseId: string, content: string, extra: Record<string, unknown> = {}, isError = false) =>
    this.line(at, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: isError }] }, ...extra });

  /** A shell command and its result. */
  async bash(at: number, id: string, command: string, output: string, isError = false) {
    await this.say(at, `msg_${id}`, [{ type: "tool_use", id, name: "Bash", input: { command } }]);
    await this.result(at + 1, id, output, {}, isError);
  }

  async write(at: number, id: string, path: string, content: string) {
    await this.say(at, `msg_${id}`, [{ type: "tool_use", id, name: "Write", input: { file_path: path, content } }]);
    await this.result(at + 1, id, "File created successfully", { toolUseResult: { type: "create", filePath: path, content, structuredPatch: [] } });
  }

  meta = (value: Record<string, unknown>) => writeFile(this.path.replace(/\.jsonl$/, ".meta.json"), JSON.stringify(value));
}

export function ingesterFor(store: Store, config: string, folder: string): Ingester {
  return new Ingester(store, [new ClaudeCodeAdapter(config)], () => [folder], () => options);
}
