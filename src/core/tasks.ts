import { readFile, stat, writeFile } from "node:fs/promises";
import { sep } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

import { toOtlp } from "./otel.ts";
import { expired, type Expired, type Limits } from "./retention.ts";
import { importShared, parseShared, prepare, ShareError, toFile, type Detail, type ImportResult } from "./share.ts";
import type { Store } from "./store.ts";

const MAX_FILE_BYTES = 200 * 1024 * 1024;

export interface ExportOptions {
  runIds: string[];
  path: string;
  format: "chikaima" | "otel";
  detail: Detail;
  sharedBy: string;
  project: string;
  repositories: string[];
  home: string;
  version: string;
}

export interface SharedSummary {
  sharedBy: string;
  project: string | null;
  exportedAt: number;
  titles: string[];
}

/** Work that takes too long for the editor's own thread. Arguments and results are plain data, so they can cross between threads. */
export const tasks = {
  /** Finishes every removal that was started. */
  async remove(store: Store): Promise<void> {
    for (const runId of store.removals()) {
      // The pause lets the recorder have its turn at the database.
      for (const _ of store.removalSteps(runId)) await pause(1);
    }
  },

  async export(store: Store, options: ExportOptions): Promise<number> {
    const { detail, repositories } = options;
    const inside = (folder: string) => repositories.filter((root) => folder === root || folder.startsWith(root + sep)).sort((a, b) => b.length - a.length)[0] ?? null;
    const runs = options.runIds.flatMap((id) => {
      const exported = store.exportRun(id);
      return exported ? [prepare(exported, { detail, root: exported.run.folder && inside(exported.run.folder), home: options.home })] : [];
    });
    await writeFile(options.path, options.format === "otel"
      ? runs.map((run) => toOtlp(run, detail, options.version)).join("")
      : toFile(runs, { detail, sharedBy: options.sharedBy, project: options.project, now: Date.now() }));
    return runs.length;
  },

  async inspect(_store: Store, path: string): Promise<SharedSummary> {
    const file = await read(path);
    return {
      sharedBy: file.sharedBy, project: file.project, exportedAt: file.exportedAt,
      titles: file.runs.map((run) => run.prompts.find((prompt) => !prompt.parentId)?.title ?? "(prompt not recorded)"),
    };
  },

  async import(store: Store, path: string, root: string): Promise<ImportResult> {
    const result = importShared(store, await read(path), root, Date.now());
    // Replacing an outline with a fuller copy deletes the outline.
    if (result.updated.length > 0) for (const _ of store.tidy()) await pause(1);
    return result;
  },

  async expired(store: Store, limits: Limits): Promise<Expired> {
    return expired(store, limits, Date.now());
  },
};

async function read(path: string) {
  if ((await stat(path)).size > MAX_FILE_BYTES) throw new ShareError("This file is too large to open. Ask for fewer runs at a time.");
  return parseShared(await readFile(path, "utf8"));
}

export type Tasks = typeof tasks;
export type TaskName = keyof Tasks;
export type TaskArguments<N extends TaskName> = Parameters<Tasks[N]> extends [Store, ...infer Rest] ? Rest : [];
export type TaskResult<N extends TaskName> = Awaited<ReturnType<Tasks[N]>>;
