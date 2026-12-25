import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { toOtlp } from "../src/core/otel.ts";
import { addReview } from "../src/core/reviews.ts";
import { importShared, parseShared, prepare, toFile, type Detail, type SharedFile } from "../src/core/share.ts";
import { Store } from "../src/core/store.ts";
import type { Actor } from "../src/core/types.ts";
import { FakeSession, human, ingesterFor, temporary } from "./helpers.ts";

const BASE = Date.parse("2026-01-01T00:00:00Z");
const NOW = BASE + 1_000_000;
const SHA = "abcdef1234567890abcdef1234567890abcdef12";
const bea: Actor = { ...human, name: "bea" };

async function setup(t: TestContext) {
  const home = await temporary(t);
  const root = join(home, "app");
  const config = join(home, "claude");
  const store = new Store(join(home, "history.db"));
  t.after(() => store.close());
  store.startRecording(BASE);
  const session = new FakeSession(config, root, "s1", BASE);
  await session.prompt(1, `Add a greeting to ${root}/src/greet.ts`);
  await session.write(2, "w1", join(root, "src/greet.ts"), "export const word = 'bonjour';\n");
  await session.bash(4, "b1", `cd ${root} && cat ${home}/notes`, "PRIVATE OUTPUT");
  await session.bash(6, "b2", "npm test", "Exit code 1\nbroken", true);
  await session.say(8, "m9", [{ type: "text", text: "All finished" }], "end_turn");
  const ingester = ingesterFor(store, config, root);
  await ingester.poll();
  const run = store.runs()[0]!;
  const view = () => store.runView(run.id)!;
  const promptId = view().prompts[0]!.id;
  const change = view().events.find((event) => event.kind === "file_change")!.id;
  store.append(store.runInfo(run.id)!, [{
    type: "event", id: "ev_commit", ts: BASE + 10_000, ord: 1, kind: "commit", promptId, parentEventId: null, actor: human, source: "reported",
    summary: "Greet people", payload: { sha: SHA, root, body: "", author: "Ada", files: [{ path: "src/greet.ts", additions: 1, deletions: 0 }], linkSource: "inferred", method: "files" },
  }]);
  store.linkCommit({ sha: SHA, runId: run.id, promptId, eventId: "ev_commit", method: "files", source: "inferred" });
  const share = (detail: Detail = "full", from = store, by = "ada", base = root, at = NOW) => toFile([prepare(from.exportRun(run.id)!, { detail, root: base, home })], { detail, sharedBy: by, project: "app", now: at });
  return { home, root, store, session, ingester, runId: run.id, view, promptId, change, share };
}
function colleague(t: TestContext) {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const root = "/work/copy";
  return { store, root, open: (content: string) => importShared(store, parseShared(content), root, NOW) };
}

test("a shared run reads the same on another computer", async (t) => {
  const { store, home, runId, promptId, share } = await setup(t);
  const other = colleague(t);
  const content = share();
  assert.ok(!content.includes(home), "no folder of the sender");
  assert.deepEqual(other.open(content).added, [runId]);
  const [mine, theirs] = [store.runView(runId)!, other.store.runView(runId)!];
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "startedAt", "lastAt", "promptCount", "branch"] as const) assert.deepEqual(theirs.run[key], mine.run[key], key);
  assert.deepEqual(theirs.events.map(({ id, kind, promptId, parentId, source, ts }) => [id, kind, promptId, parentId, source, ts]), mine.events.map(({ id, kind, promptId, parentId, source, ts }) => [id, kind, promptId, parentId, source, ts]));
  assert.deepEqual(theirs.run.shared, { by: "ada", exportedAt: NOW, detail: "full" });
  assert.equal(other.store.promptText(runId, promptId), "Add a greeting to src/greet.ts");
  const command = theirs.events.find((event) => event.kind === "command")!;
  assert.equal(other.store.eventPayload(runId, command.id)!.command, "cd . && cat ~/notes");
  // Paths point into the reader's own copy, so file history and commit lookup work.
  const [entry] = other.store.fileHistory([`${other.root}/src/greet.ts`], { root: other.root, path: "src/greet.ts" });
  assert.equal(entry!.commit!.sha, SHA);
  assert.equal(other.store.commitPrompts(SHA).length, 1);
  assert.equal(other.store.search({ text: "bonjour" }).hits.length, 1);
  assert.deepEqual(other.open(content), { added: [], updated: [], reviewed: [], unchanged: [runId] });
  other.store.deleteRun(runId);
  assert.equal(other.store.runs().length, 0);
  assert.deepEqual(other.open(content).added, [runId], "opening the file again brings it back");
});

