import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";

import { ClaudeCodeAdapter } from "../src/adapters/claudeCode.ts";
import { CodexAdapter } from "../src/adapters/codex.ts";
import { HEADLESS } from "../src/adapters/headless.ts";
import { CommitLinker } from "../src/core/commits.ts";
import { Comparer, type ComparisonOptions } from "../src/core/compare.ts";
import { trends } from "../src/core/comparisons.ts";
import { git } from "../src/core/git.ts";
import { Ingester } from "../src/core/ingest.ts";
import { Store } from "../src/core/store.ts";
import { human, options, temporary } from "./helpers.ts";

const executable = resolve(import.meta.dirname, "fixtures/fake-agent.mjs");

async function setup(t: TestContext) {
  const directory = await temporary(t);
  const root = join(directory, "app");
  const worktrees = join(directory, "worktrees");
  await mkdir(root);
  await git(root, ["init", "-q", "-b", "main"]);
  for (const [key, value] of [["user.name", "Ada"], ["user.email", "ada@example.com"], ["commit.gpgsign", "false"]]) await git(root, ["config", key!, value!]);
  await writeFile(join(root, "README"), "hi\n");
  await writeFile(join(root, ".gitignore"), "deps\n");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-q", "-m", "Start"]);
  const base = (await git(root, ["rev-parse", "HEAD"])).trim();
  // The agents read these. Tests in this file run one after another.
  process.env.CLAUDE_CONFIG_DIR = join(directory, "claude");
  process.env.CODEX_HOME = join(directory, "codex");
  process.env.CLAUDECODE = "1";
  t.after(() => ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "CLAUDECODE"].forEach((name) => delete process.env[name]));

  const store = new Store(":memory:");
  t.after(() => store.close());
  const ingester: Ingester = new Ingester(store, [new ClaudeCodeAdapter(), new CodexAdapter()], () => [root, ...comparer.folders()], () => options);
  const comparer: Comparer = new Comparer(store, worktrees, () => ingester.drain(), () => undefined);
  const start = (extra: Partial<ComparisonOptions> = {}) =>
    comparer.start({ root, base, task: "Write the right answer", contestants: HEADLESS.map((agent) => ({ agent, executable, model: null })), setup: null, checks: [], human, ...extra });
  return { root, base, worktrees, store, comparer, ingester, start };
}

test("compares two agents on real evidence and leaves the project alone", async (t) => {
  const { root, base, worktrees, store, comparer, start } = await setup(t);
  await writeFile(join(root, "README"), "uncommitted\n");
  const id = start({
    setup: "mkdir deps && echo ok > deps/lib",
    checks: [{ name: "Answer", kind: "test", command: "test -f deps/lib && grep -q right answer.txt" }, { name: "Clean start", kind: "build", command: "grep -q hi README" }],
  });
  assert.equal(comparer.isRunning(id), true);
  await comparer.wait(id);
  const view = store.comparison(id, comparer.isRunning(id))!;
  const [claude, codex] = view.entries;
  assert.deepEqual(view.entries.map((entry) => entry.state), ["done", "done"]);
  assert.deepEqual(claude!.checks.map((check) => check.ok), [true, true]);
  assert.deepEqual(codex!.checks.map((check) => [check.ok, check.exitCode]), [[false, 1], [true, 0]]);
  assert.deepEqual([claude!.models, claude!.output, claude!.costUsd, claude!.denied, claude!.message], [["claude-fake"], 70, 0.12, 1, "Claude did it"]);
  assert.deepEqual([codex!.models, codex!.input, codex!.output, codex!.costUsd, codex!.message], [["gpt-fake"], 400, 50, null, "Codex did it"]);
  assert.deepEqual(claude!.files, [{ path: "answer.txt", additions: 1, deletions: 0 }], "ignored files are not part of the result");
  assert.equal(await git(root, ["show", `${codex!.ref}:answer.txt`]), "wrong\n");

  assert.equal((await git(root, ["status", "--porcelain"])).trim(), "M README");
  assert.equal((await git(root, ["branch", "--list"])).trim(), "* main");
  assert.equal((await git(root, ["worktree", "list"])).trim().split("\n").length, 1);
  assert.deepEqual(await readdir(worktrees), []);

  // The runs are recorded although recording is off, and nothing else is.
  assert.equal(store.isRecording(), false);
  assert.equal(store.runs().length, 2);
  assert.equal(store.runView(claude!.runId!)!.events.filter((event) => event.kind === "test_result").length, 2);

  store.noteComparison(claude!.id, { kind: "rating", source: "human-entered", payload: { stars: 4, rework: "minor", note: "" } });
  const [first, second] = trends(store.comparisons(() => false));
  assert.deepEqual([first!.name, first!.checksPassed, first!.checksKnown, first!.averageStars, first!.medianLinesChanged], ["Claude Code", 2, 2, 4, 1]);
  assert.deepEqual([second!.model, second!.checksPassed, second!.averageStars], ["gpt-fake", 1, null]);

  // Taking a result into the project links the commit to the prompt that produced it.
  store.startRecording(Date.now() - 60_000);
  await git(root, ["checkout", "-q", "README"]);
  await git(root, ["merge", "-q", "--ff-only", claude!.ref!]);
  await new CommitLinker(store).link(root, Date.now());
  assert.deepEqual(store.runView(claude!.runId!)!.commits.map((link) => link.method), ["trailer"]);

  await comparer.remove(id);
  assert.equal(await git(root, ["for-each-ref", "refs/chikaima"]), "");
  assert.equal(store.comparisons(() => false).length, 0);
  assert.equal(store.runs().length, 2);
  assert.notEqual(base, "");
});

