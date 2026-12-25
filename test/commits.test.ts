import assert from "node:assert/strict";
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { CommitLinker } from "../src/core/commits.ts";
import { git, gitPath } from "../src/core/git.ts";
import { hookPath, installHook, isHookInstalled, uninstallHook, writeActivePrompt } from "../src/core/hook.ts";
import { Store } from "../src/core/store.ts";
import { FakeSession, ingesterFor, temporary } from "./helpers.ts";

async function repository(t: TestContext) {
  const directory = await temporary(t);
  const root = join(directory, "app");
  await mkdir(root);
  await git(root, ["init", "-q", "-b", "main"]);
  // Ignore this computer's own git settings, such as signing or shared hooks.
  for (const [key, value] of [["user.name", "Ada"], ["user.email", "ada@example.com"], ["commit.gpgsign", "false"]]) await git(root, ["config", key!, value!]);
  return { directory, root };
}

async function recorded(t: TestContext) {
  const { directory, root } = await repository(t);
  const config = join(directory, "claude");
  const store = new Store(":memory:");
  t.after(() => store.close());
  const base = Math.floor(Date.now() / 1000) * 1000 - 60_000;
  store.startRecording(base);
  return { root, store, base, log: new FakeSession(config, root, "s1", base), ingester: ingesterFor(store, config, root), linker: new CommitLinker(store) };
}

async function commit(root: string, file: string, message: string, at?: number): Promise<string> {
  await writeFile(join(root, file), `${message}\n`);
  await git(root, ["add", "."]);
  if (at !== undefined) process.env.GIT_COMMITTER_DATE = `${at / 1000} +0000`;
  try {
    await git(root, ["commit", "-q", "-m", message]);
  } finally {
    delete process.env.GIT_COMMITTER_DATE;
  }
  return (await git(root, ["rev-parse", "HEAD"])).trim();
}

const settled = () => Date.now() + 60_000;

test("a Prompt-Id trailer links a commit exactly", async (t) => {
  const { root, store, log, ingester, linker } = await recorded(t);
  await log.prompt(1, "First");
  await log.prompt(2, "Second");
  await ingester.poll();
  const run = store.runs()[0]!;
  const [first] = store.runView(run.id)!.prompts;
  const sha = await commit(root, "a.txt", `Add a\n\nPrompt-Id: ${first!.id}`);
  assert.deepEqual([...(await linker.link(root, Date.now()))], [run.id]);
  const view = store.runView(run.id)!;
  assert.deepEqual(view.commits, [{ sha, promptId: first!.id, method: "trailer", source: "reported" }]);
  const event = view.events.find((entry) => entry.kind === "commit")!;
  assert.deepEqual(event.facts.files, [{ path: "a.txt", additions: 3, deletions: 0 }]);
  assert.equal((await linker.link(root, settled())).size, 0);
});

test("a commit the agent ran is matched by git's output", async (t) => {
  const { root, store, log, ingester, linker, base } = await recorded(t);
  await log.prompt(1, "Commit it");
  const sha = await commit(root, "a.txt", "Add a", base + 5_000);
  await log.bash(5, "c", "git add . && git commit -m 'Add a'", `[main (root-commit) ${sha.slice(0, 7)}] Add a`);
  await ingester.poll();
  await linker.link(root, Date.now());
  const [link] = store.runView(store.runs()[0]!.id)!.commits;
  assert.deepEqual([link!.sha, link!.method, link!.source], [sha, "command-output", "inferred"]);
});

test("a later commit by a person is matched by the files each prompt changed", async (t) => {
  const { root, store, log, ingester, linker, base } = await recorded(t);
  await log.prompt(1, "Make a");
  await log.write(2, "w1", join(root, "a.txt"), "a\n");
  await log.prompt(10, "Make b");
  await log.write(11, "w2", join(root, "b.txt"), "b\n");
  await log.say(13, "end", [{ type: "text", text: "ok" }], "end_turn");
  await ingester.poll();
  await commit(root, "a.txt", "Only a", base + 40_000);
  assert.equal((await linker.link(root, base + 41_000)).size, 0, "waits for stronger evidence first");
  await linker.link(root, settled());
  const view = store.runView(store.runs()[0]!.id)!;
  assert.deepEqual(view.commits.map((link) => [link.promptId, link.method, link.source]), [[view.prompts[0]!.id, "files", "inferred"]]);
});

