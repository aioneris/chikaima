import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { git, gitPath } from "./git.ts";

const BEGIN = "# >>> chikaima >>>";
const END = "# <<< chikaima <<<";
const STATE_FILE = "chikaima-prompt";

/**
 * Runs in a subshell that always succeeds, so it can never block a commit. It skips empty messages
 * (that is how people cancel a commit) and ignores a prompt file left behind by a crash.
 */
const BLOCK = `${BEGIN}
# Adds a Prompt-Id trailer while an AI agent is working. Remove with "Chikaima: Remove Commit Hook".
(
  f=$(git rev-parse --git-path ${STATE_FILE}) || exit 0
  [ -n "$(find "$f" -mmin -2 2>/dev/null)" ] || exit 0
  sed '/^# -* >8 -*$/,$d' "$1" | grep -v '^#' | grep -q '[^[:space:]]' || exit 0
  id=$(head -n 1 "$f")
  [ -n "$id" ] && git interpret-trailers --in-place --if-exists addIfDifferent --trailer "Prompt-Id: $id" "$1"
) >/dev/null 2>&1 || true
${END}
`;

export class HookError extends Error {}

export async function hookPath(root: string): Promise<string> {
  return gitPath(root, "hooks/commit-msg");
}

export async function isHookInstalled(root: string): Promise<boolean> {
  return (await readFile(await hookPath(root), "utf8").catch(() => "")).includes(BEGIN);
}

export async function installHook(root: string): Promise<void> {
  const shared = await git(root, ["config", "--get", "core.hooksPath"]).then((out) => out.trim(), () => "");
  if (shared) {
    throw new HookError(`This repository keeps its hooks in "${shared}", which may be shared with other people or repositories, so Chikaima did not change it.`);
  }
  const path = await hookPath(root);
  const current = await readFile(path, "utf8").catch(() => null);
  if (current?.includes(BEGIN)) return;
  let next = `#!/bin/sh\n${BLOCK}`;
  if (current !== null) {
    if (!/^#!.*\b(sh|bash|zsh|dash)\b/.test(current)) throw new HookError("The existing commit-msg hook is not a shell script, so Chikaima did not change it.");
    // Goes first, because an existing hook may end with "exit 0".
    const firstLine = current.indexOf("\n") + 1 || current.length;
    const shebang = current.slice(0, firstLine);
    next = (shebang.endsWith("\n") ? shebang : `${shebang}\n`) + BLOCK + current.slice(firstLine);
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, next);
  await chmod(path, 0o755);
}

export async function uninstallHook(root: string): Promise<void> {
  const path = await hookPath(root);
  const current = await readFile(path, "utf8").catch(() => "");
  const start = current.indexOf(BEGIN);
  const end = current.indexOf(END);
  if (start < 0 || end < 0) return;
  const next = current.slice(0, start) + current.slice(end + END.length + 1);
  if (/^#!.*\s*$/.test(next.trim()) || next.trim() === "") await rm(path);
  else await writeFile(path, next);
}

/** Tells the hook which prompt is being worked on. Null when idle, or when several are and the answer is ambiguous. */
export async function writeActivePrompt(root: string, promptId: string | null): Promise<void> {
  const path = await gitPath(root, STATE_FILE);
  if (promptId === null) {
    await rm(path, { force: true });
    return;
  }
  await writeFile(`${path}.tmp`, `${promptId}\n`);
  await rename(`${path}.tmp`, path);
}
