import { parentPort, workerData } from "node:worker_threads";

import { Store } from "./core/store.ts";
import { tasks, type TaskName } from "./core/tasks.ts";

const store = new Store((workerData as { database: string }).database);
let last: Promise<unknown> = Promise.resolve();

// One task at a time: they would only wait for each other's database locks.
parentPort!.on("message", ({ id, name, args }: { id: number; name: TaskName | "close"; args: unknown[] }) => {
  last = last.then(async () => {
    if (name === "close") {
      store.close();
      parentPort!.close();
      return;
    }
    try {
      parentPort!.postMessage({ id, result: await (tasks[name] as (...all: unknown[]) => Promise<unknown>)(store, ...args) });
    } catch (error) {
      parentPort!.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
    }
  });
});
