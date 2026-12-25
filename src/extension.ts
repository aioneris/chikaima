import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import * as vscode from "vscode";

import type { RunsChange } from "../api/chikaima.d.ts";
import { ClaudeCodeAdapter } from "./adapters/claudeCode.ts";
import { CodexAdapter } from "./adapters/codex.ts";
import type { AgentAdapter, LogFile } from "./adapters/types.ts";
import { createExports } from "./api.ts";
import { Background } from "./core/background.ts";
import { compileRules } from "./core/classify.ts";
import { Comparer, type Check } from "./core/compare.ts";
import { recentCommits, resolveCommit } from "./core/git.ts";
import { HookError, installHook, isHookInstalled, uninstallHook } from "./core/hook.ts";
import { Store } from "./core/store.ts";
import { localHuman, Recorder } from "./recorder.ts";
import { ComparePanels } from "./ui/compare.ts";
import { ComparisonsView } from "./ui/comparisons.ts";
import { LimitKeeper } from "./ui/limits.ts";
import { FileHistoryPanels } from "./ui/fileHistory.ts";
import { describeRun, RunsView } from "./ui/runs.ts";
import { SearchPanel } from "./ui/search.ts";
import { describeImport, Sharing } from "./ui/sharing.ts";
import { registerSnapshots } from "./ui/snapshots.ts";
import { TimelinePanels } from "./ui/timeline.ts";

let shutdown: (() => Promise<void>) | undefined;

