import * as vscode from "vscode";

import type { RunSummary, Store } from "../core/store.ts";

export const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

const AGENTS: Record<string, string> = { "claude-code": "Claude", codex: "Codex" };

export function describeRun(run: RunSummary): string {
  const parts = [AGENTS[run.adapter] ?? run.adapter, ago(run.lastAt)];
  if (run.shared) parts.unshift(`from ${run.shared.by}`);
  if (run.output !== null) parts.push(`${compact.format(run.output)} out`);
  if (run.costUsd !== null) parts.push(`$${run.costUsd.toFixed(2)}`);
  return parts.join(" · ");
}

function ago(ts: number): string {
  const minutes = Math.round((Date.now() - ts) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)}h ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export class RunsView implements vscode.TreeDataProvider<RunSummary> {
  private readonly changes = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changes.event;
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  refresh(): void {
    this.changes.fire();
  }

  getChildren(parent?: RunSummary): RunSummary[] {
    return parent ? [] : this.store.runs();
  }

  getTreeItem(run: RunSummary): vscode.TreeItem {
    const item = new vscode.TreeItem(run.title);
    item.id = run.id;
    item.description = describeRun(run);
    item.contextValue = run.shared ? "sharedRun" : "run";
    item.iconPath = new vscode.ThemeIcon(run.shared ? "organization" : "history");
    item.tooltip = [run.title, run.models.join(", ") || "Model not reported", `${run.promptCount} prompt${run.promptCount === 1 ? "" : "s"}`, new Date(run.startedAt).toLocaleString(), ...(run.shared ? [`Shared by ${run.shared.by}`] : [])].join("\n");
    item.command = { command: "chikaima.openRun", title: "Open Run", arguments: [run] };
    return item;
  }
}
