import { join } from "node:path";

import * as vscode from "vscode";

import { fileAt } from "../core/git.ts";

const SCHEME = "chikaima-git";

interface Location {
  root: string;
  ref: string;
  path: string;
}

/** Shows files as they were in a commit, without checking them out. */
export function registerSnapshots(): vscode.Disposable {
  return vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
    async provideTextDocumentContent(uri) {
      const { root, ref, path } = JSON.parse(uri.query) as Location;
      return (await fileAt(root, ref, path)) ?? "";
    },
  });
}

const uriFor = (location: Location) => vscode.Uri.from({ scheme: SCHEME, path: `/${location.path}`, query: JSON.stringify(location) });

export async function showChanges(root: string, before: string, after: string, title: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return void vscode.window.showInformationMessage("This agent did not change any files.");
  await vscode.commands.executeCommand("vscode.changes", title, paths.map((path) => [vscode.Uri.file(join(root, path)), uriFor({ root, ref: before, path }), uriFor({ root, ref: after, path })]));
}
