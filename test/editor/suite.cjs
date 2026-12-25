const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");

const project = process.env.CHIKAIMA_TEST_PROJECT;
const logs = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", project.replace(/[^A-Za-z0-9]/g, "-"));
const step = (text) => console.log(`[suite] ${text}`);
let count = 0;

function line(entry) {
  fs.mkdirSync(logs, { recursive: true });
  fs.appendFileSync(path.join(logs, "live.jsonl"), `${JSON.stringify({ uuid: `u${++count}`, timestamp: new Date().toISOString(), cwd: project, version: "2.1.0", gitBranch: "main", ...entry })}\n`);
}
const usage = { input_tokens: 12, output_tokens: 850, cache_read_input_tokens: 21000, cache_creation_input_tokens: 1400 };
const say = (content, stop_reason = "tool_use") => line({ type: "assistant", message: { id: `msg_${count}`, model: "claude-opus-5-6", content, stop_reason, usage } });
const result = (id, content, extra = {}, is_error = false) => line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error }] }, ...extra });

async function until(what, check, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

exports.run = async () => {
  const extension = vscode.extensions.getExtension("chikaima.chikaima");
  const { store, comparer, comparisons, sharing, limits, background, getAPI } = await extension.activate();
  const api = getAPI(1);
  let told = 0;
  api.onDidChangeRuns(() => told++);
  assert.equal(store.isRecording(), false, "recording must wait for consent");
  await vscode.commands.executeCommand("chikaima.startRecording");
  assert.equal(store.isRecording(), true);
  step("recording starts only when asked");

  line({ type: "user", promptSource: "sdk", message: { role: "user", content: [{ type: "text", text: "Add a greeting module and make sure the tests pass" }] } });
  say([{ type: "text", text: "I'll add the module, then run the tests." }]);
  const run = await until("the run", () => store.runs()[0]);
  await vscode.commands.executeCommand("chikaima.openRun", run);
  const events = (kind) => store.runView(run.id).events.filter((event) => event.kind === kind);
  step("a live run appears");

  const file = path.join(project, "greet.ts");
  const content = "export function greet(name: string) {\n  return `Hello, ${name}`;\n}\n";
  say([{ type: "tool_use", id: "w", name: "Write", input: { file_path: file, content } }]);
  fs.writeFileSync(file, content);
  result("w", "File created successfully", { toolUseResult: { type: "create", filePath: file, content, structuredPatch: [] } });
  say([{ type: "tool_use", id: "s", name: "Bash", input: { command: "sed -i '' s/hello/goodbye/ notes.txt" } }]);
  fs.writeFileSync(path.join(project, "notes.txt"), "goodbye\n");
  fs.mkdirSync(path.join(project, "ignored"), { recursive: true });
  fs.writeFileSync(path.join(project, "ignored", "cache"), "x");
  result("s", "");
  say([{ type: "tool_use", id: "t", name: "Bash", input: { command: "npm test" } }]);
  result("t", "Exit code 1\n1 failing: greet() returns the wrong punctuation", {}, true);

  // Keep the run active past the moment its unreported change is examined.
  await until("the unreported change", () => {
    say([{ type: "text", text: "Checking the failure." }]);
    return events("file_change").some((event) => event.source === "inferred");
  });
  const seen = events("file_change").map((event) => [path.basename(event.facts.path), event.source, event.facts.additions, event.facts.operation === "create"]);
  assert.deepEqual(seen.sort(), [["greet.ts", "reported", 3, true], ["notes.txt", "inferred", null, false]]);
  step("a change made by a shell command is noticed, and a reported one is not repeated");

  const promptFile = path.join(project, ".git", "chikaima-prompt");
  await until("the active prompt file", () => fs.existsSync(promptFile));
  assert.equal(fs.readFileSync(promptFile, "utf8").trim(), store.latestPrompt(run.id));
  execFileSync("git", ["add", "greet.ts"], { cwd: project });
  const printed = execFileSync("git", ["commit", "-m", "Add greeting module"], { cwd: project, encoding: "utf8" });
  say([{ type: "tool_use", id: "c", name: "Bash", input: { command: "git commit -m 'Add greeting module'" } }]);
  result("c", printed);
  say([{ type: "text", text: "Done. The module is in greet.ts." }], "end_turn");
  await until("the commit", () => events("commit").length === 1);
  await until("the prompt file to go away", () => !fs.existsSync(promptFile));
  step("the commit is linked");

  const document = await vscode.workspace.openTextDocument(file);
  const editor = await vscode.window.showTextDocument(document, vscode.ViewColumn.Beside);
  await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), "// reviewed\n"));
  await document.save();
  await until("the human edit", () => events("human_edit").length === 1);
  await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
  step("a person's edit is recorded");

  await vscode.commands.executeCommand("chikaima.runChecks", run);
  const checks = events("test_result").filter((event) => event.source === "reported").map((event) => [event.facts.name, event.facts.ok, event.facts.exitCode]);
  assert.deepEqual(checks, [["Unit tests", true, 0], ["Lint", false, 3]]);
  step("configured checks run and attach their results");

  const tabs = () => vscode.window.tabGroups.all.flatMap((group) => group.tabs).map((tab) => tab.label);
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  await vscode.commands.executeCommand("chikaima.findCommit", "HEAD");
  await until("the commit to open its run", () => tabs().some((label) => label.startsWith("Add a greeting")));
  await vscode.commands.executeCommand("chikaima.fileHistory", vscode.Uri.file(file));
  await until("the file history page", () => tabs().includes("Agent History: greet.ts"));
  await vscode.commands.executeCommand("chikaima.search");
  await until("the search page", () => tabs().includes("Search Agent History"));
  assert.deepEqual(store.search({ text: "punctuation" }).hits.map((hit) => hit.kind), ["command"]);
  const [written] = store.fileHistory([file], { root: project, path: "greet.ts" }).filter((entry) => entry.kind === "file_change");
  assert.equal(written.commit.subject, "Add greeting module");
  step("search, file history and commit lookup open");

  await vscode.commands.executeCommand("chikaima.compare");
  await until("the compare page", () => tabs().includes("Compare Agents"));
  const before = store.runs().length;
  const id = await comparisons.start(project, "Write the right answer", [{ adapter: "claude-code", model: "" }, { adapter: "codex", model: "gpt-chosen" }]);
  await comparer.wait(id);
  const { entries } = store.comparison(id, false);
  assert.deepEqual(entries.map((entry) => [entry.state, entry.models[0], entry.checks.length]), [["done", "claude-fake", 2], ["done", "gpt-chosen", 2]]);
  assert.equal(store.runs().length, before + 2);
  await until("the comparison page", () => tabs().some((label) => label.startsWith("Compare: Write")));
  assert.equal(fs.existsSync(path.join(project, "answer.txt")), false);
  step("two agents are compared side by side");
  const target = path.join(process.env.CLAUDE_CONFIG_DIR, "out.chikaima.json");
  await sharing.write([run.id], { format: "chikaima", detail: "full" }, target);
  const text = fs.readFileSync(target, "utf8");
  assert.equal(text.includes(project), false, "no absolute project paths");
  const same = await sharing.import(vscode.Uri.file(target), false);
  assert.deepEqual(same.unchanged, [run.id], "a run recorded here is not replaced by a file");
  const theirs = JSON.parse(text);
  theirs.sharedBy = "bea";
  theirs.runs[0].run.id = "run_from_bea";
  const rename = (value) => JSON.parse(JSON.stringify(value).replace(/"((?:pr|ev|us)_[0-9a-f]{24})"/g, '"$1_bea"'));
  theirs.runs[0] = rename(theirs.runs[0]);
  fs.writeFileSync(target, JSON.stringify(theirs));
  assert.deepEqual((await sharing.import(vscode.Uri.file(target), false)).added, ["run_from_bea"]);
  assert.equal(store.runSummary("run_from_bea").shared.by, "bea");
  assert.ok(store.fileHistory([file], null).some((entry) => entry.runId === "run_from_bea"), "shared changes appear in file history");
  await vscode.commands.executeCommand("chikaima.openRun", { id: "run_from_bea" });
  step("runs are exported and opened from a file");
  assert.equal((await api.runs()).find((entry) => entry.id === "run_from_bea").sharedBy, "bea");
  assert.ok((await api.fileHistory(file)).length > 1);
  assert.ok(told > 0);
  step("other extensions can read the history");

  // A run long enough to freeze the editor, if anything handled it in one go.
  const size = Number(process.env.CHIKAIMA_LONG_RUN ?? 6000);
  const agent = { type: "agent", name: "Claude Code", model: "m", provider: null };
  const old = Date.now() - 400 * 86_400_000;
  const long = { id: "run_long", adapter: "claude-code", sessionKey: "long", cwd: project, branch: null, agentVersion: null };
  for (let done = 0; done < size; done += 1000) {
    const prompt = `pr_long${Math.floor(done / 3000)}`;
    store.transaction(() => store.append(long, [
      { type: "prompt", id: prompt, ts: old + done, ord: 0, parentEventId: null, actor: { ...agent, type: "human", name: "ada" }, title: `Long prompt ${prompt}`, text: "x" },
      ...Array.from({ length: 1000 }, (_, index) => ({ type: "event", id: `ev_long${done + index}`, ts: old + done + index, ord: index, kind: index % 2 ? "file_change" : "response", promptId: prompt, parentEventId: null, actor: agent, source: "reported",
        summary: `Step ${done + index}`, payload: index % 2 ? { path: path.join(project, `f${index}.ts`), operation: "modify", additions: 1, deletions: 0, diff: "+some code here\n".repeat(60) } : { text: "words ".repeat(200) } })),
    ]));
    await new Promise((next) => setImmediate(next));
  }
  const slowest = async (name, work) => {
    let worst = 0, last = performance.now();
    const timer = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; }, 5);
    await work();
    clearInterval(timer);
    const pause = Math.round(Math.max(worst, performance.now() - last));
    if (process.env.CHIKAIMA_LONG_RUN) step(`longest pause: ${name} ${pause} ms`);
    assert.ok(pause < 1000, `${name} froze the editor for ${pause} ms`);
  };
  await slowest("opening", async () => { await vscode.commands.executeCommand("chikaima.openRun", { id: "run_long" }); await new Promise((next) => setTimeout(next, 1500 + size / 20)); });
  await slowest("exporting", () => sharing.write(["run_long"], { format: "chikaima", detail: "full" }, target));
  if (process.env.CHIKAIMA_PAUSE_MS) await new Promise((done) => setTimeout(done, Number(process.env.CHIKAIMA_PAUSE_MS)));

  const settings = vscode.workspace.getConfiguration("chikaima.limits");
  const count = store.runs().length;
  assert.equal(await limits.sweep(() => assert.fail("nothing to ask")), 0);
  await settings.update("maxAgeDays", 90, vscode.ConfigurationTarget.Workspace);
  let question = "";
  assert.equal(await limits.sweep(async (text) => { question = text; return false; }), 0);
  assert.match(question, /delete 1 run,/);
  assert.equal(store.runs().length, count, "nothing is deleted without agreement");
  await slowest("deleting", async () => assert.equal(await limits.sweep(async () => true), 1));
  assert.equal(store.runs().length, count - 1);
  assert.deepEqual(store.removals(), []);
  step("limits delete old runs only after asking");

  await vscode.commands.executeCommand("chikaima.pauseRecording");
  line({ type: "user", promptSource: "sdk", message: { role: "user", content: [{ type: "text", text: "While paused" }] } });
  await new Promise((done) => setTimeout(done, 2_500));
  assert.equal(store.runView(run.id).prompts.length, 1);
  step("nothing is recorded while paused");
};
