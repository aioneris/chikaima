#!/usr/bin/env node
// Stands in for both `claude -p` and `codex exec` in tests: does a small task and writes the same kind of log.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const task = readFileSync(0, "utf8");
const cwd = process.cwd();
const now = () => new Date().toISOString();
const codex = args[0] === "exec";
const model = args.includes("--model") ? args[args.indexOf("--model") + 1] : codex ? "gpt-fake" : "claude-fake";
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
if (process.env.VSCODE_PID || process.env.CLAUDECODE) throw new Error("editor environment leaked into the agent");

const file = join(cwd, "answer.txt");
const text = codex ? "wrong\n" : "right\n";
let log;
const write = (entry) => appendFileSync(log, `${JSON.stringify({ timestamp: now(), ...entry })}\n`);

if (codex) {
  const id = `0000${process.pid}-1111-7222-8333-444444444444`.slice(-36);
  const day = join(process.env.CODEX_HOME, "sessions", ...now().slice(0, 10).split("-"));
  mkdirSync(day, { recursive: true });
  log = join(day, `rollout-${id}.jsonl`);
  write({ type: "session_meta", payload: { session_id: id, id, cwd, originator: "codex_exec", cli_version: "0.180.0", source: "exec", model_provider: "openai", history_mode: "paginated" } });
  console.log(JSON.stringify({ type: "thread.started", thread_id: id }));
  write({ type: "event_msg", payload: { type: "task_started", turn_id: "t1" } });
  write({ type: "turn_context", payload: { turn_id: "t1", model } });
  write({ type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "u1", content: [{ type: "text", text: task }] } } });
} else {
  const id = args[args.indexOf("--session-id") + 1];
  const folder = join(process.env.CLAUDE_CONFIG_DIR, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(folder, { recursive: true });
  log = join(folder, `${id}.jsonl`);
  write({ type: "user", uuid: "u1", cwd, version: "2.1.0", promptSource: "sdk", message: { role: "user", content: task } });
}
if (task.includes("SLOW")) await wait(60_000);
if (task.includes("CRASH") && codex) {
  console.log(JSON.stringify({ type: "turn.failed", error: { message: "out of credits" } }));
  process.exit(1);
}
writeFileSync(file, text);
if (codex) {
  write({ type: "event_msg", payload: { type: "item_completed", item: { type: "FileChange", id: "f1", status: "completed", changes: { [file]: { type: "add", content: text } } } } });
  write({ type: "token_usage_record", payload: { response_id: "r1", model, usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, total_tokens: 1050 } } });
  write({ type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } });
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Codex did it" } }));
  console.log(JSON.stringify({ type: "turn.completed" }));
} else {
  const usage = { input_tokens: 5, output_tokens: 70, cache_read_input_tokens: 900, cache_creation_input_tokens: 10 };
  write({ type: "assistant", uuid: "a1", message: { id: "m1", model, stop_reason: "tool_use", usage, content: [{ type: "tool_use", id: "w1", name: "Write", input: { file_path: file, content: text } }] } });
  write({ type: "user", uuid: "r1", toolUseResult: { type: "create", filePath: file, content: text, structuredPatch: [] }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "w1", content: "File created successfully" }] } });
  console.log(JSON.stringify({ type: "result", is_error: false, result: "Claude did it", total_cost_usd: 0.12, permission_denials: [{}] }));
}
