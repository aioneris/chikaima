import * as vscode from "vscode";

import type { HeadlessAgent } from "../adapters/headless.ts";
import { HEADLESS } from "../adapters/headless.ts";
import { findExecutable, suggestedModels } from "../agents.ts";
import type { Check, Comparer, Contestant } from "../core/compare.ts";
import { trends, type Rating } from "../core/comparisons.ts";
import { git, hasUncommittedChanges, recentCommits } from "../core/git.ts";
import type { Store } from "../core/store.ts";
import type { Actor } from "../core/types.ts";
import { createPage } from "./page.ts";
import { showChanges } from "./snapshots.ts";

type Message =
  | { type: "ready" }
  | { type: "start"; task: string; entries: Array<{ adapter: string; model: string }> }
  | { type: "open"; id: string }
  | { type: "settings"; name: "checks" | "worktreeSetup" }
  | { type: "stop" }
  | { type: "delete" }
  | { type: "openRun"; runId: string }
  | { type: "diff"; entry: string }
  | { type: "branch"; entry: string }
  | { type: "rate"; entry: string; rating: Rating };

export class ComparePanels implements vscode.Disposable {
  private home: vscode.WebviewPanel | undefined;
  private homeRoot = "";
  private readonly panels = new Map<string, vscode.WebviewPanel>();
  private timer: NodeJS.Timeout | undefined;
  private readonly store: Store;
  private readonly comparer: Comparer;
  private readonly extensionUri: vscode.Uri;
  private readonly repository: () => Promise<string | undefined>;
  private readonly human: () => Actor;

  constructor(store: Store, comparer: Comparer, extensionUri: vscode.Uri, repository: () => Promise<string | undefined>, human: () => Actor) {
    this.store = store;
    this.comparer = comparer;
    this.extensionUri = extensionUri;
    this.repository = repository;
    this.human = human;
  }

  async openHome(): Promise<void> {
    if (this.home) return this.home.reveal();
    const root = await this.repository();
    if (!root) return;
    if ((await recentCommits(root, 1)).length === 0) {
      return void vscode.window.showInformationMessage("Comparisons start from a commit, and this repository has none yet. Commit your work, then try again.");
    }
    const panel = createPage(this.extensionUri, { viewType: "chikaima.compare", title: "Compare Agents", script: "compare", body: `<main id="home"></main>` });
    this.home = panel;
    panel.onDidDispose(() => (this.home = undefined));
    panel.webview.onDidReceiveMessage((message: Message) =>
      this.guard(async () => {
        if (message.type === "ready") await this.sendHome(root);
        else if (message.type === "open") this.open(message.id);
        else if (message.type === "settings") await vscode.commands.executeCommand("workbench.action.openWorkspaceSettings", `chikaima.${message.name}`);
        else if (message.type === "start") await this.start(root, message.task, message.entries);
      }),
    );
    panel.onDidChangeViewState(() => {
      if (panel.visible) void this.guard(() => this.sendHome(root)); // Settings or the current commit may have changed.
    });
    this.homeRoot = root;
  }

