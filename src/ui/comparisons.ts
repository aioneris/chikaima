import * as vscode from "vscode";

import type { ComparisonView } from "../core/comparisons.ts";
import { oneLine } from "../adapters/text.ts";

export class ComparisonsView implements vscode.TreeDataProvider<ComparisonView> {
  private readonly changes = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changes.event;
  private readonly list: () => ComparisonView[];

  constructor(list: () => ComparisonView[]) {
    this.list = list;
  }

  refresh(): void {
    this.changes.fire();
  }

  getChildren(parent?: ComparisonView): ComparisonView[] {
    return parent ? [] : this.list();
  }

  getTreeItem(comparison: ComparisonView): vscode.TreeItem {
    const item = new vscode.TreeItem(oneLine(comparison.task, 80));
    item.id = comparison.id;
    item.description = comparison.running ? "running" : comparison.entries.map((entry) => entry.name).join(" / ");
    item.contextValue = "comparison";
    item.iconPath = new vscode.ThemeIcon(comparison.running ? "loading~spin" : "git-compare");
    item.tooltip = `${comparison.task}\n${new Date(comparison.createdAt).toLocaleString()}`;
    item.command = { command: "chikaima.openComparison", title: "Open Comparison", arguments: [comparison] };
    return item;
  }
}
