import { access, constants, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

import * as vscode from "vscode";

import { ADAPTER_ID as CLAUDE } from "./adapters/claudeCode.ts";
import { ADAPTER_ID as CODEX } from "./adapters/codex.ts";

const suffix = process.platform === "win32" ? ".exe" : "";

const usable = (path: string) => access(path, constants.X_OK).then(() => true, () => false);

async function firstUsable(paths: string[]): Promise<string | null> {
  for (const path of paths) if (await usable(path)) return path;
  return null;
}

/** An editor started from the desktop may not see the PATH that a terminal does, so common places are checked too. */
const onPath = (name: string) =>
  [...(process.env.PATH ?? "").split(delimiter).filter(Boolean), join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"].map((folder) => join(folder, name + suffix));

/** Models to suggest. Any other name can still be typed. */
export async function suggestedModels(adapter: string): Promise<string[]> {
  if (adapter === CLAUDE) return ["opus", "sonnet", "haiku", "fable"];
  if (adapter !== CODEX) return [];
  try {
    // Codex keeps a list of what the signed-in account can use.
    const cache = JSON.parse(await readFile(join(process.env.CODEX_HOME || join(homedir(), ".codex"), "models_cache.json"), "utf8")) as { models?: Array<{ slug?: unknown; visibility?: unknown }> };
    return (cache.models ?? []).flatMap(({ slug, visibility }) => (typeof slug === "string" && visibility === "list" ? [slug] : []));
  } catch {
    return [];
  }
}

/** Finds an agent's program: the setting first, then an installed command, then the one inside the agent's own extension. */
export async function findExecutable(adapter: string): Promise<string | null> {
  const settings = vscode.workspace.getConfiguration("chikaima");
  if (adapter === CLAUDE) {
    const bundled = vscode.extensions.getExtension("anthropic.claude-code")?.extensionPath;
    return settings.get<string>("claudeCodePath") || firstUsable([...onPath("claude"), ...(bundled ? [join(bundled, "resources", "native-binary", `claude${suffix}`)] : [])]);
  }
  if (adapter === CODEX) {
    const extension = vscode.extensions.getExtension("openai.chatgpt")?.extensionPath;
    const platforms = extension ? await readdir(join(extension, "bin")).catch(() => []) : [];
    return settings.get<string>("codexPath") || firstUsable([...onPath("codex"), ...platforms.map((platform) => join(extension!, "bin", platform, `codex${suffix}`))]);
  }
  return null;
}
