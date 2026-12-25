import { open, type FileHandle } from "node:fs/promises";
import { setImmediate as yieldToEditor } from "node:timers/promises";

import type { AdapterOptions, AgentAdapter, LogFile, LogParser } from "../adapters/types.ts";
import { stableId } from "./ids.ts";
import type { Interval, Store } from "./store.ts";
import type { RecordItem } from "./types.ts";

const CHUNK_BYTES = 128 * 1024;
/** An agent that crashed never says it finished, so stop treating a silent run as active after this long. */
const IDLE_MS = 15 * 60_000;

interface Tail {
  parser: LogParser;
  offset: number;
  rest: Buffer;
  dropped: { from: number; to: number; count: number } | null;
}

export interface ActivePrompt {
  runId: string;
  promptId: string;
}

/**
 * Follows agent logs and appends what they say to the store. It only reads the logs, so it cannot
 * slow the agent down. Each log is read from the start once per editor session, to rebuild context;
 * stable ids make that repeat harmless.
 */
export class Ingester {
  private readonly tails = new Map<string, Tail>();
  private readonly lastGrowth = new Map<string, number>();
  private running: Promise<Set<string>> | null = null;
  private readonly adapters: AgentAdapter[];
  private readonly store: Store;
  private readonly folders: () => string[];
  private readonly options: () => AdapterOptions;

  constructor(store: Store, adapters: AgentAdapter[], folders: () => string[], options: () => AdapterOptions) {
    this.store = store;
    this.adapters = adapters;
    this.folders = folders;
    this.options = options;
  }

  /** Reads anything new. Returns the ids of runs that changed. Overlapping calls share one pass. */
  poll(): Promise<Set<string>> {
    this.running ??= this.pass().finally(() => (this.running = null));
    return this.running;
  }

  /** Reads everything written so far. Unlike `poll`, never settles for a pass that began earlier. */
  async drain(): Promise<Set<string>> {
    await this.running?.catch(() => undefined);
    return this.poll();
  }

  /** Forgets what was read, after recording settings changed for a session. */
  async reset(sessionKey: string): Promise<void> {
    await this.running?.catch(() => undefined);
    for (const [path, tail] of this.tails) if (tail.parser.run.sessionKey === sessionKey) this.tails.delete(path);
  }

  activePrompts(now: number): ActivePrompt[] {
    const active: ActivePrompt[] = [];
    for (const [path, { parser }] of this.tails) {
      if (parser.openPromptId && now - (this.lastGrowth.get(path) ?? 0) < IDLE_MS && this.store.promptRun(parser.openPromptId)) {
        active.push({ runId: parser.run.id, promptId: parser.openPromptId });
      }
    }
    return active;
  }

  private async pass(): Promise<Set<string>> {
    const changed = new Set<string>();
    const intervals = this.store.intervals();
    if (intervals.length === 0) return changed;
    for (const adapter of this.adapters) {
      for (const file of await adapter.discover(this.folders())) {
        if (await this.readFile(adapter, file, intervals)) changed.add(this.tails.get(file.path)!.parser.run.id);
      }
    }
    return changed;
  }

  private async readFile(adapter: AgentAdapter, file: LogFile, all: Interval[]): Promise<boolean> {
    let tail = this.tails.get(file.path);
    if (tail && file.size === tail.offset) return false;
    if (!tail && this.store.sourceSize(file.path) === file.size) return false;
    const intervals = all.filter((interval) => interval.sessionKey === null || interval.sessionKey === file.sessionKey);
    // Nothing in a log that was last written before recording began can be wanted.
    if (!intervals.some((interval) => file.mtimeMs >= interval.from)) return false;
    if (!tail || file.size < tail.offset) {
      tail = { parser: await adapter.createParser(file, this.options()), offset: 0, rest: Buffer.alloc(0), dropped: null };
      this.tails.set(file.path, tail);
    }

    const handle = await open(file.path).catch(() => null);
    if (!handle) return false;
    let added = 0;
    try {
      while (tail.offset < file.size) {
        const lines = await nextLines(handle, tail, file.size);
        if (!lines) break;
        const items = lines.flatMap((line) => tail.parser.push(line));
        added += this.keep(file, tail, items, intervals);
        await yieldToEditor();
      }
    } finally {
      await handle.close();
    }
    this.lastGrowth.set(file.path, file.mtimeMs);
    // Only a log read to its last complete line counts as done.
    if (tail.rest.length === 0) this.store.markSource(file.path, file.sessionKey, tail.offset);
    return added > 0;
  }

  private keep(file: LogFile, tail: Tail, items: RecordItem[], intervals: Interval[]): number {
    const kept: RecordItem[] = [];
    for (const item of items) {
      if (!intervals.some((interval) => item.ts >= interval.from && item.ts < (interval.to ?? Infinity))) {
        tail.dropped ??= { from: item.ts, to: item.ts, count: 0 };
        tail.dropped.to = item.ts;
        tail.dropped.count++;
        continue;
      }
      if (tail.dropped) {
        kept.push({
          type: "event", id: stableId("ev", "gap", file.path, item.id), ts: item.ts, ord: item.ord - 1, kind: "gap", promptId: null, parentEventId: null,
          actor: { type: "system", name: "Chikaima", model: null, provider: null }, source: "reported",
          summary: "Earlier activity was not recorded, because recording was off", payload: { ...tail.dropped },
        });
        tail.dropped = null;
      }
      kept.push(item);
    }
    return kept.length === 0 ? 0 : this.store.transaction(() => this.store.append(tail.parser.run, kept));
  }
}

async function nextLines(handle: FileHandle, tail: Tail, size: number): Promise<string[] | null> {
  const wanted = Math.min(CHUNK_BYTES, size - tail.offset);
  const { buffer, bytesRead } = await handle.read(Buffer.allocUnsafe(wanted), 0, wanted, tail.offset);
  if (bytesRead === 0) return null;
  tail.offset += bytesRead;
  const data = Buffer.concat([tail.rest, buffer.subarray(0, bytesRead)]);
  const end = data.lastIndexOf(10) + 1;
  tail.rest = Buffer.from(data.subarray(end));
  return data.subarray(0, end).toString("utf8").split("\n").filter(Boolean);
}
