import { isAbsolute, join } from "node:path";

import * as vscode from "vscode";

import { addReview, DECISIONS, type Decision } from "../core/reviews.ts";
import type { Store } from "../core/store.ts";
import { localHuman } from "../recorder.ts";
import { createPage } from "./page.ts";

type Message =
  | { type: "ready" }
  | { type: "detail"; id: string; of: "prompt" | "event" }
  | { type: "openFile"; path: string }
  | { type: "fileHistory"; path: string }
  | { type: "copy"; text: string }
  | { type: "checks" }
  | { type: "export" }
  | { type: "review"; target: string; decision: Decision }
  | { type: "comparison"; id: string };

export class TimelinePanels implements vscode.Disposable {
  private readonly panels = new Map<string, vscode.WebviewPanel>();
  private readonly pending = new Map<string, NodeJS.Timeout>();
  private readonly store: Store;
  private readonly extensionUri: vscode.Uri;
  private readonly reviewed: () => void;

  constructor(store: Store, extensionUri: vscode.Uri, reviewed: () => void) {
    this.store = store;
    this.reviewed = reviewed;
    this.extensionUri = extensionUri;
  }

  /** Shows a run, scrolled to one of its prompts or events if given. */
  open(runId: string, reveal?: string): void {
    const existing = this.panels.get(runId);
    if (existing) {
      existing.reveal();
      if (reveal) void existing.webview.postMessage({ type: "reveal", id: reveal });
      return;
    }
    const run = this.store.runSummary(runId);
    if (!run) return;
    const panel = createPage(this.extensionUri, {
      viewType: "chikaima.run", title: run.title.slice(0, 40), script: "timeline",
      body: `<header id="header"></header><main id="timeline" aria-label="Timeline"></main>`,
    });
    this.panels.set(runId, panel);
    panel.onDidDispose(() => {
      this.panels.delete(runId);
      clearTimeout(this.pending.get(runId));
      this.pending.delete(runId);
    });
    panel.webview.onDidReceiveMessage((message: Message) => {
      this.receive(runId, panel, message);
      if (message.type === "ready" && reveal) void panel.webview.postMessage({ type: "reveal", id: reveal });
    });
  }

  /** Redraws open panels, at most about twice a second during busy runs. */
  update(runIds: Set<string>): void {
    for (const runId of runIds) {
      if (!this.panels.has(runId) || this.pending.has(runId)) continue;
      this.pending.set(runId, setTimeout(() => {
        this.pending.delete(runId);
        this.send(runId);
      }, 500));
    }
  }

  close(runId: string): void {
    this.panels.get(runId)?.dispose();
  }

  private send(runId: string): void {
    const view = this.store.runView(runId);
    if (view) void this.panels.get(runId)?.webview.postMessage({ type: "run", view, comparisonId: this.store.comparisonOfRun(runId), cwd: this.store.runInfo(runId)?.cwd ?? null, me: localHuman().name });
  }

  private receive(runId: string, panel: vscode.WebviewPanel, message: Message): void {
    switch (message.type) {
      case "ready":
        return this.send(runId);
      case "detail": {
        const payload = message.of === "prompt" ? { text: this.store.promptText(runId, message.id) } : this.store.eventPayload(runId, message.id);
        void panel.webview.postMessage({ type: "detail", id: message.id, payload });
        return;
      }
      case "openFile":
      case "fileHistory": {
        const cwd = this.store.runInfo(runId)?.cwd ?? "";
        const path = isAbsolute(message.path) ? message.path : join(cwd, message.path);
        // A shared file could name any path, including one on a network. Only follow it into this project.
        if (this.store.sharedInfo(runId) && !vscode.workspace.getWorkspaceFolder(vscode.Uri.file(path))) {
          return void vscode.window.showInformationMessage(`${message.path} is not in this project.`);
        }
        if (message.type === "fileHistory") return void vscode.commands.executeCommand("chikaima.fileHistory", vscode.Uri.file(path));
        void vscode.window.showTextDocument(vscode.Uri.file(path), { viewColumn: vscode.ViewColumn.Beside, preview: true }).then(undefined, () =>
          vscode.window.showInformationMessage(`${message.path} can't be opened. It may have been moved or deleted since this run.`),
        );
        return;
      }
      case "copy":
        void vscode.env.clipboard.writeText(message.text);
        return;
      case "comparison":
        void vscode.commands.executeCommand("chikaima.openComparison", { id: message.id });
        return;
      case "export":
        void vscode.commands.executeCommand("chikaima.exportRuns", { id: runId });
        return;
      case "review":
        void this.review(runId, message.target, message.decision);
        return;
      case "checks":
        void vscode.commands.executeCommand("chikaima.runChecks", { id: runId });
    }
  }

  private async review(runId: string, target: string, decision: Decision): Promise<void> {
    if (!DECISIONS.includes(decision)) return;
    let text = "";
    if (decision === "rejection" || decision === "comment") {
      const answer = await vscode.window.showInputBox(decision === "comment"
        ? { title: "Comment", prompt: "Saved in the run's history. Comments can't be edited later.", validateInput: (value) => (value.trim() ? null : "Write something first.") }
        : { title: "Reject", prompt: "What is wrong? Optional. Rejecting records your decision and does not undo any change." });
      if (answer === undefined) return;
      text = answer;
    }
    try {
      addReview(this.store, runId, target, decision, text, localHuman());
      this.send(runId);
      this.reviewed();
    } catch (error) {
      void vscode.window.showErrorMessage(`Chikaima: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  dispose(): void {
    for (const panel of [...this.panels.values()]) panel.dispose();
  }
}