export async function activate(context: vscode.ExtensionContext) {
  const runsChanged = new vscode.EventEmitter<RunsChange>();
  context.subscriptions.push(runsChanged);
  if (!context.storageUri || !vscode.workspace.workspaceFolders?.some((folder) => folder.uri.scheme === "file")) return createExports(null, runsChanged.event);
  const log = vscode.window.createOutputChannel("Chikaima", { log: true });
  const database = join(context.storageUri.fsPath, "history.db");
  const store = new Store(database);
  const background = new Background(context.asAbsolutePath("dist/worker.cjs"), database);
  const adapters: AgentAdapter[] = [new ClaudeCodeAdapter(), new CodexAdapter()];
  const recorder: Recorder = new Recorder(store, adapters, log, () => comparer.folders());
  const comparer: Comparer = new Comparer(store, process.env.CHIKAIMA_WORKTREES ?? join(homedir(), ".chikaima", "worktrees"), () => recorder.readHistory(), () => {
    comparisonsView.refresh();
    comparisons.refresh();
  });
  const comparisonsView: ComparisonsView = new ComparisonsView(() => store.comparisons((id) => comparer.isRunning(id)));
  const comparisons: ComparePanels = new ComparePanels(store, comparer, context.extensionUri, () => pickRepository(), localHuman);
  const runsView = new RunsView(store);
  const panels = new TimelinePanels(store, context.extensionUri, () => {
    search.refresh();
    runsChanged.fire({ runIds: null });
  });
  const sharing = new Sharing(background, recorder, (context.extension.packageJSON as { version: string }).version);
  const openRun = (runId: string, id: string) => panels.open(runId, id);
  const search: SearchPanel = new SearchPanel(store, context.extensionUri, openRun);
  const files = new FileHistoryPanels(store, context.extensionUri, () => recorder.repositories(), openRun);
  const status = vscode.window.createStatusBarItem("chikaima.status", vscode.StatusBarAlignment.Right, 90);
  status.name = "Chikaima recording";
  const removed = (runIds: string[]) => {
    for (const id of runIds) panels.close(id);
    runsView.refresh();
    comparisonsView.refresh();
    comparisons.refresh();
    search.refresh();
    files.refresh();
    runsChanged.fire({ runIds });
  };
  const limits = new LimitKeeper(store, comparer, background, context.workspaceState, removed, (error) => log.error(String(error)));
  shutdown = async () => {
    limits.dispose();
    for (const pages of [panels, search, files, comparisons]) pages.dispose();
    await comparer.stopAll();
    await recorder.stop();
    await background.close();
    store.close();
  };

  const refresh = () => {
    const recording = store.isRecording();
    void vscode.commands.executeCommand("setContext", "chikaima.recording", recording);
    status.text = recording ? "$(record) Chikaima" : "$(debug-pause) Chikaima off";
    status.tooltip = recording ? "Chikaima is recording agent runs in this project. Click to pause." : "Chikaima is not recording. Click to start.";
    status.command = recording ? "chikaima.pauseRecording" : "chikaima.startRecording";
    status.show();
    runsView.refresh();
  };

  const start = async () => {
    await recorder.start();
    refresh();
  };

  const pickRun = async (run: { id: string } | undefined, placeHolder: string): Promise<string | undefined> => {
    if (run?.id) return run.id;
    const choice = await vscode.window.showQuickPick(
      store.runs().map((entry) => ({ label: entry.title, description: describeRun(entry), id: entry.id })),
      { placeHolder },
    );
    return choice?.id;
  };

  const pickRepository = async (): Promise<string | undefined> => {
    const repositories = await recorder.repositories();
    if (repositories.length === 0) void vscode.window.showInformationMessage("This folder is not a git repository yet, so there are no commits to link.");
    return repositories.length > 1 ? vscode.window.showQuickPick(repositories, { placeHolder: "Choose a repository" }) : repositories[0];
  };

  const command = (name: string, run: (...args: never[]) => unknown) =>
    vscode.commands.registerCommand(`chikaima.${name}`, async (...args) => {
      try {
        return await run(...(args as never[]));
      } catch (error) {
        log.error(error instanceof Error ? error : String(error));
        void vscode.window.showErrorMessage(`Chikaima: ${error instanceof Error ? error.message : String(error)}`);
      }
    });

  context.subscriptions.push(
    log,
    status,
    vscode.window.createTreeView("chikaima.runs", { treeDataProvider: runsView, canSelectMany: true }),
    recorder.onDidChange((runs) => {
      runsView.refresh();
      panels.update(runs);
      files.refresh();
      comparisons.refresh();
      runsChanged.fire({ runIds: [...runs] });
    }),
    command("startRecording", start),
    command("pauseRecording", async () => {
      await recorder.pause();
      refresh();
    }),
    command("openRun", async (run?: { id: string }) => {
      const id = await pickRun(run, "Choose a run to open");
      if (id) panels.open(id);
    }),
    command("deleteRun", async (run?: { id: string }) => {
      const id = await pickRun(run, "Choose a run to delete");
      const summary = id && store.runSummary(id);
      if (!summary) return;
      const comparison = store.comparisonOfRun(summary.id);
      const answer = await vscode.window.showWarningMessage(
        `Delete “${summary.title}”?`,
        { modal: true, detail: summary.shared ? "This permanently deletes your copy of this shared run, and any reviews you added to it. The original is not touched." : `This permanently deletes the run and everything recorded with it${comparison ? ", including the comparison it was part of and that comparison's saved results" : ""}. If the session continues, Chikaima will not record it again. The agent's own logs are not touched.` },
        "Delete",
      );
      if (answer !== "Delete") return;
      panels.close(summary.id);
      if (comparison) {
        comparisons.close(comparison);
        await comparer.remove(comparison);
      }
      // It disappears now. Wiping it from the disk continues in the background.
      store.beginRemoval(summary.id);
      removed([summary.id]);
      await background.run("remove");
    }),
    command("search", () => search.open()),
    command("fileHistory", async (uri?: vscode.Uri) => {
      const file = uri ?? vscode.window.activeTextEditor?.document.uri;
      if (file?.scheme === "file") return files.open(file.fsPath);
      void vscode.window.showInformationMessage("Open a file first, or right-click one in the Explorer, to see its agent history.");
    }),
    command("findCommit", async (name?: string) => {
      const sha = typeof name === "string" ? await resolveAny(await recorder.repositories(), name) : await pickCommit(store, await recorder.repositories());
      if (sha === undefined) return;
      const prompts = sha === null ? [] : store.commitPrompts(sha);
      if (prompts.length === 0) {
        return void vscode.window.showInformationMessage(sha === null ? "Git does not know that commit." : `No recorded prompt is linked to ${sha.slice(0, 8)}. It may have been made without an agent, or while recording was off.`);
      }
      const choice = prompts.length === 1 ? { prompt: prompts[0]! } : await vscode.window.showQuickPick(
        prompts.map((prompt) => ({ label: prompt.title, description: prompt.source, prompt })), { placeHolder: "Several prompts led to this commit. Choose one to open" });
      if (choice) openRun(choice.prompt.runId, choice.prompt.eventId);
    }),
    command("importSession", async () => {
      const sessions = new Map<string, { adapter: AgentAdapter; file: LogFile }>();
      // The main log of a session comes before those of its subagents.
      for (const adapter of adapters) for (const file of await adapter.discover(recorder.folders())) if (!sessions.has(file.sessionKey)) sessions.set(file.sessionKey, { adapter, file });
      const main = [...sessions.values()].sort((a, b) => b.file.mtimeMs - a.file.mtimeMs).slice(0, 100);
      if (main.length === 0) return void vscode.window.showInformationMessage("No Claude Code or Codex sessions were found for this project.");
      const choice = await vscode.window.showQuickPick(
        Promise.all(main.map(async ({ adapter, file }) => ({ label: await sessionTitle(adapter, file), description: `${adapter.displayName} · ${new Date(file.mtimeMs).toLocaleString()}`, adapter, file }))),
        { placeHolder: "Choose a past session to add to the history", matchOnDescription: true },
      );
      if (!choice) return;
      const parser = await choice.adapter.createParser(choice.file, { human: localHuman(), rules: compileRules([], []) });
      await vscode.window.withProgress({ location: { viewId: "chikaima.runs" } }, async () => {
        // A deletion that is still going on would remove what this adds.
        await background.run("remove");
        await recorder.importSession(choice.file.sessionKey, parser.run.id);
      });
      panels.reload([parser.run.id]);
      refresh();
      panels.open(parser.run.id);
    }),
    command("exportRuns", async (run?: { id: string }, selected?: Array<{ id: string }>) => {
      let chosen = selected?.length ? selected : run ? [run] : undefined;
      if (!chosen) {
        const runs = store.runs();
        if (runs.length === 0) return void vscode.window.showInformationMessage("There are no recorded runs to export yet.");
        chosen = await vscode.window.showQuickPick(runs.map((entry) => ({ label: entry.title, description: describeRun(entry), id: entry.id })), { placeHolder: "Choose the runs to export", canPickMany: true });
      }
      if (chosen?.length) await sharing.export(chosen.map((entry) => entry.id));
    }),
    command("openShared", async (uri?: vscode.Uri) => {
      const result = await sharing.import(uri);
      if (!result) return;
      const changed = [...result.added, ...result.updated, ...result.reviewed];
      refresh();
      panels.reload(changed);
      runsChanged.fire({ runIds: changed });
      search.refresh();
      files.refresh();
      void vscode.window.showInformationMessage(describeImport(result));
      const only = changed.length === 1 ? changed[0] : result.unchanged.length === 1 && changed.length === 0 ? result.unchanged[0] : undefined;
      if (only) panels.open(only);
    }),
    command("runChecks", async (run?: { id: string }) => {
      const id = await pickRun(run, "Choose the run to attach results to");
      if (id && store.sharedInfo(id)) return void vscode.window.showInformationMessage("Checks test the files in this folder, so their results can't be attached to a run that happened on someone else's computer.");
      const folder = vscode.workspace.workspaceFolders?.find((entry) => entry.uri.scheme === "file");
      if (!id || !folder) return;
      const checks = vscode.workspace.getConfiguration("chikaima", folder.uri).get<Check[]>("checks", []);
      if (checks.length === 0) {
        const answer = await vscode.window.showInformationMessage("No checks are set up. Add the commands that test and build this project.", "Open Settings");
        if (answer) await vscode.commands.executeCommand("workbench.action.openWorkspaceSettings", "chikaima.checks");
        return;
      }
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Chikaima", cancellable: true }, (progress, token) => {
        const abort = new AbortController();
        token.onCancellationRequested(() => abort.abort());
        return recorder.runChecks(id, checks, folder.uri.fsPath, abort.signal, (check) => progress.report({ message: `Running ${check.name}` }));
      });
    }),
    registerSnapshots(),
    vscode.window.createTreeView("chikaima.comparisons", { treeDataProvider: comparisonsView }),
    command("compare", () => comparisons.openHome()),
    command("openComparison", (comparison?: { id: string }) => (comparison ? comparisons.open(comparison.id) : comparisons.openHome())),
    command("deleteComparison", async (comparison?: { id: string }) => {
      if (!comparison) return comparisons.openHome();
      const answer = await vscode.window.showWarningMessage(
        "Delete this comparison?",
        { modal: true, detail: "This permanently deletes its scores, ratings and saved results. Branches you created from it, and the recorded runs, stay." },
        "Delete",
      );
      if (answer !== "Delete") return;
      comparisons.close(comparison.id);
      await comparer.remove(comparison.id);
      comparisonsView.refresh();
      comparisons.refresh();
    }),
    command("installHook", async () => {
      const root = await pickRepository();
      if (!root) return;
      if (await isHookInstalled(root)) return void vscode.window.showInformationMessage("The commit hook is already installed.");
      const answer = await vscode.window.showInformationMessage(
        "Add a commit hook to this repository?",
        { modal: true, detail: `Commits made while an agent is working get a "Prompt-Id" line in their message, so they can be matched to the exact prompt. That line is visible to anyone who can see the commit. The hook is added to this copy only, in:\n${root}` },
        "Install",
      );
      if (answer !== "Install") return;
      await installHook(root).catch((error: unknown) => {
        if (!(error instanceof HookError)) throw error;
        void vscode.window.showWarningMessage(`${error.message} Commits will still be matched by their files and time.`);
      });
    }),
    command("removeHook", async () => {
      const root = await pickRepository();
      if (root) await uninstallHook(root);
    }),
  );

  refresh();
  if (store.removals().length > 0) void background.run("remove").catch((error: unknown) => log.error(String(error)));
  void comparer.recover().then(() => comparisonsView.refresh(), (error: unknown) => log.error(String(error)));
  await vscode.commands.executeCommand("setContext", "chikaima.ready", true);
  if (!store.hasEverRecorded() && !context.workspaceState.get("asked")) {
    void vscode.window
      .showInformationMessage("Record what AI agents do in this project? The history stays on this computer.", "Start Recording", "Not Now")
      .then(async (answer) => {
        if (answer) await context.workspaceState.update("asked", true);
        if (answer === "Start Recording") await start();
      });
  }
  const exports = createExports({ store, fileHistory: (path) => files.entries(path) }, runsChanged.event);
  // The editor tests look inside. Everyone else gets only the public API.
  return context.extensionMode === vscode.ExtensionMode.Test ? { ...exports, store, recorder, comparer, comparisons, sharing, limits, background } : exports;
}

