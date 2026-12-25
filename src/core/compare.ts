import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";

import { agentEnvironment, type HeadlessAgent } from "../adapters/headless.ts";
import { oneLine } from "../adapters/text.ts";
import { addWorktree, deleteRefs, removeWorktree, saveSnapshot, snapshotFiles } from "./git.ts";
import { stableId } from "./ids.ts";
import { run } from "./process.ts";
import { redactText } from "./redact.ts";
import type { Store } from "./store.ts";
import type { Actor } from "./types.ts";

const AGENT_TIMEOUT_MS = 60 * 60_000;
const COMMAND_TIMEOUT_MS = 15 * 60_000;

export interface Check {
  name: string;
  kind: "test" | "build";
  command: string;
}

export interface Contestant {
  agent: HeadlessAgent;
  executable: string;
  model: string | null;
}

export interface ComparisonOptions {
  root: string;
  base: string;
  task: string;
  contestants: Contestant[];
  /** Prepares a new worktree, for example by installing dependencies. */
  setup: string | null;
  checks: Check[];
  human: Actor;
}

export const refFor = (comparisonId: string, position: number) => `refs/chikaima/${comparisonId}/${position + 1}`;

/**
 * Gives one task to several agents, each in its own worktree at the same commit, then judges the results with the
 * project's own checks. Every step is stored as it happens. Results are kept as git refs, so the worktrees, which
 * may hold large installed dependencies, can be removed at the end.
 */
export class Comparer {
  private readonly active = new Map<string, { abort: AbortController; done: Promise<void>; folders: string[] }>();
  private readonly store: Store;
  private readonly worktrees: string;
  private readonly readHistory: () => Promise<unknown>;
  private readonly changed: (comparisonId: string) => void;

  constructor(store: Store, worktrees: string, readHistory: () => Promise<unknown>, changed: (comparisonId: string) => void) {
    this.store = store;
    this.worktrees = worktrees;
    this.readHistory = readHistory;
    this.changed = changed;
  }

  isRunning(id: string): boolean {
    return this.active.has(id);
  }

  /** Worktrees in use, whose agent logs need to be read. */
  folders(): string[] {
    return [...this.active.values()].flatMap(({ folders }) => folders);
  }