test("one agent failing does not affect the other", async (t) => {
  const { store, comparer, start } = await setup(t);
  const id = start({ task: "CRASH", checks: [{ name: "Runs", kind: "test", command: "true" }] });
  await comparer.wait(id);
  const [claude, codex] = store.comparison(id, false)!.entries;
  assert.deepEqual([claude!.state, claude!.checks.length], ["done", 1]);
  assert.deepEqual([codex!.state, codex!.error, codex!.checks.length], ["failed", "out of credits", 0]);
});

test("a failing setup command is reported, and the agent does not start", async (t) => {
  const { store, comparer, start } = await setup(t);
  const id = start({ setup: "echo no network && exit 7" });
  await comparer.wait(id);
  for (const entry of store.comparison(id, false)!.entries) {
    assert.equal(entry.state, "failed");
    assert.match(entry.error!, /exit 7.*no network/);
    assert.equal(entry.startedAt, null);
  }
});

test("stopping ends the agents and clears up", async (t) => {
  const { store, comparer, start, worktrees, root } = await setup(t);
  const id = start({ task: "SLOW" });
  while (store.comparison(id, true)!.entries.some((entry) => entry.startedAt === null)) await new Promise((done) => setTimeout(done, 20));
  const before = Date.now();
  await comparer.stop(id);
  assert.ok(Date.now() - before < 5_000);
  assert.deepEqual(store.comparison(id, false)!.entries.map((entry) => entry.state), ["cancelled", "cancelled"]);
  assert.deepEqual(await readdir(worktrees), []);
  assert.equal((await git(root, ["worktree", "list"])).trim().split("\n").length, 1);
});

test("work left behind when the editor closed is saved before clearing up", async (t) => {
  const { store, comparer, root, base, worktrees } = await setup(t);
  const [entry] = store.createComparison({ id: "cmp_x", root, base, task: "Half done", entries: [{ adapter: "codex", name: "Codex", model: null }] });
  store.noteComparison(entry!, { kind: "started", source: "reported", payload: {} });
  const folder = join(worktrees, "cmp_x", "1");
  await git(root, ["worktree", "add", "-q", "--detach", folder, base]);
  await writeFile(join(folder, "partial.txt"), "some work\n");
  await comparer.recover();
  assert.equal(existsSync(folder), false);
  const [view] = store.comparison("cmp_x", false)!.entries;
  assert.equal(view!.state, "interrupted");
  assert.equal(await git(root, ["show", `${view!.ref}:partial.txt`]), "some work\n");
});

test("runs in a comparison are not mistaken for work in the project folder", async (t) => {
  const { store, comparer, start, root } = await setup(t);
  const id = start();
  await comparer.wait(id);
  const runs = store.runs();
  assert.ok(runs.every((run) => store.isCompared(run.id)));
  assert.deepEqual(store.promptsActiveAt(runs[0]!.lastAt, 60_000), []);
  store.startRecording(Date.now() - 60_000);
  await writeFile(join(root, "answer.txt"), "by hand\n");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-q", "-m", "Unrelated"]);
  assert.equal((await new CommitLinker(store).link(root, Date.now() + 60_000)).size, 0);

  const comparison = store.comparisonOfRun(runs[0]!.id);
  assert.equal(comparison, id);
  store.deleteRun(runs[0]!.id);
  assert.equal(store.comparison(id, false), null, "deleting a run deletes the comparison that repeats its details");
  assert.ok((await readFile(join(root, "answer.txt"), "utf8")).length > 0);
});
