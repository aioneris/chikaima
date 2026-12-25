import { randomBytes } from "node:crypto";

import * as vscode from "vscode";

export interface PageOptions {
  viewType: string;
  title: string;
  /** Script in media/, without the extension. */
  script: string;
  body: string;
}

export function createPage(extensionUri: vscode.Uri, options: PageOptions): vscode.WebviewPanel {
  const media = vscode.Uri.joinPath(extensionUri, "media");
  const panel = vscode.window.createWebviewPanel(options.viewType, options.title, vscode.ViewColumn.Active, {
    enableScripts: true,
    localResourceRoots: [media],
    retainContextWhenHidden: true,
  });
  panel.iconPath = vscode.Uri.joinPath(media, "icon.svg");
  const { webview } = panel;
  const nonce = randomBytes(16).toString("base64");
  const uri = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, name)).toString();
  // The page loads later, so the caller can still subscribe to its first message.
  webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${uri("style.css")}">
<title>Chikaima</title>
</head>
<body>
${options.body}
<script nonce="${nonce}" src="${uri("common.js")}"></script>
<script nonce="${nonce}" src="${uri(`${options.script}.js`)}"></script>
</body>
</html>`;
  return panel;
}