  private async guard(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      void vscode.window.showErrorMessage(`Chikaima: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private settings(root: string): { checks: Check[]; setup: string | null } {
    const settings = vscode.workspace.getConfiguration("chikaima", vscode.Uri.file(root));
    return { checks: settings.get<Check[]>("checks", []), setup: settings.get<string>("worktreeSetup", "").trim() || null };
  }

  private async sendHome(root: string): Promise<void> {
    const [agents, [base], dirty] = await Promise.all([
      Promise.all(HEADLESS.map(async ({ adapter, name }) => ({ adapter, name, path: await findExecutable(adapter), models: await suggestedModels(adapter) }))),
      recentCommits(root, 1),
      hasUncommittedChanges(root),
    ]);
    const { checks, setup } = this.settings(root);
    const comparisons = this.store.comparisons((id) => this.comparer.isRunning(id));
    void this.home?.webview.postMessage({ type: "home", agents, base, dirty, checks: checks.map(({ name }) => name), setup, comparisons, trends: trends(comparisons) });
  }

  async start(root: string, task: string, entries: Array<{ adapter: string; model: string }>): Promise<string> {
    if (!task.trim()) throw new Error("Describe the task first.");
    if (entries.length < 2 || entries.length > 4) throw new Error("Choose between two and four agents.");
    const contestants = await Promise.all(entries.map(async (entry): Promise<Contestant> => {
      const agent: HeadlessAgent | undefined = HEADLESS.find(({ adapter }) => adapter === entry.adapter);
      const executable = agent && (await findExecutable(agent.adapter));
      if (!agent || !executable) throw new Error(`${agent?.name ?? entry.adapter} was not found on this computer. Install it, or set its path in the Chikaima settings.`);
      return { agent, executable, model: entry.model.trim() || null };
    }));
    const base = (await git(root, ["rev-parse", "HEAD"])).trim();
    const id = this.comparer.start({ root, base, task: task.trim(), contestants, ...this.settings(root), human: this.human() });
    this.open(id);
    return id;
  }

  open(id: string): void {
    const existing = this.panels.get(id);
    if (existing) return existing.reveal();
    const comparison = this.store.comparison(id, this.comparer.isRunning(id));
    if (!comparison) return;
    const panel = createPage(this.extensionUri, { viewType: "chikaima.comparison", title: `Compare: ${comparison.task.replace(/\s+/g, " ").slice(0, 32)}`, script: "compare", body: `<main id="comparison"></main>` });
    this.panels.set(id, panel);
    panel.onDidDispose(() => this.panels.delete(id));
    panel.webview.onDidReceiveMessage((message: Message) => this.guard(() => this.receive(id, message)));
  }

  private async receive(id: string, message: Message): Promise<void> {
    const comparison = this.store.comparison(id, this.comparer.isRunning(id));
    if (!comparison) return;
    const entry = "entry" in message ? comparison.entries.find((candidate) => candidate.id === message.entry) : undefined;
    switch (message.type) {
      case "ready":
        return this.send(id);
      case "stop":
        return this.comparer.stop(id);
      case "delete":
        return void (await vscode.commands.executeCommand("chikaima.deleteComparison", { id }));
      case "openRun":
        return void (await vscode.commands.executeCommand("chikaima.openRun", { id: message.runId }));
      case "rate":
        if (!entry) return;
        this.store.noteComparison(entry.id, { kind: "rating", source: "human-entered", payload: { ...message.rating, by: this.human().name } });
        return this.refresh();
      case "diff":
        if (entry?.ref) await showChanges(comparison.root, comparison.base, entry.ref, `${entry.name}: changes`, (entry.files ?? []).map((file) => file.path));
        return;
      case "branch": {
        if (!entry?.ref) return;
        const name = await vscode.window.showInputBox({
          prompt: `Create a branch with ${entry.name}'s result. Your current branch and files stay as they are.`,
          value: `compare/${entry.name.toLowerCase().replaceAll(" ", "-")}-${id.slice(4, 10)}`,
          validateInput: (value) => git(comparison.root, ["check-ref-format", "--branch", value]).then(() => undefined, () => "Git does not allow this branch name."),
        });
        if (!name) return;
        await git(comparison.root, ["branch", "--", name, entry.ref]);
        void vscode.window.showInformationMessage(`Created branch ${name}.`);
      }
    }
  }

  private send(id: string): void {
    const comparison = this.store.comparison(id, this.comparer.isRunning(id));
    if (comparison) void this.panels.get(id)?.webview.postMessage({ type: "comparison", comparison });
  }

  /** Redraws open pages, at most about twice a second. */
  refresh(): void {
    if (!this.home && this.panels.size === 0) return;
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      for (const id of this.panels.keys()) this.send(id);
      if (this.home?.visible) void this.guard(() => this.sendHome(this.homeRoot));
    }, 400);
  }

  close(id: string): void {
    this.panels.get(id)?.dispose();
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.home?.dispose();
    for (const panel of [...this.panels.values()]) panel.dispose();
  }
}
