import * as vscode from "vscode";

import type { Background } from "../core/background.ts";
import type { Comparer } from "../core/compare.ts";
import type { Limits } from "../core/retention.ts";
import type { Store } from "../core/store.ts";

const FIRST_MS = 60_000;
const EVERY_MS = 24 * 60 * 60_000;
const APPROVED = "approvedLimits";

function readLimits(): Limits {
  const settings = vscode.workspace.getConfiguration("chikaima.limits");
  const positive = (name: string) => {
    const value = settings.get<number>(name, 0);
    return typeof value === "number" && value > 0 ? value : null;
  };
  return { maxAgeDays: positive("maxAgeDays"), maxSizeMb: positive("maxSizeMb") };
}

/** Deletes old runs, only if the user set a limit, and only after they agreed to what that limit deletes. */
export class LimitKeeper implements vscode.Disposable {
  private timer: NodeJS.Timeout | undefined;
  private readonly settings: vscode.Disposable;
  private sweeping: Promise<number> | null = null;
  private readonly store: Store;
  private readonly comparer: Comparer;
  private readonly background: Background;
  private readonly state: vscode.Memento;
  private readonly deleted: (runIds: string[]) => void;
  private readonly failed: (error: unknown) => void;

  constructor(store: Store, comparer: Comparer, background: Background, state: vscode.Memento, deleted: (runIds: string[]) => void, failed: (error: unknown) => void) {
    this.store = store;
    this.comparer = comparer;
    this.background = background;
    this.state = state;
    this.deleted = deleted;
    this.failed = failed;
    this.schedule(FIRST_MS);
    this.settings = vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("chikaima.limits")) this.schedule(3_000);
    });
  }

  private schedule(delay: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.schedule(EVERY_MS);
      this.sweep().catch(this.failed);
    }, delay);
  }

  /** Returns how many runs were deleted. */
  sweep(ask: (question: string) => Promise<boolean> = askUser): Promise<number> {
    this.sweeping ??= this.work(ask).finally(() => (this.sweeping = null));
    return this.sweeping;
  }

  private async work(ask: (question: string) => Promise<boolean>): Promise<number> {
    const limits = readLimits();
    const signature = JSON.stringify(limits);
    if (limits.maxAgeDays === null && limits.maxSizeMb === null) return 0;
    let found = await this.background.run("expired", limits);
    if (found.runs.length + found.comparisons.length === 0) return 0;
    // New limits can delete a lot at once, for example because of a typing mistake.
    if (this.state.get(APPROVED) !== signature) {
      const [oldest] = found.runs;
      const amount = [found.runs.length && `${found.runs.length} run${found.runs.length === 1 ? "" : "s"}`, found.comparisons.length && `${found.comparisons.length} comparison${found.comparisons.length === 1 ? "" : "s"}`].filter(Boolean).join(" and ");
      const agreed = await ask(`Your Chikaima limits would permanently delete ${amount}${oldest ? `, the oldest last active on ${new Date(oldest.lastAt).toLocaleDateString()}` : ""}. Later deletions under the same limits happen without asking.`);
      if (!agreed || JSON.stringify(readLimits()) !== signature) return 0;
      await this.state.update(APPROVED, signature);
      // The question may have been open for hours, and a run may have become active again.
      const shown = new Set(found.runs.map((run) => run.id));
      const now = await this.background.run("expired", limits);
      found = { runs: now.runs.filter((run) => shown.has(run.id)), comparisons: now.comparisons };
    }
    const comparisons = new Set([...found.comparisons, ...found.runs.map((run) => this.store.comparisonOfRun(run.id)).filter((id) => id !== null)]);
    for (const id of comparisons) if (!this.comparer.isRunning(id)) await this.comparer.remove(id);
    for (const run of found.runs) this.store.beginRemoval(run.id, run.lastAt);
    this.deleted(found.runs.map((run) => run.id));
    await this.background.run("remove");
    return found.runs.length;
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.settings.dispose();
  }
}

async function askUser(question: string): Promise<boolean> {
  const answer = await vscode.window.showWarningMessage(question, "Delete", "Change Limits");
  if (answer === "Change Limits") await vscode.commands.executeCommand("workbench.action.openSettings", "chikaima.limits");
  return answer === "Delete";
}
