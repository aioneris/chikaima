import { setImmediate as yieldToEditor } from "node:timers/promises";

import type { Event } from "vscode";

import type { ChikaimaApi, ChikaimaExports, RunEvent, RunInfo, RunsChange, SearchQuery, Tokens } from "../api/chikaima.d.ts";
import type { RunSummary, Store } from "./core/store.ts";

const PAGE = 2_000;

const tokens = ({ input, output, cacheRead, cacheWrite }: Tokens): Tokens => ({ input, output, cacheRead, cacheWrite });

const runInfo = (run: RunSummary): RunInfo => ({
  id: run.id, agent: run.adapter, agentVersion: run.agentVersion, title: run.title, startedAt: run.startedAt, lastActivityAt: run.lastAt, branch: run.branch, models: run.models,
  promptCount: run.promptCount, tokens: tokens(run), costUsd: run.costUsd, costIsPartial: run.costPartial, sharedBy: run.shared?.by ?? null,
});

/** Builds the public API. Everything is copied field by field, so internal changes cannot leak into it. */
export function createExports(
  source: { store: Store; fileHistory: (path: string) => Promise<ReturnType<Store["fileHistory"]>> } | null, onDidChangeRuns: Event<RunsChange>,
): ChikaimaExports {
  const store = source?.store;
  const api: ChikaimaApi = {
    version: 1,
    onDidChangeRuns,
    runs: async () => store?.runs().map(runInfo) ?? [],
    async run(id) {
      const head = store?.runHead(String(id));
      if (!store || !head) return undefined;
      const events: Array<RunEvent & { ord: number }> = [];
      for (let after = 0, more = true; more; ) {
        const page = store.runEvents(head.run.id, after, PAGE);
        for (const event of page.events) {
          events.push({
            id: event.id, promptId: event.promptId, parentId: event.parentId, at: event.ts, kind: event.kind, source: event.source, actor: { ...event.actor }, summary: event.summary,
            details: store.eventPayload(head.run.id, event.id) ?? {}, ord: event.ord,
          });
        }
        ({ last: after, more } = page);
        await yieldToEditor();
      }
      events.sort((a, b) => a.at - b.at || a.ord - b.ord);
      return {
        ...runInfo(head.run),
        prompts: head.prompts.map((prompt) => ({
          id: prompt.id, parentId: prompt.parentId, at: prompt.ts, actor: { ...prompt.actor }, title: prompt.title, text: store.promptText(head.run.id, prompt.id) ?? "", tokens: tokens(prompt),
        })),
        events: events.map(({ ord: _ord, ...event }) => event),
        commits: head.commits.map(({ sha, promptId, source }) => ({ sha, promptId, source })),
      };
    },
    async search(query: SearchQuery) {
      const { text, file, commit, actor, model, from, to } = query;
      const given = Object.fromEntries(Object.entries({ text, file, commit, actor, model, from, to }).filter(([, value]) => value !== undefined));
      return store?.search(given).hits.map((hit) => ({
        runId: hit.runId, id: hit.id, kind: hit.kind, at: hit.ts, runTitle: hit.runTitle, promptTitle: hit.promptTitle, actor: hit.actor, model: hit.model, source: hit.source,
        excerpt: hit.excerpt.map((part) => part.text).join(""),
      })) ?? [];
    },
    async fileHistory(path) {
      return (await source?.fileHistory(String(path)))?.map((entry) => ({
        runId: entry.runId, eventId: entry.id, at: entry.ts, kind: entry.kind, source: entry.source, actor: entry.actor, model: entry.model, promptTitle: entry.promptTitle,
        additions: entry.additions, deletions: entry.deletions, commit: entry.commit && { sha: entry.commit.sha, subject: entry.commit.subject, source: entry.commit.source },
      })) ?? [];
    },
    promptsForCommit: async (sha) => store?.commitPrompts(String(sha)).map(({ runId, promptId, title, source }) => ({ runId, promptId, title, source })) ?? [],
  };
  return {
    getAPI(version) {
      if (version !== 1) throw new Error(`Chikaima has no API version ${String(version)}. This release offers version 1.`);
      return Object.freeze(api);
    },
  };
}
