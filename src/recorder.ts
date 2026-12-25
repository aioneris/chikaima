import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { userInfo } from "node:os";
import { isAbsolute, relative, sep } from "node:path";

import * as vscode from "vscode";

import type { AgentAdapter } from "./adapters/types.ts";
import { compileRules, DEFAULT_BUILD_PATTERNS, DEFAULT_TEST_PATTERNS } from "./core/classify.ts";
import { CommitLinker } from "./core/commits.ts";
import { ignoredPaths, repositoryRoot, trackedPaths } from "./core/git.ts";
import { writeActivePrompt } from "./core/hook.ts";
import { stableId } from "./core/ids.ts";
import { Ingester } from "./core/ingest.ts";
import type { Store } from "./core/store.ts";
import type { Actor, EventItem } from "./core/types.ts";

const POLL_MS = 1_500;
/** Agents log an edit just after making it. Wait before deciding that nobody reported a change. */
const DISK_SETTLE_MS = 5_000;
/** How long after a run a person's edit still counts as follow-up to it. */
const FOLLOW_UP_MS = 30 * 60_000;
const CHECK_TIMEOUT_MS = 15 * 60_000;
const OUTPUT_LIMIT = 200_000;

const DISK: Actor = { type: "system", name: "Unknown (seen on disk)", model: null, provider: null };

export interface Check {
  name: string;
  kind: "test" | "build";
  command: string;
}

export function localHuman(): Actor {
  let name = "You";
  try {
    name = userInfo().username || name;
  } catch {
    // Some containers have no user entry.
  }
  return { type: "human", name, model: null, provider: null };
}

export class Recorder implements vscode.Disposable {
  private readonly changes = new vscode.EventEmitter<Set<string>>();
  readonly onDidChange = this.changes.event;
  private readonly disposables: vscode.Disposable[] = [this.changes];
  private readonly human = localHuman();
  private readonly ingester: Ingester;
  private readonly linker: CommitLinker;
  private readonly roots = new Map<string, string | null>();
  private readonly diskChanges = new Map<string, { ts: number; operation: "create" | "modify" | "delete" }>();
  private readonly saves = new Map<string, number>();
  private readonly dirty = new Set<string>();
  private readonly announced = new Map<string, string | null>();
  private timer: NodeJS.Timeout | undefined;
  private ticking: Promise<void> | null = null;
  private disposed = false;
  private readonly store: Store;
  private readonly log: vscode.LogOutputChannel;

  constructor(store: Store, adapters: AgentAdapter[], log: vscode.LogOutputChannel) {
    this.store = store;
    this.log = log;
    this.linker = new CommitLinker(store);
    this.ingester = new Ingester(store, adapters, () => this.folders(), () => {
      const settings = vscode.workspace.getConfiguration("chikaima");
      return {
        human: this.human,
        rules: compileRules(
          [...DEFAULT_TEST_PATTERNS, ...settings.get<string[]>("testCommandPatterns", [])],
          [...DEFAULT_BUILD_PATTERNS, ...settings.get<string[]>("buildCommandPatterns", [])],
        ),
      };
    });

    const watcher = vscode.workspace.createFileSystemWatcher("**/*");
    const seen = (operation: "create" | "modify" | "delete") => (uri: vscode.Uri) => this.seenOnDisk(uri, operation);
    this.disposables.push(
      watcher,
      watcher.onDidCreate(seen("create")),
      watcher.onDidChange(seen("modify")),
      watcher.onDidDelete(seen("delete")),
      vscode.workspace.onDidChangeTextDocument((event) => {
        // VS Code reports the first keystroke before it marks the file as edited, then sends a second event with no text changes.
        if (event.document.uri.scheme === "file" && event.document.isDirty) this.dirty.add(event.document.uri.fsPath);
      }),
      vscode.workspace.onDidSaveTextDocument((document) => this.saved(document)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.roots.clear()),
    );
    this.schedule(0);
  }

