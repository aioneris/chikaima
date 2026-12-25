import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { excerpt } from "../src/core/search.ts";
import { Store } from "../src/core/store.ts";
import type { EventItem } from "../src/core/types.ts";
import { FakeSession, human, ingesterFor, temporary } from "./helpers.ts";

const BASE = Date.parse("2026-01-01T00:00:00Z");
const SHA = "abcdef1234567890abcdef1234567890abcdef12";

/** Two runs: one adds greet.ts and is committed, the other works on billing. */
async function history(t: TestContext) {
  const directory = await temporary(t);
  const folder = join(directory, "app");
  const config = join(directory, "claude");
  const database = join(directory, "history.db");
  const store = new Store(database);
  store.startRecording(BASE);
  const first = new FakeSession(config, folder, "s1", BASE);
  await first.prompt(1, "Add a greeting module");
  await first.write(2, "w1", join(folder, "src/greet.ts"), "export const salutation = 'bonjour';\n");
  await first.bash(4, "b1", "npm test", "All 7 suites ok");
  await first.prompt(100, "Rename it");
  await first.write(101, "w2", join(folder, "src/greet.ts"), "x\n");
  const second = new FakeSession(config, folder, "s2", BASE + 86_400_000);
  await second.prompt(1, "Fix the invoice_total rounding\nKeep access_token handling as it is");
  await second.write(2, "w3", join(folder, "billing.ts"), "round()\n");
  await ingesterFor(store, config, folder).poll();

  const run = store.runs().find((entry) => entry.title === "Add a greeting module")!;
  const promptId = store.runView(run.id)!.prompts[0]!.id;
  const commit: EventItem = {
    type: "event", id: "ev_commit", ts: BASE + 10_000, ord: 1, kind: "commit", promptId, parentEventId: null, actor: { ...human, name: "Ada" }, source: "reported",
    summary: "Greet people", payload: { sha: SHA, root: folder, body: "", files: [{ path: "src/greet.ts", additions: 1, deletions: 0 }, { path: "greet.ts", additions: 9, deletions: 9 }], linkSource: "inferred" },
  };
  store.append(store.runInfo(run.id)!, [commit]);
  store.linkCommit({ sha: SHA, runId: run.id, promptId, eventId: "ev_commit", method: "files", source: "inferred" });
  return { store, run, folder, database, promptId };
}

const kinds = (store: Store, query: Parameters<Store["search"]>[0]) => store.search(query).hits.map((hit) => hit.kind);

test("finds words in prompts, commands, output and diffs", async (t) => {
  const { store } = await history(t);
  t.after(() => store.close());
  assert.deepEqual(kinds(store, { text: "greeting" }), ["prompt"]);
  assert.deepEqual(kinds(store, { text: "suites" }), ["command"]);
  assert.deepEqual(kinds(store, { text: "bonjour" }), ["file_change"]);
  assert.deepEqual(kinds(store, { text: "GREET add" }), ["prompt"], "all words, any order, any case, by prefix");
  assert.deepEqual(kinds(store, { text: '"greeting add"' }), [], "quoted words must be together");
  assert.deepEqual(kinds(store, { text: "invoice_total" }), ["prompt"]);
  assert.deepEqual(kinds(store, { text: "token" }), ["prompt"], "part of a snake_case name");
  assert.deepEqual(kinds(store, { text: "npm" }), ["command"], "the call and the command count once");
  assert.deepEqual(kinds(store, { text: "deletions" }), [], "field names are not content");
  assert.deepEqual(kinds(store, { text: SHA.slice(0, 8) }), ["commit"]);
  for (const text of ['"', "*", "a OR", "NEAR(", "x' --", "col:x", "-"]) assert.doesNotThrow(() => store.search({ text }), text);
  const [hit] = store.search({ text: "access" }).hits;
  assert.deepEqual(hit!.excerpt.filter((part) => part.match).map((part) => part.text), ["access"]);
});

