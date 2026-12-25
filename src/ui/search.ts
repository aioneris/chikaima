import * as vscode from "vscode";

import type { SearchQuery } from "../core/search.ts";
import type { Store } from "../core/store.ts";
import { createPage } from "./page.ts";

type Fields = Partial<Record<"text" | "file" | "commit" | "actor" | "model" | "from" | "to", string>>;
type Message = { type: "ready" } | { type: "search"; id: number; query: Fields } | { type: "open"; runId: string; id: string };

/** Turns form values into a query. Dates are whole days in the person's own time zone, and "to" includes that day. */
export function toQuery(fields: Fields): SearchQuery {
  const day = (value: string | undefined, offset: number) => {
    const match = /^(\d{4})-(\d\d)-(\d\d)$/.exec(value ?? "");
    return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + offset).getTime() : undefined;
  };
  const query: SearchQuery = {};
  for (const name of ["text", "file", "commit", "actor", "model"] as const) if (fields[name]?.trim()) query[name] = fields[name].trim();
  const from = day(fields.from, 0);
  const to = day(fields.to, 1);
  if (from !== undefined) query.from = from;
  if (to !== undefined) query.to = to;
  return query;
}

export class SearchPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private readonly store: Store;
  private readonly extensionUri: vscode.Uri;
  private readonly openRun: (runId: string, id: string) => void;

  constructor(store: Store, extensionUri: vscode.Uri, openRun: (runId: string, id: string) => void) {
    this.store = store;
    this.extensionUri = extensionUri;
    this.openRun = openRun;
  }

  open(): void {
    if (this.panel) {
      this.panel.reveal();
      void this.panel.webview.postMessage({ type: "focus" });
      return;
    }
    const panel = createPage(this.extensionUri, {
      viewType: "chikaima.search", title: "Search Agent History", script: "search",
      body: `<h1>Search agent history</h1><form id="form"></form><main id="results"></main>`,
    });
    this.panel = panel;
    panel.onDidDispose(() => (this.panel = undefined));
    panel.webview.onDidReceiveMessage((message: Message) => {
      if (message.type === "ready") this.refresh();
      else if (message.type === "open") this.openRun(message.runId, message.id);
      else {
        const query = toQuery(message.query);
        void panel.webview.postMessage({ type: "results", id: message.id, results: this.store.search(query), filtered: Object.keys(query).length > 0 });
      }
    });
  }

  /** Reloads the filter choices, which makes the page search again. */
  refresh(): void {
    const { actors, models } = this.store.searchChoices();
    void this.panel?.webview.postMessage({ type: "choices", actor: actors, model: models });
  }

  dispose(): void {
    this.panel?.dispose();
  }
}