  folders(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === "file").map((folder) => folder.uri.fsPath);
  }

  async repositories(): Promise<string[]> {
    for (const folder of this.folders()) if (!this.roots.get(folder)) this.roots.set(folder, await repositoryRoot(folder));
    return [...new Set([...this.roots.values()].filter((root) => root !== null))];
  }

  private schedule(delay: number): void {
    if (!this.disposed) this.timer = setTimeout(() => void this.tick().finally(() => this.schedule(POLL_MS)), delay);
  }

  /** One round of catching up. Safe to call at any time. */
  tick(): Promise<void> {
    this.ticking ??= this.work()
      .catch((error: unknown) => this.log.error(error instanceof Error ? error : String(error)))
      .finally(() => (this.ticking = null));
    return this.ticking;
  }

  private async work(): Promise<void> {
    if (!this.store.isRecording()) {
      this.diskChanges.clear();
      await this.announce(null);
      return;
    }
    await this.catchUp();
  }

  private async catchUp(): Promise<void> {
    const changed = await this.ingester.poll();
    const now = Date.now();
    for (const root of await this.repositories()) for (const run of await this.linker.link(root, now)) changed.add(run);
    for (const run of await this.settleDiskChanges(now)) changed.add(run);
    const active = this.ingester.activePrompts(now);
    await this.announce(this.store.isRecording() && active.length === 1 ? active[0]!.promptId : null);
    if (changed.size > 0 && !this.disposed) this.changes.fire(changed);
  }

  /** Keeps the file that the commit hook reads up to date. Rewritten while active, so that a stale file is recognisable by its age. */
  private async announce(promptId: string | null): Promise<void> {
    for (const root of this.roots.values()) {
      if (!root || (promptId === null && this.announced.get(root) === null)) continue;
      await writeActivePrompt(root, promptId);
      this.announced.set(root, promptId);
    }
  }

  async start(): Promise<void> {
    this.store.startRecording(Date.now());
    await this.tick();
  }

  async pause(): Promise<void> {
    // Save what happened up to now, before the pause.
    await this.tick();
    this.store.stopRecording(Date.now());
    this.diskChanges.clear();
    await this.announce(null);
  }

  /** Reads one past session, even while recording is off. */
  async importSession(sessionKey: string, runId: string): Promise<void> {
    await this.ticking;
    this.store.importSession(sessionKey, runId, Date.now());
    await this.ingester.reset(sessionKey);
    this.linker.reset();
    await this.catchUp();
  }

  private isProjectFile(path: string): boolean {
    const inside = this.folders().some((folder) => {
      const local = relative(folder, path);
      return local !== "" && !local.startsWith("..") && !isAbsolute(local);
    });
    return inside && !path.split(sep).some((part) => part === ".git" || part === "node_modules");
  }

  private seenOnDisk(uri: vscode.Uri, operation: "create" | "modify" | "delete"): void {
    if (uri.scheme !== "file" || !this.store.isRecording() || !this.isProjectFile(uri.fsPath)) return;
    const earlier = this.diskChanges.get(uri.fsPath);
    this.diskChanges.set(uri.fsPath, { ts: Date.now(), operation: earlier?.operation === "create" && operation === "modify" ? "create" : operation });
  }

  /** A save of text that was edited in the editor. Usually a person, but a formatter or extension could also be the cause. */
  private saved(document: vscode.TextDocument): void {
    const path = document.uri.fsPath;
    this.saves.set(path, Date.now());
    if (!this.dirty.delete(path) || !this.store.isRecording() || document.uri.scheme !== "file" || !this.isProjectFile(path)) return;
    const now = Date.now();
    const run = this.store.runs().find((candidate) => now - candidate.lastAt < FOLLOW_UP_MS);
    const promptId = run ? this.store.latestPrompt(run.id) : null;
    if (!run || !promptId) return;
    this.append(run.id, {
      kind: "human_edit", promptId, actor: this.human, source: "inferred", summary: path,
      payload: { path, operation: "modify", additions: null, deletions: null },
    });
  }

  /** Records changes that no agent reported, such as files rewritten by a shell command. */
  private async settleDiskChanges(now: number): Promise<Set<string>> {
    const changed = new Set<string>();
    const ready = [...this.diskChanges].filter(([, change]) => now - change.ts >= DISK_SETTLE_MS);
    if (ready.length === 0) return changed;
    for (const [path] of ready) this.diskChanges.delete(path);
    for (const [path, ts] of this.saves) if (now - ts > 60_000) this.saves.delete(path);
    let paths = ready.map(([path]) => path);
    const appeared = new Set(ready.filter(([, change]) => change.operation === "create").map(([path]) => path));
    const tracked = new Set<string>();
    for (const root of await this.repositories()) {
      const ignored = await ignoredPaths(root, paths.filter((path) => path.startsWith(root + sep)));
      paths = paths.filter((path) => !ignored.has(path));
      const created = paths.filter((path) => path.startsWith(root + sep) && appeared.has(path));
      for (const path of await trackedPaths(root, created)) tracked.add(path);
    }
    const wanted = new Set(paths);
    this.store.transaction(() => {
      for (const [path, change] of ready) {
        if (!wanted.has(path) || Math.abs((this.saves.get(path) ?? 0) - change.ts) < 3_000) continue;
        const active = this.store.promptsActiveAt(change.ts, 2_000);
        for (const { runId, promptId } of active) {
          if (this.store.hasRecentChange(runId, path, change.ts - 10_000)) continue;
          this.append(runId, {
            kind: "file_change", promptId, actor: DISK, source: "inferred", summary: path, ts: change.ts,
            // Replacing a file also looks like creating one. Git can rule that out for files it knows.
            payload: { path, operation: change.operation !== "create" ? change.operation : tracked.has(path) ? "modify" : "unknown", additions: null, deletions: null, diff: null, candidates: active.length },
          }, false);
          changed.add(runId);
        }
      }
    });
    return changed;
  }

  private append(runId: string, event: Pick<EventItem, "kind" | "promptId" | "actor" | "source" | "summary" | "payload"> & { ts?: number }, announce = true): void {
    const run = this.store.runInfo(runId);
    if (!run) return;
    this.store.append(run, [{ type: "event", id: stableId("ev", randomUUID()), ts: Date.now(), ord: Number.MAX_SAFE_INTEGER, parentEventId: null, ...event }]);
    if (announce) this.changes.fire(new Set([runId]));
  }

  /** Runs the configured checks one after another and attaches the results to the run's latest prompt. */
  async runChecks(runId: string, checks: Check[], cwd: string, token: vscode.CancellationToken, progress: (check: Check) => void): Promise<number> {
    let failures = 0;
    for (const check of checks) {
      if (token.isCancellationRequested) break;
      progress(check);
      const startedAt = Date.now();
      const result = await runCommand(check.command, cwd, token);
      if (token.isCancellationRequested) break;
      if (result.exitCode !== 0) failures++;
      const ok = result.exitCode === null ? null : result.exitCode === 0;
      const word = result.timedOut ? "timed out" : ok === null ? "did not finish" : ok ? "passed" : "failed";
      this.append(runId, {
        kind: "test_result", promptId: this.store.latestPrompt(runId), actor: this.human, source: "reported", summary: `${check.name} ${word}`,
        payload: { category: check.kind, name: check.name, command: check.command, ok, exitCode: result.exitCode, durationMs: Date.now() - startedAt, output: result.output, configured: true },
      });
    }
    return failures;
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    for (const disposable of this.disposables) disposable.dispose();
  }

  /** Waits for work in progress, so the database can be closed safely. */
  async stop(): Promise<void> {
    this.dispose();
    await this.ticking;
    await this.announce(null).catch(() => undefined);
  }
}

function runCommand(command: string, cwd: string, token: vscode.CancellationToken): Promise<{ exitCode: number | null; output: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const windows = process.platform === "win32";
    const child = spawn(command, { cwd, shell: true, detached: !windows, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    // The end of the output is where test runners print their summary.
    const collect = (data: string) => (output = (output + data).slice(-OUTPUT_LIMIT));
    child.stdout.setEncoding("utf8").on("data", collect);
    child.stderr.setEncoding("utf8").on("data", collect);
    const kill = () => {
      try {
        // The shell starts other processes, so stop the group it leads.
        if (windows || !child.pid) child.kill();
        else process.kill(-child.pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, CHECK_TIMEOUT_MS);
    const cancel = token.onCancellationRequested(kill);
    const finish = (exitCode: number | null) => {
      clearTimeout(timer);
      cancel.dispose();
      resolve({ exitCode, output, timedOut });
    };
    child.on("error", (error) => {
      output += String(error);
      finish(null);
    });
    child.on("close", finish);
  });
}
