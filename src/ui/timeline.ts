import { randomBytes } from "node:crypto";
import { isAbsolute, join } from "node:path";

import * as vscode from "vscode";

import type { Store } from "../core/store.ts";

type Message =
  | { type: "ready" }
  | { type: "detail"; id: string; of: "prompt" | "event" }
  | { type: "openFile"; path: string }
  | { type: "copy"; text: string }
  | { type: "checks" };

export class TimelinePanels implements vscode.Disposable {
  private readonly panels = new Map<string, vscode.WebviewPanel>();
  private readonly pending = new Map<string, NodeJS.Timeout>();
  private readonly store: Store;
  private readonly extensionUri: vscode.Uri;

  constructor(store: Store, extensionUri: vscode.Uri) {
    this.store = store;
    this.extensionUri = extensionUri;
  }

  open(runId: string): void {
    const existing = this.panels.get(runId);
    if (existing) return existing.reveal();
    const run = this.store.runSummary(runId);
    if (!run) return;
    const media = vscode.Uri.joinPath(this.extensionUri, "media");
    const panel = vscode.window.createWebviewPanel("chikaima.run", run.title.slice(0, 40), vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [media],
      retainContextWhenHidden: true,
    });
    panel.iconPath = vscode.Uri.joinPath(media, "icon.svg");
    this.panels.set(runId, panel);
    panel.onDidDispose(() => {
      this.panels.delete(runId);
      clearTimeout(this.pending.get(runId));
      this.pending.delete(runId);
    });
    panel.webview.onDidReceiveMessage((message: Message) => this.receive(runId, panel, message));
    panel.webview.html = page(panel.webview, media);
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
    if (view) void this.panels.get(runId)?.webview.postMessage({ type: "run", view, cwd: this.store.runInfo(runId)?.cwd ?? null });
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
      case "openFile": {
        const cwd = this.store.runInfo(runId)?.cwd ?? "";
        const path = isAbsolute(message.path) ? message.path : join(cwd, message.path);
        void vscode.window.showTextDocument(vscode.Uri.file(path), { viewColumn: vscode.ViewColumn.Beside, preview: true }).then(undefined, () =>
          vscode.window.showInformationMessage(`${message.path} can't be opened. It may have been moved or deleted since this run.`),
        );
        return;
      }
      case "copy":
        void vscode.env.clipboard.writeText(message.text);
        return;
      case "checks":
        void vscode.commands.executeCommand("chikaima.runChecks", { id: runId });
    }
  }

  dispose(): void {
    for (const panel of [...this.panels.values()]) panel.dispose();
  }
}

function page(webview: vscode.Webview, media: vscode.Uri): string {
  const nonce = randomBytes(16).toString("base64");
  const uri = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, name)).toString();
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${uri("timeline.css")}">
<title>Run</title>
</head>
<body>
<header id="header"></header>
<main id="timeline" aria-label="Timeline"></main>
<script nonce="${nonce}" src="${uri("timeline.js")}"></script>
</body>
</html>`;
}