test("activity only leaves out everything said or written", async (t) => {
  const { store, runId, promptId, change, share } = await setup(t);
  addReview(store, runId, promptId, "approval", "", human);
  addReview(store, runId, change, "comment", "SECRET REMARK", human);
  addReview(store, runId, change, "rejection", "WRONG WORD", human);
  const content = share("activity");
  const otel = toOtlp(parseShared(content).runs[0]!, "activity", "1");
  for (const text of ["greeting", "bonjour", "PRIVATE", "notes", "npm", "broken", "finished", "Greet people", "SECRET", "WRONG"]) {
    assert.ok(!content.includes(text), `${text} in file`);
    assert.ok(!otel.includes(text), `${text} in trace`);
  }
  const other = colleague(t);
  other.open(content);
  const view = other.store.runView(runId)!;
  assert.deepEqual([view.run.title, view.run.output, view.prompts.length], ["Prompt 1", store.runSummary(runId)!.output, 1]);
  assert.deepEqual(view.reviews[promptId]!.map((entry) => entry.decision), ["approval"]);
  assert.equal(view.events.find((event) => event.kind === "test_result")!.facts.ok, false);

  addReview(other.store, runId, promptId, "rejection", "Mine", bea);
  assert.deepEqual(other.open(share("full")).updated, [runId], "a fuller copy replaces the outline");
  assert.equal(other.store.runView(runId)!.run.title, "Add a greeting to src/greet.ts");
  assert.deepEqual(other.store.runView(runId)!.reviews[promptId]!.map((entry) => [entry.name, entry.decision]), [["ada", "approval"], ["bea", "rejection"]]);
  assert.deepEqual(other.open(content).unchanged, [runId], "an outline never replaces the full copy");
});

test("a colleague's review comes back, and nothing else can change the original", async (t) => {
  const { store, runId, promptId, change, view, share } = await setup(t);
  addReview(store, runId, promptId, "approval", "", human);
  const other = colleague(t);
  other.open(share());
  addReview(other.store, runId, change, "rejection", "Use hello", bea);
  addReview(other.store, runId, promptId, "comment", "Nearly there", bea);
  const file = JSON.parse(share("full", other.store, "bea", other.root)) as SharedFile;
  const extra = structuredClone(file.runs[0]!.events.find((event) => event.kind === "response")!);
  file.runs[0]!.events.push({ ...extra, id: "ev_forged", summary: "Forged" });
  file.runs[0]!.events.push({ ...extra, id: "ev_fake_withdrawal", kind: "withdrawal", actor: human, ts: NOW * 2, payload: { review: true, target: promptId } });
  file.runs[0]!.events.push({ ...extra, id: "ev_nowhere", kind: "approval", actor: bea, payload: { review: true, target: "ev_unknown" } });
  const before = view().events.length;
  const { lastAt } = view().run;
  assert.deepEqual(importShared(store, parseShared(JSON.stringify(file)), null, NOW).reviewed, [runId]);
  const after = view();
  assert.equal(after.events.length, before + 3, "two reviews and the withdrawal, not the forged reply");
  assert.deepEqual(after.reviews[change]!.map(({ name, decision, via }) => [name, decision, via]), [["bea", "rejection", "bea"]]);
  assert.deepEqual(after.reviews[promptId]!.map(({ name, decision, via }) => [name, decision, via]), [["ada", "approval", null]], "a file cannot withdraw a decision made here");
  assert.equal(after.run.shared, null);
  assert.equal(after.run.lastAt, lastAt, "a review is not activity");
});

test("decisions can be replaced and withdrawn, and later changes are pointed out", async (t) => {
  const { store, session, ingester, root, runId, promptId, change, view } = await setup(t);
  addReview(store, runId, promptId, "rejection", "No", human);
  addReview(store, runId, promptId, "approval", "", human);
  addReview(store, runId, change, "approval", "", human);
  assert.deepEqual(view().reviews[promptId]!.map(({ decision, outdated }) => [decision, outdated]), [["approval", false]]);
  await session.write((Date.now() - BASE) / 1000 + 60, "w2", join(root, "src/greet.ts"), "changed\n");
  await ingester.poll();
  assert.equal(view().reviews[promptId]![0]!.outdated, true);
  assert.equal(view().reviews[change]![0]!.outdated, false, "one recorded change stays the same");
  addReview(store, runId, promptId, "withdrawal", "", human);
  assert.equal(view().reviews[promptId], undefined);
  assert.equal(view().events.filter((event) => event.facts.review).length, 4, "every decision stays in the history");
  assert.throws(() => addReview(store, runId, "ev_nothing", "approval", "", human));
});

test("shared runs are not evidence about work done here", async (t) => {
  const { share, runId } = await setup(t);
  const other = colleague(t);
  other.open(share());
  assert.deepEqual(other.store.fileChangesBetween(0, NOW), []);
  assert.deepEqual(other.store.commandsBetween(0, NOW), []);
  assert.deepEqual(other.store.promptsActiveAt(BASE + 5_000, 1_000), []);
  assert.equal(other.store.isElsewhere(runId), true);
});

