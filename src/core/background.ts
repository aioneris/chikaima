import { Worker } from "node:worker_threads";

import type { TaskArguments, TaskName, TaskResult } from "./tasks.ts";

/** Runs tasks on a thread of their own, with their own connection to the database. The thread starts when first needed. */
export class Background {
  private worker: Worker | null = null;
  private count = 0;
  private closed = false;
  private readonly waiting = new Map<number, { resolve: (value: never) => void; reject: (error: Error) => void }>();
  private readonly script: string | URL;
  private readonly database: string;

  constructor(script: string | URL, database: string) {
    this.script = script;
    this.database = database;
  }

  run<N extends TaskName>(name: N, ...args: TaskArguments<N>): Promise<TaskResult<N>> {
    if (this.closed) return Promise.reject(new Error("Chikaima is shutting down."));
    const worker = (this.worker ??= this.start());
    const id = ++this.count;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      worker.postMessage({ id, name, args });
    });
  }

  private start(): Worker {
    const worker = new Worker(this.script, { workerData: { database: this.database } });
    worker.on("message", ({ id, result, error }: { id: number; result?: never; error?: string }) => {
      const task = this.waiting.get(id);
      this.waiting.delete(id);
      if (error === undefined) task?.resolve(result as never);
      else task?.reject(new Error(error));
    });
    const failed = (reason: string) => {
      if (this.worker === worker) this.worker = null;
      for (const task of this.waiting.values()) task.reject(new Error(reason));
      this.waiting.clear();
    };
    worker.on("error", (error) => failed(`Background work stopped: ${error instanceof Error ? error.message : String(error)}`));
    worker.on("exit", () => failed("Background work stopped before it finished."));
    return worker;
  }

  /** Lets a task finish if it soon will. A removal that is cut short continues the next time. */
  async close(): Promise<void> {
    this.closed = true;
    const { worker } = this;
    if (!worker) return;
    const ended = new Promise((done) => worker.once("exit", done));
    worker.postMessage({ name: "close" });
    const timer = setTimeout(() => void worker.terminate(), 2_000);
    await ended;
    clearTimeout(timer);
  }
}
