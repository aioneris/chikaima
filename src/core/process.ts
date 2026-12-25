import { spawn } from "node:child_process";

const OUTPUT_LIMIT = 200_000;

export interface ProcessResult {
  exitCode: number | null;
  /** The last part of the output, where most tools print their summary. */
  output: string;
  durationMs: number;
  timedOut: boolean;
}

export interface ProcessOptions {
  cwd: string;
  signal: AbortSignal;
  timeoutMs: number;
  /** Runs `command` as a shell command line when absent. */
  args?: string[];
  stdin?: string;
  env?: NodeJS.ProcessEnv;
  onLine?: (line: string) => void;
}

/** Runs a program to completion. Stopping it also stops everything it started. */
export function run(command: string, options: ProcessOptions): Promise<ProcessResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const windows = process.platform === "win32";
    const child = spawn(command, options.args ?? [], {
      cwd: options.cwd, env: options.env ?? process.env, shell: options.args === undefined, detached: !windows, stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    let partial = "";
    let timedOut = false;
    let force: NodeJS.Timeout | undefined;
    const collect = (data: string) => (output = (output + data).slice(-OUTPUT_LIMIT));
    child.stdout.setEncoding("utf8").on("data", (data: string) => {
      collect(data);
      if (!options.onLine) return;
      const lines = (partial + data).split("\n");
      partial = lines.pop()!;
      for (const line of lines) options.onLine(line);
    });
    child.stderr.setEncoding("utf8").on("data", collect);
    child.stdin.on("error", () => undefined); // The program may exit without reading its input.
    child.stdin.end(options.stdin ?? "");
    const kill = (name: NodeJS.Signals) => {
      try {
        if (windows || !child.pid) child.kill(name);
        else process.kill(-child.pid, name);
      } catch {
        // Already gone.
      }
    };
    const stop = () => {
      kill("SIGTERM");
      force ??= setTimeout(() => kill("SIGKILL"), 5_000);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);
    let finished = false;
    const finish = (exitCode: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(force);
      options.signal.removeEventListener("abort", stop);
      if (partial) options.onLine?.(partial);
      resolve({ exitCode, output, durationMs: Date.now() - startedAt, timedOut });
    };
    child.on("error", (error) => {
      output += String(error);
      finish(null);
    });
    child.on("close", finish);
    if (options.signal.aborted) stop();
    else options.signal.addEventListener("abort", stop);
  });
}