async function resolveAny(repositories: string[], name: string): Promise<string | null> {
  for (const root of repositories) {
    const sha = await resolveCommit(root, name.trim());
    if (sha) return sha;
  }
  return null;
}

/** Lists recent commits, linked ones marked, and accepts anything git understands. Undefined when cancelled, null when unknown. */
async function pickCommit(store: Store, repositories: string[]): Promise<string | null | undefined> {
  const linked = store.linkedCommits();
  const commits = (await Promise.all(repositories.map((root) => recentCommits(root, 200)))).flat().sort((a, b) => b.ts - a.ts);
  const picker = vscode.window.createQuickPick<vscode.QuickPickItem & { sha: string }>();
  picker.placeholder = "Choose a commit, or enter a SHA, tag or branch";
  picker.matchOnDescription = true;
  picker.items = commits.map(({ sha, ts, author, subject }) => ({
    label: `$(${linked.has(sha) ? "history" : "git-commit"}) ${subject}`,
    description: `${sha.slice(0, 8)} · ${author} · ${new Date(ts).toLocaleDateString()}${linked.has(sha) ? " · recorded" : ""}`,
    sha,
  }));
  return new Promise((resolve) => {
    picker.onDidAccept(() => {
      const [item] = picker.selectedItems;
      resolve(item ? item.sha : picker.value.trim() ? resolveAny(repositories, picker.value) : undefined);
      picker.hide();
    });
    picker.onDidHide(() => {
      resolve(undefined);
      picker.dispose();
    });
    picker.show();
  });
}

export async function deactivate(): Promise<void> {
  await shutdown?.();
}

async function sessionTitle(adapter: AgentAdapter, file: LogFile): Promise<string> {
  const parser = await adapter.createParser(file, { human: localHuman(), rules: compileRules([], []) });
  const handle = await open(file.path);
  try {
    // The first prompt is near the top, so there is no need to read the whole session.
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(512 * 1024), 0, 512 * 1024, 0);
    for (const line of buffer.subarray(0, bytesRead).toString("utf8").split("\n")) {
      for (const item of parser.push(line)) if (item.type === "prompt") return item.title;
    }
  } finally {
    await handle.close();
  }
  return `Session ${file.sessionKey.slice(0, 8)}`;
}