test("damaged and hostile files are refused or made harmless", async (t) => {
  const { share, runId } = await setup(t);
  const other = colleague(t);
  const good = share();
  const change = (edit: (file: any) => void) => {
    const file = JSON.parse(good);
    edit(file);
    return JSON.stringify(file);
  };
  const bad: Array<string | ((file: any) => void)> = [
    "", "[]", "{}", "null", good.slice(0, 500), (file) => (file.version = 2), (file) => (file.runs = {}), (file) => (file.runs[0].events[0].kind = "x"), (file) => (file.runs[0].events[0].ts = "1"),
    (file) => (file.runs[0].events[0].ts = 1e17), (file) => (file.runs[0].run.id = "../x"), (file) => (file.runs[0].events.find((event: any) => event.kind === "commit").payload.sha = {}),
    (file) => (file.runs[0].events.find((event: any) => event.kind === "file_change").payload.diff = { split: 1 }), (file) => (file.runs[0].usage[0].inputTokens = -1), (file) => (file.runs[0].events[0].actor = null),
  ];
  for (const entry of bad) assert.throws(() => other.open(typeof entry === "string" ? entry : change(entry)), { name: "Error" }, String(entry));
  assert.equal(other.store.runs().length, 0);

  other.open(change((file) => {
    const events = file.runs[0].events;
    const [one] = events.filter((event: any) => event.kind === "file_change");
    one.payload.path = one.summary = "../../etc/passwd";
    events.push({ ...one, id: "ev_key", kind: "response", payload: { text: "key AKIAABCDEFGHIJKLMNOP" } });
    file.runs[0].prompts[0].parentId = file.runs[0].prompts[0].id;
  }));
  const view = other.store.runView(runId)!;
  assert.equal(view.events.find((event) => event.kind === "file_change")!.facts.path, "../../etc/passwd", "kept as text, not turned into a path here");
  assert.equal(view.prompts[0]!.parentId, null);
  assert.match(String(other.store.eventPayload(runId, "ev_key")!.text), /REDACTED/);
});

test("shortened text is not shortened again", async (t) => {
  const { store, session, ingester, runId, share } = await setup(t);
  await session.say(20, "long", [{ type: "text", text: "x".repeat(30_000) }], "end_turn");
  await ingester.poll();
  const long = store.runView(runId)!.events.findLast((event) => event.kind === "response")!;
  const other = colleague(t);
  other.open(share());
  assert.equal(other.store.eventPayload(runId, long.id)!.text, store.eventPayload(runId, long.id)!.text);
});

test("a neighbouring folder's name is not cut", async (t) => {
  const { store, root, home, runId } = await setup(t);
  const run = store.exportRun(runId)!;
  run.prompts[0]!.text = `${root} ${root}/a ${root}-old/b ${home}x`;
  assert.equal(prepare(run, { detail: "full", root, home }).prompts[0]!.text, `. a ~/app-old/b ${home}x`);
});

test("exports OpenTelemetry traces with the GenAI names", async (t) => {
  const { store, home, root, runId, promptId } = await setup(t);
  addReview(store, runId, promptId, "approval", "", human);
  const run = prepare(store.exportRun(runId)!, { detail: "full", root, home });
  const line = toOtlp(run, "full", "0.4.0");
  assert.equal(line, toOtlp(run, "full", "0.4.0"), "the same run gives the same ids");
  assert.equal(line.trim().split("\n").length, 1);
  const [{ resource, scopeSpans }] = JSON.parse(line).resourceSpans;
  const { spans } = scopeSpans[0];
  const read = (holder: any, key: string) => { const value = holder.attributes.find((entry: any) => entry.key === key)?.value; return value && Object.values(value)[0]; };
  assert.equal(read(resource, "service.name"), "claude-code");
  const [root_] = spans.filter((span: any) => !span.parentSpanId);
  assert.equal(root_.name, "invoke_agent Claude Code");
  assert.deepEqual([...new Set(spans.map((span: any) => span.name))], ["invoke_agent Claude Code", "execute_tool Write", "execute_tool Bash", "chat"]);
  for (const span of spans) {
    assert.match(span.traceId, /^[0-9a-f]{32}$/);
    assert.match(span.spanId, /^[0-9a-f]{16}$/);
    assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano));
    if (span !== root_) assert.ok(spans.some((parent: any) => parent.spanId === span.parentSpanId && parent.traceId === span.traceId));
  }
  const chat = spans.find((span: any) => span.name === "chat");
  assert.deepEqual([chat.kind, read(chat, "gen_ai.provider.name"), read(chat, "gen_ai.usage.input_tokens"), read(chat, "gen_ai.usage.cache_read.input_tokens"), read(chat, "gen_ai.usage.output_tokens")], [3, "anthropic", "350", "300", "20"]);
  const failed = spans.filter((span: any) => span.status?.code === 2);
  assert.deepEqual(failed.map((span: any) => [span.name, read(span, "error.type")]), [["execute_tool Bash", "_OTHER"]]);
  assert.deepEqual(failed[0].events.map((event: any) => event.name), ["chikaima.command", "chikaima.test_result"]);
  assert.deepEqual(root_.events.map((event: any) => event.name), ["chikaima.commit", "chikaima.approval"]);
  assert.equal(root_.endTimeUnixNano, `${BASE + 10_000}000000`, "a later review does not lengthen the work");
});