test("filters by file, commit, actor, model and date", async (t) => {
  const { store } = await history(t);
  t.after(() => store.close());
  assert.deepEqual(kinds(store, { file: "greet" }), ["file_change", "commit", "file_change"]);
  assert.deepEqual(kinds(store, { file: "app/" }), [], "paths are relative to the project");
  assert.deepEqual(kinds(store, { file: "gree_" }), [], "LIKE wildcards are plain characters");
  assert.deepEqual(kinds(store, { commit: "abcdef1" }), ["commit"]);
  assert.deepEqual(kinds(store, { text: "suites", file: "greet.ts" }), ["command"]);
  assert.deepEqual(kinds(store, { text: "suites", file: "billing.ts" }), []);
  assert.deepEqual(kinds(store, { text: "suites", commit: "abcdef1" }), ["command"]);
  assert.deepEqual(kinds(store, { text: "round", commit: "abcdef1" }), []);

  const titles = (query: Parameters<Store["search"]>[0]) => store.search(query).hits.map((hit) => hit.promptTitle);
  assert.equal(titles({}).length, 3);
  assert.equal(titles({ model: "claude-opus-5-6" }).length, 3);
  assert.deepEqual(titles({ model: "other" }), []);
  assert.deepEqual(titles({ from: BASE + 50_000, to: BASE + 200_000 }), ["Rename it"]);
  assert.equal(titles({ actor: "Claude Code" }).length, 3, "prompts the agent worked on");
  assert.deepEqual(kinds(store, { text: "bonjour", actor: "ada" }), []);
  assert.deepEqual(store.searchChoices().models, ["claude-opus-5-6"]);

  const limited = store.search({}, 2);
  assert.deepEqual([limited.hits.length, limited.more], [2, true]);
});

test("file history gives the prompt, agent and commit of each change", async (t) => {
  const { store, folder } = await history(t);
  t.after(() => store.close());
  const entries = store.fileHistory([join(folder, "src/greet.ts")], { root: folder, path: "src/greet.ts" });
  assert.deepEqual(entries.map((entry) => [entry.promptTitle, entry.model, entry.additions, entry.commit?.sha ?? null]), [
    ["Rename it", "claude-opus-5-6", 1, null], ["Add a greeting module", "claude-opus-5-6", 1, SHA],
  ]);
  // Same name in another folder: known only from the commit.
  const other = store.fileHistory([join(folder, "greet.ts")], { root: folder, path: "greet.ts" });
  assert.deepEqual(other.map((entry) => [entry.kind, entry.additions, entry.commit?.sha]), [["commit", 9, SHA]]);
  assert.deepEqual(store.fileHistory([join(folder, "greet.ts")], { root: "/elsewhere", path: "greet.ts" }), []);
});

test("commit lookup returns the prompts behind a commit", async (t) => {
  const { store, run, promptId } = await history(t);
  t.after(() => store.close());
  assert.deepEqual(store.commitPrompts(SHA), [{ runId: run.id, promptId, eventId: "ev_commit", title: "Add a greeting module", source: "inferred" }]);
  assert.deepEqual(store.commitPrompts("0".repeat(40)), []);
});

test("deleting a run removes its words from the search index on disk", async (t) => {
  const { store, run, database } = await history(t);
  const words = async () => (await Promise.all([database, `${database}-wal`].map((path) => readFile(path).catch(() => Buffer.alloc(0))))).some((data) => data.includes("onjour"));
  assert.ok(await words());
  store.deleteRun(run.id);
  assert.ok(!(await words()));
  assert.deepEqual(kinds(store, { text: "bonjour" }), []);
  assert.deepEqual(kinds(store, { text: "invoice" }), ["prompt"], "other runs stay searchable");
  store.close();
  const db = new DatabaseSync(database);
  t.after(() => db.close());
  for (const table of ["prompts_search", "events_search"]) db.exec(`INSERT INTO ${table}(${table}) VALUES ('integrity-check')`);
});

test("history recorded by version 0.1 becomes searchable", async (t) => {
  const { store, database } = await history(t);
  store.close();
  const db = new DatabaseSync(database);
  db.exec(`DROP TRIGGER prompts_index; DROP TRIGGER prompts_unindex; DROP TRIGGER events_index; DROP TRIGGER events_unindex;
    DROP TABLE prompts_search; DROP TABLE events_search; DROP INDEX events_kind; DROP INDEX events_parent;
    DROP TABLE shared_runs; DROP TABLE removing; ALTER TABLE deleted_runs DROP COLUMN until_ts; DROP TABLE comparison_events; DROP TABLE comparison_entries; DROP TABLE comparisons; PRAGMA user_version = 1`);
  db.close();
  const upgraded = new Store(database);
  t.after(() => upgraded.close());
  assert.deepEqual(kinds(upgraded, { text: "bonjour" }), ["file_change"]);
  assert.deepEqual(kinds(upgraded, { text: "greeting" }), ["prompt"]);
});

test("excerpts are centred on the match", () => {
  const parts = excerpt(["no", `${"a ".repeat(100)}needle.ts ${"b ".repeat(200)}`], ["needle.ts"]);
  assert.ok(parts[0]!.text.startsWith("…"));
  assert.deepEqual(parts[1], { text: "needle.ts", match: true });
  assert.deepEqual(excerpt(["plain"], ["("]), [{ text: "plain", match: false }]);
});
