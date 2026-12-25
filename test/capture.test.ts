import assert from "node:assert/strict";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { Store } from "../src/core/store.ts";
import { FakeSession, ingesterFor, temporary } from "./helpers.ts";

const BASE = Date.parse("2026-01-01T00:00:00Z");

async function setup(t: TestContext) {
  const directory = await temporary(t);
  const folder = join(directory, "app");
  const config = join(directory, "claude");
  const store = new Store(join(directory, "db", "history.db"));
  t.after(() => store.close());
  return { directory, folder, config, store, log: new FakeSession(config, folder, "s1", BASE), ingester: ingesterFor(store, config, folder) };
}

test("records a run from prompt to result", async (t) => {
  const { store, ingester, log, folder } = await setup(t);
  store.startRecording(BASE);
  await log.prompt(1, "Add a greeting");
  await log.say(2, "msg_1", [{ type: "thinking", thinking: "private reasoning" }]);
  await log.say(2, "msg_1", [{ type: "text", text: "On it." }]);
  await log.write(3, "t1", join(folder, "hi.ts"), "one\ntwo\n");
  await log.bash(5, "t2", "npm test", "ok");
  await log.bash(7, "t3", "npm test | tail -1", "1 failed");
  await log.bash(9, "t4", "npm run build", "Exit code 2\nboom", true);
  await log.say(11, "msg_9", [{ type: "text", text: "Done." }], "end_turn");
  await log.line(12, { type: "cost-state", totalCostUSD: 1.25 });
  await ingester.poll();

  const run = store.runs()[0]!;
  const view = store.runView(run.id)!;
  assert.equal(run.title, "Add a greeting");
  assert.equal(run.costUsd, 1.25);
  // Six messages; msg_1 spans two lines and must count once.
  assert.deepEqual([run.input, run.output, run.cacheRead, run.cacheWrite], [60, 120, 1800, 240]);
  assert.equal(view.prompts[0]!.output, 120);

  const file = view.events.find((event) => event.kind === "file_change")!;
  assert.deepEqual([file.facts.additions, file.facts.deletions, file.facts.operation, file.source], [2, 0, "create", "reported"]);
  assert.equal(store.eventPayload(run.id, file.id)!.diff, "+one\n+two");
  assert.deepEqual(view.events.filter((event) => event.kind === "test_result").map((event) => [event.facts.category, event.facts.ok, event.source]), [
    ["test", true, "inferred"], ["test", null, "inferred"], ["build", false, "inferred"],
  ]);
  const call = view.events.find((event) => event.kind === "tool_call")!;
  assert.equal(file.parentId, call.id);
  assert.ok(!JSON.stringify(view).includes("private reasoning"));
  assert.deepEqual(ingester.activePrompts(Date.now()), []);
});

test("following a live log adds only what is new, and a restart adds nothing", async (t) => {
  const { store, ingester, log, config, folder } = await setup(t);
  store.startRecording(BASE);
  await log.prompt(1, "Go");
  assert.equal((await ingester.poll()).size, 1);
  assert.equal(ingester.activePrompts(Date.now()).length, 1);
  assert.equal((await ingester.poll()).size, 0);

  // Half a line, as seen while the agent is still writing it, with a multi-byte character across the split.
  const line = Buffer.from(`${JSON.stringify({ type: "assistant", uuid: "u", timestamp: new Date(BASE + 2000).toISOString(), message: { id: "m", model: "x", content: [{ type: "text", text: "café ✓" }] } })}\n`);
  const cut = line.indexOf(Buffer.from("✓")) + 1;
  await appendFile(log.path, line.subarray(0, cut));
  await ingester.poll();
  await appendFile(log.path, line.subarray(cut));
  await ingester.poll();
  const run = store.runs()[0]!;
  assert.equal(store.runView(run.id)!.events[0]!.summary, "café ✓");

  await log.say(3, "m2", [{ type: "text", text: "more" }]);
  const restarted = ingesterFor(store, config, folder);
  await restarted.poll();
  const events = store.runView(run.id)!.events;
  assert.deepEqual(events.map((event) => event.summary), ["café ✓", "more"]);
});

test("nothing is recorded before consent or during a pause, and the gap is visible", async (t) => {
  const { store, ingester, log } = await setup(t);
  await log.prompt(1, "Before consent");
  await ingester.poll();
  assert.equal(store.runs().length, 0);

  store.startRecording(BASE + 10_000);
  await log.prompt(11, "Recorded");
  await ingester.poll();
  store.stopRecording(BASE + 20_000);
  await log.prompt(21, "Said while paused");
  await log.say(22, "m1", [{ type: "text", text: "Secret answer" }]);
  store.startRecording(BASE + 30_000);
  await log.say(31, "m2", [{ type: "text", text: "Visible answer" }]);
  await ingester.poll();

  const run = store.runs()[0]!;
  const view = store.runView(run.id)!;
  const text = JSON.stringify(view);
  assert.ok(!text.includes("Before consent") && !text.includes("Said while paused") && !text.includes("Secret answer"));
  const answer = view.events.find((event) => event.summary === "Visible answer")!;
  assert.equal(answer.promptId, null, "work for an unrecorded prompt must not be credited to another prompt");
  assert.equal(view.events.filter((event) => event.kind === "gap").length, 2);

  store.importSession("s1", run.id, BASE + 40_000);
  await ingester.reset("s1");
  await ingester.poll();
  const imported = store.runView(run.id)!;
  assert.deepEqual(imported.prompts.map((prompt) => prompt.title), ["Before consent", "Recorded", "Said while paused"]);
  assert.equal(imported.events.filter((event) => event.kind === "gap").length, 0);
});

