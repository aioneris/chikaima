import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

export interface Commit {
  sha: string;
  ts: number;
  author: string;
  subject: string;
  body: string;
  promptIds: string[];
  files: Array<{ path: string; additions: number | null; deletions: number | null }>;
}

export function git(cwd: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", args, { cwd, maxBuffer: 64 * 1024 * 1024, timeout: 30_000, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input ?? "");
  });
}

export async function repositoryRoot(folder: string): Promise<string | null> {
  return git(folder, ["rev-parse", "--show-toplevel"]).then((out) => out.trim() || null, () => null);
}

export async function gitPath(root: string, name: string): Promise<string> {
  const path = (await git(root, ["rev-parse", "--git-path", name])).trim();
  return isAbsolute(path) ? path : join(root, path);
}

/**
 * Commits made in this working copy since a moment, oldest first, with the time of the previous one.
 * Uses git's own HEAD log, so commits made while the editor was closed are found too.
 */
export async function commitsSince(root: string, since: number): Promise<Array<{ sha: string; ts: number; previousTs: number }>> {
  const log = await readFile(await gitPath(root, "logs/HEAD"), "utf8").catch(() => "");
  const out: Array<{ sha: string; ts: number; previousTs: number }> = [];
  let previousTs = 0;
  for (const line of log.split("\n")) {
    const match = /^[0-9a-f]+ ([0-9a-f]+) .*? (\d+) [+-]\d{4}\tcommit\b/.exec(line);
    if (!match) continue;
    const ts = Number(match[2]) * 1000;
    if (ts >= since) out.push({ sha: match[1]!, ts, previousTs });
    previousTs = ts;
  }
  return out;
}

export async function readCommit(root: string, sha: string): Promise<Commit | null> {
  const format = "%H%x00%ct%x00%an%x00%s%x00%b%x00%(trailers:key=Prompt-Id,valueonly,separator=%x2C)";
  const [head, numstat] = await Promise.all([
    git(root, ["show", "-s", `--format=${format}`, sha]),
    git(root, ["show", "--first-parent", "--format=", "--numstat", "--no-renames", "-z", sha]),
  ]).catch(() => [null, null]);
  if (!head || numstat === null) return null;
  const [full, seconds, author, subject, body, trailer] = head.split("\0");
  return {
    sha: full!,
    ts: Number(seconds) * 1000,
    author: author!,
    subject: subject!,
    body: body!.trim(),
    promptIds: (trailer ?? "").split(",").map((id) => id.trim()).filter(Boolean),
    files: numstat.split("\0").filter(Boolean).map((line) => {
      const [additions, deletions, ...path] = line.replace(/^\n/, "").split("\t");
      return { path: path.join("\t"), additions: additions === "-" ? null : Number(additions), deletions: deletions === "-" ? null : Number(deletions) };
    }),
  };
}

export async function recentCommits(root: string, limit: number): Promise<Array<Pick<Commit, "sha" | "ts" | "author" | "subject">>> {
  const out = await git(root, ["log", "-n", String(limit), "--format=%H%x00%ct%x00%an%x00%s"]).catch(() => ""); // Fails before the first commit.
  return out.split("\n").filter(Boolean).map((line) => {
    const [sha, seconds, author, subject] = line.split("\0");
    return { sha: sha!, ts: Number(seconds) * 1000, author: author!, subject: subject! };
  });
}

/** The full SHA for anything git understands as a commit: a short SHA, a tag, HEAD~2. */
export function resolveCommit(root: string, name: string): Promise<string | null> {
  return git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`]).then((out) => out.trim() || null, () => null);
}

export async function trackedPaths(root: string, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const out = await git(root, ["--literal-pathspecs", "ls-files", "-z", "--", ...paths]).catch(() => "");
  return new Set(out.split("\0").filter(Boolean).map((path) => join(root, path)));
}

export async function ignoredPaths(root: string, paths: string[]): Promise<Set<string>> {
  // git exits with 1 when nothing is ignored, which is not a failure here.
  const out = await git(root, ["check-ignore", "-z", "--stdin"], paths.join("\0")).catch(() => "");
  return new Set(out.split("\0").filter(Boolean));
}
