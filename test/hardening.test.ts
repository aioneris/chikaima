import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { createExports } from "../src/api.ts";
import { Background } from "../src/core/background.ts";
import { expired } from "../src/core/retention.ts";
import { Store } from "../src/core/store.ts";
import { FakeSession, ingesterFor, temporary } from "./helpers.ts";

const BASE = Date.parse("2026-01-01T00:00:00Z");
const DAY = 86_400_000;
const NOW = BASE + 40 * DAY;

/** Three runs, on days 0, 20 and 39. Each has its own word. */
async function setup(t: TestContext) {
  const directory = await temporary(t);
  const folder = join(directory, "app");
  const config = join(directory, "claude");
  const database = join(directory, "history.db");
  const store = new Store(database);
  store.startRecording(BASE);
  const sessions = [["old", 0, "hippopotamus"], ["middle", 20, "rhinoceros"], ["new", 39, "crocodile"]].map(([name, day, word]) => ({ session: new FakeSession(config, folder, String(name), BASE + Number(day) * DAY), word: String(word) }));
  for (const { session, word } of sessions) {
    await session.prompt(1, `Draw a ${word}`);
    for (let index = 0; index < 5; index++) await session.write(2 + index * 2, `${word}${index}`, join(folder, `${word}.ts`), `${word}\n`.repeat(200));
    await session.say(20, `${word}-end`, [{ type: "text", text: "Done" }], "end_turn");
  }
  const ingester = ingesterFor(store, config, folder);
  await ingester.poll();
  const id = (word: string) => store.runs().find((run) => run.title.includes(word))!.id;
  const background = new Background(new URL("../src/worker.ts", import.meta.url), database);
  t.after(async () => {
    await background.close();
    store.close();
  });
  const onDisk = async (word: string) => (await Promise.all([database, `${database}-wal`].map((path) => readFile(path).catch(() => Buffer.alloc(0))))).some((data) => data.includes(word));
  return { store, folder, config, database, directory, sessions, id, background, onDisk };
}

test("limits pick whole runs, oldest first, and spare recent ones", async (t) => {
  const { store } = await setup(t);
  const titles = (maxAgeDays: number | null, maxSizeMb: number | null, now = NOW) => expired(store, { maxAgeDays, maxSizeMb }, now).runs.map((run) => run.title);
  assert.deepEqual(titles(null, null), []);
  assert.deepEqual(titles(30, null), ["Draw a hippopotamus"]);
  assert.deepEqual(titles(10, null), ["Draw a hippopotamus", "Draw a rhinoceros"]);
  assert.deepEqual(titles(0.001, 0.001, BASE + 39.5 * DAY), ["Draw a hippopotamus", "Draw a rhinoceros"], "the newest was active in the last day");
  const used = store.usedBytes() / 1e6;
  assert.deepEqual(titles(null, used * 1.01), []);
  assert.deepEqual(titles(null, used * 0.8), ["Draw a hippopotamus"]);
  assert.deepEqual(titles(null, used * 0.5), ["Draw a hippopotamus", "Draw a rhinoceros"]);
});

test("a removed run is hidden at once and then wiped from the disk", async (t) => {
  const { store, id, background, onDisk, database } = await setup(t);
  const run = id("hippopotamus");
  assert.ok(await onDisk("hippopotamus"));
  store.beginRemoval(run);
  assert.equal(store.runs().length, 2);
  assert.equal(store.runSummary(run), null);
  assert.equal(store.runView(run), null);
  assert.equal(store.exportRun(run), null);
  assert.deepEqual(store.search({ text: "hippopotamus" }).hits, []);
  assert.deepEqual(store.search({ file: "hippopotamus" }).hits, []);
  assert.deepEqual(store.fileChangesBetween(0, NOW).filter((change) => change.runId === run), []);

  // The editor closes after a few steps. The next start finishes the work.
  const steps = store.removalSteps(run);
  steps.next();
  assert.deepEqual(store.removals(), [run]);
  await background.run("remove");
  assert.deepEqual(store.removals(), []);
  assert.equal(await onDisk("hippopotamus"), false);
  assert.ok(await onDisk("rhinoceros"));
  assert.equal(store.search({ text: "rhinoceros" }).hits.length > 0, true);
  const check = new DatabaseSync(database);
  t.after(() => check.close());
  for (const table of ["prompts_search", "events_search"]) check.exec(`INSERT INTO ${table}(${table}) VALUES ('integrity-check')`);
  assert.equal(Object.values(check.prepare("PRAGMA integrity_check").get()!)[0], "ok");
});

