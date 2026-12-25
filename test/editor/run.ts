/**
 * Runs suite.cjs inside a real VS Code, with a temporary profile, project and agent log folder.
 * Set VSCODE_PATH to the VS Code executable if it is not in the usual place.
 */
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { git } from "../../src/core/git.ts";

const executable = process.env.VSCODE_PATH ?? (process.platform === "darwin" ? "/Applications/Visual Studio Code.app/Contents/MacOS/Code" : "code");
const directory = await realpath(await mkdtemp(join(tmpdir(), "chk-")));
const project = join(directory, "app");
const root = resolve(import.meta.dirname, "../..");

// Values inherited from an editor's own terminal would make the new window act as part of that editor.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(ELECTRON_|VSCODE_)/.test(key)));

let code = 1;
try {
  await mkdir(join(project, ".vscode"), { recursive: true });
  await writeFile(join(project, "notes.txt"), "hello\n");
  await writeFile(join(project, ".gitignore"), "ignored/\n");
  const checks = [{ name: "Unit tests", kind: "test", command: "echo fine" }, { name: "Lint", kind: "build", command: "echo bad && exit 3" }];
  await writeFile(join(project, ".vscode", "settings.json"), JSON.stringify({ "chikaima.checks": checks }));
  await git(project, ["init", "-q", "-b", "main"]);
  for (const [key, value] of [["user.name", "Ada"], ["user.email", "ada@example.com"], ["commit.gpgsign", "false"]]) await git(project, ["config", key!, value!]);

  // Program paths are machine settings, so they belong to the profile and not the project.
  const agent = join(root, "test/fixtures/fake-agent.mjs");
  await mkdir(join(directory, "u", "User"), { recursive: true });
  await writeFile(join(directory, "u", "User", "settings.json"), JSON.stringify({ "chikaima.claudeCodePath": agent, "chikaima.codexPath": agent }));

  const extra = process.env.CHIKAIMA_EDITOR_ARGS?.split(" ") ?? [];
  const child = spawn(
    executable,
    [project, `--extensionDevelopmentPath=${root}`, `--extensionTestsPath=${join(root, "test/editor/suite.cjs")}`, `--user-data-dir=${join(directory, "u")}`,
      `--extensions-dir=${join(directory, "x")}`, "--disable-extensions", "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes", "--disable-updates", "--use-inmemory-secretstorage", ...extra],
    { env: { ...env, CLAUDE_CONFIG_DIR: join(directory, "claude"), CODEX_HOME: join(directory, "codex"), CHIKAIMA_WORKTREES: join(directory, "w"), CHIKAIMA_TEST_PROJECT: project }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  child.stderr.on("data", (data) => (output += data));
  const timer = setTimeout(() => child.kill(), Number(process.env.CHIKAIMA_TIMEOUT_MS ?? 50_000));
  code = await new Promise((done) => child.on("close", (status) => done(status ?? 1)));
  clearTimeout(timer);
  console.log(output.split("\n").filter((line) => /^(\[suite\]|\w*Error\b|\s+at .*suite\.cjs|[+-] )/.test(line)).join("\n"));
  if (process.env.CHIKAIMA_KEEP_LOGS) await cp(join(directory, "u", "logs"), process.env.CHIKAIMA_KEEP_LOGS, { recursive: true });
} finally {
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(code === 0 ? "Editor tests passed" : `Editor tests failed (${code})`);
process.exitCode = code;
