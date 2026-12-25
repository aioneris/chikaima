import { realpath } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";

import * as vscode from "vscode";

import type { FileHistoryEntry } from "../core/search.ts";
import type { Store } from "../core/store.ts";
import { createPage } from "./page.ts";

type Message = { type: "ready" } | { type: "open"; runId: string; id: string };

export class FileHistoryPanels implements vscode.Disposable {
  private readonly panels = new Map<string, vscode.WebviewPanel>();
  private timer: NodeJS.Timeout | undefined;
  private readonly store: Store;
  private readonly extensionUri: vscode.Uri;
  private readonly repositories: () => Promise<string[]>;
  private readonly openRun: (runId: string, id: string) => void;

  constructor(store: Store, extensionUri: vscode.Uri, repositories: () => Promise<string[]>, openRun: (runId: string, id: string) => void) {
    this.store = store;
    this.extensionUri = extensionUri;
    this.repositories = repositories;
    this.openRun = openRun;
  }

  open(path: string): void {
    const existing = this.panels.get(path);
    if (existing) return existing.reveal();
    const panel = createPage(this.extensionUri, { viewType: "chikaima.file", title: `Agent History: ${basename(path)}`, script: "file", body: `<main id="file"></main>` });
    this.panels.set(path, panel);
    panel.onDidDispose(() => this.panels.delete(path));
    panel.webview.onDidReceiveMessage((message: Message) => {
      if (message.type === "open") this.openRun(message.runId, message.id);
      else void this.send(path);
    });
  }

  /** Redraws open pages, at most once a second. */
  refresh(): void {
    if (this.panels.size === 0) return;
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      for (const path of this.panels.keys()) void this.send(path);
    }, 1_000);
  }

  private async send(path: string): Promise<void> {
    const entries = await this.entries(path);
    void this.panels.get(path)?.webview.postMessage({ type: "file", name: vscode.workspace.asRelativePath(path), entries });
  }

  async entries(path: string): Promise<FileHistoryEntry[]> {
    // Agents and git may name the file by its real location when the project was opened through a link. The file
    // itself may be gone, so resolve its folder.
    const real = await realpath(dirname(path)).then((folder) => join(folder, basename(path)), () => path);
    const root = (await this.repositories()).filter((entry) => real.startsWith(entry + sep)).sort((a, b) => b.length - a.length)[0];
    const repository = root ? { root, path: relative(root, real).split(sep).join("/") } : null;
    return this.store.fileHistory([...new Set([path, real])], repository);
  }

  dispose(): void {
    clearTimeout(this.timer);
    for (const panel of [...this.panels.values()]) panel.dispose();
  }
}