test("a session that continues after its limit is recorded from there, and the gap shows", async (t) => {
  const { store, id, sessions, config, folder } = await setup(t);
  const run = id("hippopotamus");
  store.beginRemoval(run, store.runSummary(run)!.lastAt);
  for (const _ of store.removalSteps(run));
  const { session } = sessions[0]!;
  await session.prompt(500, "Colour it in");
  await session.say(501, "later", [{ type: "text", text: "Blue" }], "end_turn");
  // A new ingester reads the whole log again, like the editor after a restart.
  await ingesterFor(store, config, folder).poll();
  const view = store.runView(run)!;
  assert.deepEqual(view.prompts.map((prompt) => prompt.title), ["Colour it in"]);
  assert.deepEqual(view.events.map((event) => [event.kind, event.facts.reason]), [["gap", "limit"], ["response", undefined]]);

  // Deleting by hand is final.
  store.deleteRun(run);
  await session.prompt(600, "Once more");
  await ingesterFor(store, config, folder).poll();
  assert.equal(store.runView(run), null);
});

test("exports and imports on another thread", async (t) => {
  const { store, id, background, directory, folder } = await setup(t);
  const path = join(directory, "out.json");
  const options = { runIds: [id("rhinoceros")], path, format: "chikaima" as const, detail: "full" as const, sharedBy: "ada", project: "app", repositories: [folder], home: directory, version: "1" };
  assert.equal(await background.run("export", options), 1);
  assert.deepEqual(await background.run("inspect", path), { sharedBy: "ada", project: "app", exportedAt: JSON.parse(await readFile(path, "utf8")).exportedAt, titles: ["Draw a rhinoceros"] });
  const run = id("rhinoceros");
  store.deleteRun(run);
  assert.deepEqual((await background.run("import", path, folder)).added, [run]);
  assert.equal(store.runSummary(run)!.shared!.by, "ada");
  await writeFile(path, "{}");
  await assert.rejects(background.run("import", path, folder), /not a file of shared Chikaima runs/);
  await assert.rejects(background.run("inspect", join(directory, "missing")), /ENOENT/);
  await background.close();
  await assert.rejects(background.run("remove"), /shutting down/);
});

test("events can be read a page at a time", async (t) => {
  const { store, id } = await setup(t);
  const run = id("crocodile");
  const all = store.runView(run)!.events.map((event) => event.id);
  const paged: string[] = [];
  let pages = 0;
  for (let after = 0, more = true; more; pages++) {
    const page = store.runEvents(run, after, 4);
    paged.push(...page.events.map((event) => event.id));
    ({ last: after, more } = page);
  }
  assert.ok(pages > 3);
  assert.deepEqual(paged.toSorted(), all.toSorted());
});

test("the public API keeps its promised shape", async (t) => {
  const { store, id, folder } = await setup(t);
  const never = () => ({ dispose() {} });
  const exports = createExports({ store, fileHistory: async (path) => store.fileHistory([path], null) }, never);
  assert.throws(() => exports.getAPI(2 as 1), /version 2/);
  const api = exports.getAPI(1);
  const shape = (value: object) => Object.keys(value).sort().join(" ");
  // Adding a name here is fine. Removing or renaming one breaks other people's extensions: make a version 2 instead.
  assert.equal(shape(api), "fileHistory onDidChangeRuns promptsForCommit run runs search version");
  const info = "agent agentVersion branch costIsPartial costUsd id lastActivityAt models promptCount sharedBy startedAt title tokens";
  const [first] = await api.runs();
  assert.equal(shape(first!), info);
  assert.equal(shape(first!.tokens), "cacheRead cacheWrite input output");
  const run = (await api.run(id("crocodile")))!;
  assert.equal(shape(run), [...info.split(" "), "commits", "events", "prompts"].sort().join(" "));
  assert.equal(shape(run.prompts[0]!), "actor at id parentId text title tokens");
  assert.equal(shape(run.events[0]!), "actor at details id kind parentId promptId source summary");
  assert.deepEqual(run.events.map((event) => event.id), store.runView(run.id)!.events.map((event) => event.id));
  assert.match(String(run.events.find((event) => event.kind === "file_change")!.details.diff), /crocodile/);
  const [match] = await api.search({ text: "crocodile", file: undefined } as never);
  assert.equal(shape(match!), "actor at excerpt id kind model promptTitle runId runTitle source");
  const [change] = await api.fileHistory(join(folder, "crocodile.ts"));
  assert.equal(shape(change!), "actor additions at commit deletions eventId kind model promptTitle runId source");
  assert.deepEqual(await api.promptsForCommit("0".repeat(40)), []);
  assert.equal(await api.run("nothing"), undefined);
  assert.deepEqual(await createExports(null, never).getAPI(1).runs(), [], "no folder open");
});