test("subagent prompts sit under the prompt that started them", async (t) => {
  const { store, ingester, log, config, folder } = await setup(t);
  store.startRecording(BASE);
  await log.prompt(1, "Research this");
  await log.say(2, "m1", [{ type: "tool_use", id: "agent1", name: "Agent", input: { description: "look", prompt: "Look around" } }]);
  const sub = new FakeSession(config, folder, "s1", BASE, "x");
  await sub.line(3, { type: "user", isSidechain: true, message: { role: "user", content: "Look around" } });
  await sub.say(4, "m2", [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: "/a", old_string: "a\nb", new_string: "a\nc" } }]);
  await sub.result(5, "e1", "updated");
  await sub.meta({ toolUseId: "agent1", agentType: "Explore" });
  await ingester.poll();

  const view = store.runView(store.runs()[0]!.id)!;
  const [parent, child] = view.prompts;
  assert.equal(child!.parentId, parent!.id);
  assert.equal(child!.actor.type, "agent");
  assert.equal(child!.output, 20);
  const edit = view.events.find((event) => event.kind === "file_change")!;
  assert.deepEqual([edit.source, edit.facts.additions, edit.facts.deletions, edit.promptId], ["estimated", 1, 1, child!.id]);
});

test("people's actions are credited to people", async (t) => {
  const { store, ingester, log } = await setup(t);
  store.startRecording(BASE);
  await log.prompt(1, "Do it");
  await log.say(2, "m1", [{ type: "tool_use", id: "a", name: "Read", input: { file_path: "/a" } }]);
  await log.result(3, "a", "x", { permissionDecision: { decision: "accept", source: "user_temporary" } });
  await log.say(4, "m2", [{ type: "tool_use", id: "b", name: "Bash", input: { command: "npm test" } }]);
  await log.result(5, "b", "The user doesn't want to proceed", { permissionDecision: { decision: "reject", source: "user_reject" } }, true);
  await log.line(6, { type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", origin: { kind: "human" }, prompt: [{ type: "text", text: "Wait, stop" }] } });
  await log.line(7, { type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
  await log.line(8, { type: "user", isMeta: true, message: { role: "user", content: "injected context" } });
  await log.line(9, { type: "user", promptSource: "system", origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification>done</task-notification>" } });
  await ingester.poll();

  const view = store.runView(store.runs()[0]!.id)!;
  assert.deepEqual(view.prompts.map((prompt) => prompt.title), ["Do it", "Wait, stop"]);
  const byPeople = view.events.filter((event) => event.actor.type === "human").map((event) => event.kind);
  assert.deepEqual(byPeople, ["approval", "rejection", "interrupted"]);
  assert.ok(!view.events.some((event) => event.kind === "test_result"), "a rejected command never ran, so it has no test result");
});

test("secrets never reach the disk, and deleting a run removes its text", async (t) => {
  const { store, ingester, log, directory } = await setup(t);
  store.startRecording(BASE);
  const key = `ghp_${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6"}`;
  await log.prompt(1, `Use ${key} for unicornproject`);
  await log.write(2, "w", "/a/.env", `TOKEN=${key}\n`);
  await log.bash(4, "b", `curl -H "Authorization: Bearer ${key}"`, `echo ${key}`);
  await ingester.poll();

  const onDisk = async () => Buffer.concat(await Promise.all(["history.db", "history.db-wal"].map((name) => readFile(join(directory, "db", name)).catch(() => Buffer.alloc(0)))));
  assert.ok(!(await onDisk()).includes(key));
  assert.ok((await onDisk()).includes("unicornproject"));

  const run = store.runs()[0]!;
  store.deleteRun(run.id);
  assert.ok(!(await onDisk()).includes("unicornproject"));
  await log.prompt(9, "Still going");
  await ingester.poll();
  assert.equal(store.runs().length, 0, "a deleted session must not come back by itself");
});

test("history cannot be edited", async (t) => {
  const { store, ingester, log, directory } = await setup(t);
  store.startRecording(BASE);
  await log.prompt(1, "Original");
  await ingester.poll();
  const db = new DatabaseSync(join(directory, "db", "history.db"));
  t.after(() => db.close());
  assert.throws(() => db.exec("UPDATE prompts SET text = 'changed'"), /append-only/);
});

test("logs from a similarly named folder are ignored", async (t) => {
  const { store, ingester, log, config, folder } = await setup(t);
  store.startRecording(BASE);
  await log.prompt(1, "Mine");
  await new FakeSession(config, `${folder}-old`, "s2", BASE).prompt(1, "Another project");
  await new FakeSession(config, join(folder, "packages"), "s3", BASE).prompt(1, "Subfolder");
  await ingester.poll();
  assert.deepEqual(store.runs().map((run) => run.title).sort(), ["Mine", "Subfolder"]);
});