test("time is the last resort, and unrelated or paused commits are left out", async (t) => {
  const { root, store, log, ingester, linker, base } = await recorded(t);
  await log.prompt(1, "Work");
  await log.say(20, "m", [{ type: "text", text: "ok" }], "end_turn");
  await ingester.poll();
  const during = await commit(root, "x.txt", "During", base + 10_000);
  await commit(root, "y.txt", "Long after", base + 50_000);
  await linker.link(root, settled());
  const run = store.runs()[0]!;
  assert.deepEqual(store.runView(run.id)!.commits.map((link) => [link.sha, link.method]), [[during, "time"]]);

  store.stopRecording(base + 51_000);
  await commit(root, "z.txt", `Paused\n\nPrompt-Id: ${store.latestPrompt(run.id)}`, base + 55_000);
  await linker.link(root, settled());
  assert.equal(store.runView(run.id)!.commits.length, 1);
});

test("the hook adds a trailer only while an agent is working", async (t) => {
  const { root } = await repository(t);
  await installHook(root);
  assert.ok(await isHookInstalled(root));
  const trailer = () => git(root, ["log", "-1", "--format=%(trailers:key=Prompt-Id,valueonly)"]).then((out) => out.trim());

  await commit(root, "a", "Idle");
  assert.equal(await trailer(), "");
  await writeActivePrompt(root, "pr_123");
  await commit(root, "b", "Busy");
  assert.equal(await trailer(), "pr_123");
  assert.equal((await git(root, ["log", "-1", "--format=%s"])).trim(), "Busy");

  // An empty message is how people cancel a commit; the trailer must not rescue it.
  await writeFile(join(root, "c"), "c");
  await git(root, ["add", "."]);
  await assert.rejects(git(root, ["commit", "-m", ""]));

  // Left behind by a crash.
  const old = new Date(Date.now() - 10 * 60_000);
  await utimes(await gitPath(root, "chikaima-prompt"), old, old);
  await commit(root, "d", "Stale");
  assert.equal(await trailer(), "");
});

test("the hook handles verbose commits, whose message includes the diff", async (t) => {
  const { root } = await repository(t);
  await installHook(root);
  await writeActivePrompt(root, "pr_9");
  await writeFile(join(root, "a"), "a\n");
  await git(root, ["add", "."]);
  const editor = join(root, "..", "editor.sh");
  await writeFile(editor, '#!/bin/sh\n{ echo Subject; cat "$1"; } > "$1.new"\nmv "$1.new" "$1"\n', { mode: 0o755 });
  const previous = process.env.GIT_EDITOR;
  process.env.GIT_EDITOR = editor;
  try {
    await git(root, ["commit", "-v"]);
  } finally {
    if (previous === undefined) delete process.env.GIT_EDITOR;
    else process.env.GIT_EDITOR = previous;
  }
  assert.equal((await git(root, ["log", "-1", "--format=%B"])).trim(), "Subject\n\nPrompt-Id: pr_9");
});

test("an existing hook keeps working and is restored on removal", async (t) => {
  const { root } = await repository(t);
  const path = await hookPath(root);
  const original = "#!/bin/sh\ntouch ran\nexit 0\n";
  await mkdir(join(root, ".git", "hooks"), { recursive: true });
  await writeFile(path, original, { mode: 0o755 });
  await installHook(root);
  await writeActivePrompt(root, "pr_1");
  await commit(root, "a", "Both");
  await readFile(join(root, "ran"));
  assert.match(await git(root, ["log", "-1", "--format=%B"]), /Prompt-Id: pr_1/);
  await uninstallHook(root);
  assert.equal(await readFile(path, "utf8"), original);
});

test("shared and non-shell hooks are left alone", async (t) => {
  const { root } = await repository(t);
  const path = await hookPath(root);
  await mkdir(join(root, ".git", "hooks"), { recursive: true });
  await writeFile(path, "#!/usr/bin/env node\n");
  await assert.rejects(installHook(root), /not a shell script/);
  await git(root, ["config", "core.hooksPath", ".husky"]);
  await assert.rejects(installHook(root), /\.husky/);
});
