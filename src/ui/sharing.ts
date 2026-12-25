import { readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";

import * as vscode from "vscode";

import { toOtlp } from "../core/otel.ts";
import { importShared, parseShared, prepare, ShareError, toFile, type Detail, type ImportResult } from "../core/share.ts";
import type { Store } from "../core/store.ts";
import { localHuman } from "../recorder.ts";

const MAX_FILE_BYTES = 200 * 1024 * 1024;

export interface ExportChoice {
  format: "chikaima" | "otel";
  detail: Detail;
}

const count = (amount: number, word: string) => `${amount} ${word}${amount === 1 ? "" : "s"}`;

/** Files are the only way runs leave this computer, and only when someone asks. */
export class Sharing {
  private readonly store: Store;
  private readonly repositories: () => Promise<string[]>;
  private readonly version: string;

  constructor(store: Store, repositories: () => Promise<string[]>, version: string) {
    this.store = store;
    this.repositories = repositories;
    this.version = version;
  }

  private folder(): string {
    return vscode.workspace.workspaceFolders!.find((entry) => entry.uri.scheme === "file")!.uri.fsPath;
  }

  async export(runIds: string[]): Promise<void> {
    const everything = "Includes prompts, replies, code changes, commands and output. Known kinds of secrets are removed, but check before sending.";
    const outline = "Tokens, times, file names, commits, check results and approvals. No prompts, replies, code, commands or output.";
    const choice = await vscode.window.showQuickPick<vscode.QuickPickItem & { choice?: ExportChoice }>([
      { label: "For someone with Chikaima (JSON)", kind: vscode.QuickPickItemKind.Separator },
      { label: "$(file) Everything", detail: everything, choice: { format: "chikaima", detail: "full" } },
      { label: "$(file) Activity only", detail: outline, choice: { format: "chikaima", detail: "activity" } },
      { label: "For an observability tool (OpenTelemetry)", kind: vscode.QuickPickItemKind.Separator },
      { label: "$(pulse) Activity only", detail: outline, choice: { format: "otel", detail: "activity" } },
      { label: "$(pulse) Everything", detail: everything, choice: { format: "otel", detail: "full" } },
    ], { placeHolder: `What should the file contain? (${count(runIds.length, "run")})` });
    const chosen = choice?.choice;
    if (!chosen) return;
    const extension = chosen.format === "chikaima" ? "chikaima.json" : "otel.jsonl";
    const target = await vscode.window.showSaveDialog({
      title: "Export Runs", saveLabel: "Export", defaultUri: vscode.Uri.file(join(homedir(), `${basename(this.folder())}-${new Date().toISOString().slice(0, 10)}.${extension}`)),
      filters: chosen.format === "chikaima" ? { "Chikaima runs": ["json"] } : { "OpenTelemetry traces": ["jsonl"] },
    });
    if (!target) return;
    await this.write(runIds, chosen, target.fsPath);
    const answer = await vscode.window.showInformationMessage(`Exported ${count(runIds.length, "run")} to ${basename(target.fsPath)}.`, "Show File");
    if (answer) await vscode.commands.executeCommand("revealFileInOS", target);
  }

  async write(runIds: string[], { format, detail }: ExportChoice, path: string): Promise<void> {
    const repositories = await this.repositories();
    const inside = (folder: string) => repositories.filter((root) => folder === root || folder.startsWith(root + sep)).sort((a, b) => b.length - a.length)[0] ?? null;
    const runs = runIds.flatMap((id) => {
      const exported = this.store.exportRun(id);
      return exported ? [prepare(exported, { detail, root: exported.run.folder && inside(exported.run.folder), home: homedir() })] : [];
    });
    const content = format === "otel"
      ? runs.map((run) => toOtlp(run, detail, this.version)).join("")
      : toFile(runs, { detail, sharedBy: localHuman().name, project: basename(this.folder()), now: Date.now() });
    await writeFile(path, content);
  }

  /** Null when cancelled. */
  async import(uri?: vscode.Uri, confirm = true): Promise<ImportResult | null> {
    const source = uri ?? (await vscode.window.showOpenDialog({ title: "Open Shared Runs", openLabel: "Open", filters: { "Chikaima runs": ["json"] } }))?.[0];
    if (!source) return null;
    if ((await stat(source.fsPath)).size > MAX_FILE_BYTES) throw new ShareError("This file is too large to open. Ask for fewer runs at a time.");
    const file = parseShared(await readFile(source.fsPath, "utf8"));
    if (confirm) {
      const titles = file.runs.slice(0, 5).map((run) => `• ${(run.prompts.find((prompt) => !prompt.parentId)?.title ?? "(prompt not recorded)").slice(0, 80)}`);
      if (file.runs.length > titles.length) titles.push(`and ${file.runs.length - titles.length} more`);
      const answer = await vscode.window.showInformationMessage(`Add ${count(file.runs.length, "run")} shared by ${file.sharedBy}?`, {
        modal: true,
        detail: `From the project “${file.project ?? "unknown"}”, exported ${new Date(file.exportedAt).toLocaleString()}.\n\n${titles.join("\n")}\n\nThey are added to this project's history and marked as shared. Chikaima can't check who made the file or whether it was edited.`,
      }, "Add");
      if (answer !== "Add") return null;
    }
    const [root] = await this.repositories();
    return importShared(this.store, file, root ?? this.folder(), Date.now());
  }
}

export function describeImport({ added, updated, reviewed, unchanged }: ImportResult): string {
  const parts = [added.length && `${count(added.length, "run")} added`, updated.length && `${count(updated.length, "run")} updated`, reviewed.length && `reviews added to ${count(reviewed.length, "run")}`, unchanged.length && `${count(unchanged.length, "run")} already up to date`];
  const text = parts.filter(Boolean).join(", ") || "The file contains no runs";
  return `${text[0]!.toUpperCase()}${text.slice(1)}.`;
}
