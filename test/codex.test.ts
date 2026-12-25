import assert from "node:assert/strict";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { CodexAdapter, commandsIn } from "../src/adapters/codex.ts";
import { Ingester } from "../src/core/ingest.ts";
import { Store } from "../src/core/store.ts";
import { options, temporary } from "./helpers.ts";

const BASE = Date.parse("2026-01-02T00:00:00Z");

async function setup(t: TestContext) {
  const home = await temporary(t);
  const store = new Store(":memory:");
  t.after(() => store.close());
  store.startRecording(BASE);
  const log = (name: string) => async (at: number, type: string, payload: unknown) => {
    const path = join(home, "sessions/2026/01/02", `rollout-${name}.jsonl`);
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${JSON.stringify({ timestamp: new Date(BASE + at * 1000).toISOString(), type, payload })}\n`);
  };
  return { store, log, ingester: new Ingester(store, [new CodexAdapter(home)], () => ["/work/app"], () => options) };
}
const item = (value: unknown) => ({ type: "item_completed", item: value });
const meta = { id: "s1", session_id: "s1", cwd: "/work/app", cli_version: "0.180.0", source: "vscode", model_provider: "openai", history_mode: "paginated", git: { branch: "main" } };

test("records a Codex turn", async (t) => {
  const { store, log, ingester } = await setup(t);
  const main = log("s1");
  await main(0, "session_meta", meta);
  await main(1, "event_msg", { type: "task_started", turn_id: "t1" });
  await main(1, "turn_context", { model: "gpt-x" });
  await main(1, "response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>…" }] });
  await main(1, "event_msg", item({ type: "UserMessage", id: "u1", content: [{ type: "text", text: "Fix the parser" }] }));
  await main(2, "response_item", { type: "custom_tool_call", call_id: "c1", name: "exec", input: 'text(await tools.exec_command({cmd:"npm test"}))' });
  await main(3, "response_item", { type: "custom_tool_call_output", call_id: "c1", output: [{ type: "input_text", text: "Script completed" }, { type: "input_text", text: '{"exit_code":1,"output":"2 failed"}' }] });
  await main(4, "response_item", { type: "custom_tool_call", call_id: "c2", name: "exec", input: "text(await tools.apply_patch(`SECRET PATCH`))" });
  await main(4, "event_msg", item({ type: "FileChange", id: "f1", status: "completed", changes: {
    "/work/app/a.ts": { type: "update", unified_diff: "@@ -1,2 +1,2 @@\n same\n-old\n+new\n", move_path: null },
    "/work/app/b.ts": { type: "delete", content: "x\ny\n" },
  } }));
  await main(5, "response_item", { type: "custom_tool_call_output", call_id: "c2", output: "Script completed" });
  await main(5, "event_msg", item({ type: "FileChange", id: "f2", status: "failed", changes: { "/work/app/no.ts": { type: "add", content: "x" } } }));
  await main(6, "response_item", { type: "custom_tool_call", call_id: "c3", name: "exec", input: "text((await tools.exec_command({cmd:`npm test`})).output)" });
  await main(7, "response_item", { type: "custom_tool_call_output", call_id: "c3", output: "all fine" });
  await main(8, "token_usage_record", { response_id: "r1", model: "gpt-x", usage: { input_tokens: 1000, cached_input_tokens: 700, cache_write_input_tokens: 100, output_tokens: 40 } });
  await main(8, "event_msg", { type: "token_count", info: { total_token_usage: { input_tokens: 1000 }, last_token_usage: { input_tokens: 1000, output_tokens: 40 } } });
  await ingester.poll();
  assert.equal(ingester.activePrompts(Date.now()).length, 1);
  await main(9, "event_msg", item({ type: "AgentMessage", id: "a1", content: [{ type: "text", text: "Fixed." }] }));
  await main(9, "event_msg", { type: "task_complete", turn_id: "t1" });
  await ingester.poll();
  assert.equal(ingester.activePrompts(Date.now()).length, 0);

  const run = store.runs()[0]!;
  assert.deepEqual([run.adapter, run.title, run.models, run.branch, run.agentVersion], ["codex", "Fix the parser", ["gpt-x"], "main", "0.180.0"]);
  assert.deepEqual([run.input, run.cacheRead, run.cacheWrite, run.output, run.costUsd], [200, 700, 100, 40, null], "cached tokens are not counted twice");
  const view = store.runView(run.id)!;
  assert.deepEqual(view.prompts.map((prompt) => prompt.title), ["Fix the parser"]);
  const files = view.events.filter((event) => event.kind === "file_change").map((event) => [event.facts.path, event.facts.operation, event.facts.additions, event.facts.deletions]);
  assert.deepEqual(files, [["/work/app/a.ts", "modify", 1, 1], ["/work/app/b.ts", "delete", 0, 2]]);
  const commands = view.events.filter((event) => event.kind === "command").map((event) => [event.facts.ok, event.facts.exitCode]);
  assert.deepEqual(commands, [[false, 1], [null, null]], "an exit code that was not printed is unknown");
  assert.deepEqual(view.events.filter((event) => event.kind === "test_result").map((event) => event.facts.ok), [false, null]);
  assert.deepEqual(store.search({ text: "SECRET" }).hits, [], "the patch is kept only as diffs");
});

test("approval reviews sit under the prompt that caused them, without repeating the conversation", async (t) => {
  const { store, log, ingester } = await setup(t);
  const [main, review] = [log("s1"), log("g1")];
  await main(0, "session_meta", meta);
  await main(1, "event_msg", { type: "task_started", turn_id: "t1" });
  await main(1, "event_msg", item({ type: "UserMessage", id: "u1", content: [{ type: "text", text: "Deploy" }] }));
  await review(2, "session_meta", { ...meta, id: "g1", source: { subagent: { other: "guardian" } } });
  await review(2, "event_msg", { type: "task_started", turn_id: "g-turn", turn_attribution: { parent_turn_id: "t1" } });
  await review(2, "event_msg", item({ type: "UserMessage", id: "u2", content: [{ type: "text", text: "whole conversation" }] }));
  await review(3, "token_usage_record", { response_id: "r9", model: "gpt-review", usage: { input_tokens: 10, output_tokens: 1 } });
  await ingester.poll();
  assert.equal(store.runs().length, 1);
  const { run, prompts } = store.runView(store.runs()[0]!.id)!;
  assert.equal(run.title, "Deploy");
  assert.deepEqual(prompts.map((prompt) => [prompt.title, prompt.parentId, prompt.actor.type]), [["Deploy", null, "human"], ["Automatic approval review", prompts[0]!.id, "agent"]]);
  assert.equal(prompts[1]!.output, 1);
  assert.equal(store.search({ text: "conversation" }).hits.some((hit) => hit.excerpt.some((part) => part.text.includes("whole"))), false);
});

test("older sessions use other names for the same things", async (t) => {
  const { store, log, ingester } = await setup(t);
  const main = log("old");
  await main(0, "session_meta", { id: "old", cwd: "/work/app/packages/x", cli_version: "0.100.0", source: "cli" });
  await main(1, "event_msg", { type: "user_message", message: "Hello" });
  await main(2, "response_item", { type: "function_call", call_id: "c", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", "npm test"] }) });
  await main(3, "response_item", { type: "function_call_output", call_id: "c", output: "Exit code: 0\nok" });
  await main(4, "event_msg", { type: "agent_message", message: "Hi" });
  const count = { total_token_usage: { input_tokens: 5 }, last_token_usage: { input_tokens: 5, cached_input_tokens: 2, output_tokens: 1 } };
  await main(5, "event_msg", { type: "token_count", info: count });
  await main(5, "event_msg", { type: "token_count", info: count });
  await main(6, "event_msg", { type: "turn_aborted", reason: "interrupted" });
  await ingester.poll();
  const run = store.runs()[0]!;
  assert.deepEqual([run.title, run.input, run.cacheRead, run.output], ["Hello", 3, 2, 1]);
  assert.deepEqual(store.runView(run.id)!.events.map((event) => event.kind), ["tool_call", "command", "test_result", "response", "interrupted"]);
});

test("sessions from other folders are ignored", async (t) => {
  const { store, log, ingester } = await setup(t);
  await log("x")(0, "session_meta", { ...meta, cwd: "/work/app-old" });
  await log("x")(1, "event_msg", item({ type: "UserMessage", id: "u", content: [{ type: "text", text: "Other" }] }));
  await ingester.poll();
  assert.equal(store.runs().length, 0);
});

test("finds literal commands in tool scripts", () => {
  assert.deepEqual(commandsIn('text(await tools.exec_command({cmd:"echo \\"hi\\"\\nls", yield_time_ms:1}))'), ['echo "hi"\nls']);
  assert.deepEqual(commandsIn("await Promise.all([tools.exec_command({cmd:'a'}), tools.exec_command({\"cmd\": `b $HOME`})])"), ["a", "b $HOME"]);
  assert.deepEqual(commandsIn("tools.exec_command({workdir:'/x', cmd:`rm ${path}`})"), [], "a command built at run time is not guessed");
});