  start(options: ComparisonOptions): string {
    const id = `cmp_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const entries = this.store.createComparison({
      id, root: options.root, base: options.base, task: options.task,
      entries: options.contestants.map(({ agent, model }) => ({ adapter: agent.adapter, name: agent.name, model })),
    });
    const abort = new AbortController();
    const state = { abort, done: Promise.resolve(), folders: [] as string[] };
    this.active.set(id, state);
    state.done = this.run(id, entries, options, abort.signal, state.folders).finally(() => {
      this.active.delete(id);
      this.changed(id);
    });
    return id;
  }

  /** Saves and clears up what a comparison left behind when the editor closed during it. */
  async recover(): Promise<void> {
    this.store.endAllSessions(Date.now());
    for (const comparison of this.store.comparisons((id) => this.isRunning(id))) {
      const home = join(this.worktrees, comparison.id);
      if (comparison.running || !existsSync(home)) continue;
      for (const entry of comparison.entries) {
        const folder = join(home, String(entry.position + 1));
        if (!existsSync(folder)) continue;
        if (!entry.ref && entry.startedAt !== null) {
          const ref = refFor(comparison.id, entry.position);
          await saveSnapshot(folder, comparison.base, ref, `${redactText(oneLine(comparison.task, 72))}\n\nUnfinished work by ${entry.name} in a Chikaima comparison.`);
          this.store.noteComparison(entry.id, { kind: "result", source: "reported", payload: { ref, files: await snapshotFiles(comparison.root, comparison.base, ref) } });
        }
        await removeWorktree(comparison.root, folder);
      }
      await rm(home, { recursive: true, force: true });
    }
  }

  /** Deletes a comparison with its saved results. The recorded runs stay. */
  async remove(id: string): Promise<void> {
    await this.stop(id);
    const comparison = this.store.comparison(id, false);
    if (!comparison) return;
    await deleteRefs(comparison.root, `refs/chikaima/${id}`);
    this.store.deleteComparison(id);
  }

  async stop(id: string): Promise<void> {
    const state = this.active.get(id);
    state?.abort.abort();
    await state?.done;
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.active.keys()].map((id) => this.stop(id)));
  }

  async wait(id: string): Promise<void> {
    await this.active.get(id)?.done;
  }

  private note(id: string, entry: string, kind: string, payload: Record<string, unknown> = {}, runId: string | null = null): void {
    this.store.noteComparison(entry, { kind, source: "reported", payload, runId });
    this.changed(id);
  }

  private async run(id: string, entries: string[], options: ComparisonOptions, signal: AbortSignal, folders: string[]): Promise<void> {
    await mkdir(this.worktrees, { recursive: true });
    // Agents report real paths, so use those from the start.
    const home = join(await realpath(this.worktrees), id);
    const ready: Array<{ position: number; entry: string; folder: string; runId: string | null }> = [];
    const guard = async (entry: string, work: () => Promise<void>) => {
      try {
        await work();
      } catch (error) {
        this.note(id, entry, "failed", { error: oneLine(error instanceof Error ? error.message : String(error), 300) });
      }
    };
    try {
      for (const [position, entry] of entries.entries()) {
        if (signal.aborted) break;
        await guard(entry, async () => {
          const folder = join(home, String(position + 1));
          await addWorktree(options.root, folder, options.base);
          folders.push(folder);
          ready.push({ position, entry, folder, runId: null });
        });
      }
      const finished: typeof ready = [];
      await Promise.all(ready.map((slot) => guard(slot.entry, async () => {
        if (options.setup) {
          this.note(id, slot.entry, "setup");
          const result = await run(options.setup, { cwd: slot.folder, signal, timeoutMs: COMMAND_TIMEOUT_MS });
          if (signal.aborted) return;
          if (result.exitCode !== 0) throw new Error(`The setup command failed (${result.timedOut ? "timed out" : `exit ${result.exitCode}`}): ${result.output.trim().slice(-200)}`);
        }
        if (await this.work(id, slot, options, signal)) finished.push(slot);
      })));
      // One at a time and after all agents are done, so that they do not compete for ports, databases or processor time.
      for (const slot of finished.sort((a, b) => a.position - b.position)) {
        await guard(slot.entry, async () => {
          for (const check of options.checks) {
            if (signal.aborted) return;
            this.note(id, slot.entry, "checking", { name: check.name });
            const result = await run(check.command, { cwd: slot.folder, signal, timeoutMs: COMMAND_TIMEOUT_MS });
            if (signal.aborted) return;
            const ok = result.exitCode === null ? null : result.exitCode === 0;
            const payload = { category: check.kind, name: check.name, command: check.command, ok, exitCode: result.exitCode, durationMs: result.durationMs, output: result.output };
            this.note(id, slot.entry, "check", payload);
            const info = slot.runId ? this.store.runInfo(slot.runId) : null;
            if (info) {
              this.store.append(info, [{
                type: "event", id: stableId("ev", randomUUID()), ts: Date.now(), ord: Number.MAX_SAFE_INTEGER, kind: "test_result", promptId: this.store.latestPrompt(info.id), parentEventId: null,
                actor: options.human, source: "reported", summary: `${check.name} ${ok === null ? "did not finish" : ok ? "passed" : "failed"}`, payload: { ...payload, configured: true },
              }]);
            }
          }
          this.note(id, slot.entry, "done");
        });
      }
      if (signal.aborted) for (const entry of entries) this.note(id, entry, "cancelled");
    } finally {
      for (const { folder } of ready) await removeWorktree(options.root, folder).catch(() => undefined);
      await rm(home, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Runs one agent and saves what it changed. Returns whether there is a result to check. */
  private async work(id: string, slot: { position: number; entry: string; folder: string; runId: string | null }, options: ComparisonOptions, signal: AbortSignal): Promise<boolean> {
    const { agent, executable, model } = options.contestants[slot.position]!;
    const launch = agent.launch(options.task, model);
    let session: string | null = null;
    // Recording this session was asked for by starting the comparison, even if recording is otherwise off.
    const identify = () => {
      if (session || !launch.outcome.sessionKey) return;
      session = launch.outcome.sessionKey;
      slot.runId = stableId("run", agent.adapter, session);
      this.store.recordSession(session, Date.now() - 60_000);
      this.note(id, slot.entry, "session", {}, slot.runId);
    };
    this.note(id, slot.entry, "started");
    identify();
    const result = await run(executable, {
      args: launch.args, stdin: launch.stdin, cwd: slot.folder, signal, timeoutMs: AGENT_TIMEOUT_MS, env: agentEnvironment(process.env),
      onLine: (line) => {
        launch.read(line);
        identify();
      },
    });
    await this.readHistory();
    if (session) this.store.endSession(session, Date.now() + 1_000);
    if (signal.aborted) return false;
    const { outcome } = launch;
    const error = result.timedOut ? "Stopped after an hour" : (outcome.error ?? (result.exitCode === 0 ? null : oneLine(result.output.slice(-400), 300) || `Exit code ${result.exitCode}`));
    this.note(id, slot.entry, "finished", { exitCode: result.exitCode, durationMs: result.durationMs, costUsd: outcome.costUsd, denied: outcome.denied, message: outcome.message, error });

    const promptId = slot.runId ? this.store.latestPrompt(slot.runId) : null;
    const title = redactText(oneLine(options.task, 72));
    const ref = refFor(id, slot.position);
    await saveSnapshot(slot.folder, options.base, ref, `${title}\n\nMade by ${agent.name}${model ? ` (${model})` : ""} in a Chikaima comparison.${promptId ? `\n\nPrompt-Id: ${promptId}` : ""}`);
    this.note(id, slot.entry, "result", { ref, files: await snapshotFiles(options.root, options.base, ref) });
    if (error) {
      this.note(id, slot.entry, "failed", { error });
      return false;
    }
    return true;
  }
}
