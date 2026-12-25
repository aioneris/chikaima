import { randomUUID } from "node:crypto";

import { stableId } from "./ids.ts";
import type { Store } from "./store.ts";
import type { Actor, EventKind, Source } from "./types.ts";

/** What a person can say about a prompt's result, a changed file or a commit. */
export const DECISIONS = ["approval", "rejection", "comment", "withdrawal"] as const;
export type Decision = (typeof DECISIONS)[number];

export interface Standing {
  decision: "approval" | "rejection";
  name: string;
  ts: number;
  /** Who shared the file this came from, if it was not entered here. */
  via: string | null;
  /** The agent changed files under this prompt after the decision. */
  outdated: boolean;
}

interface ReviewedEvent {
  promptId: string | null;
  ts: number;
  kind: EventKind;
  source: Source;
  actor: Actor;
  facts: Record<string, unknown>;
}

/** Each person's current decision on each thing they reviewed. Later decisions replace earlier ones. */
export function standings(prompts: Array<{ id: string; parentId: string | null }>, events: ReviewedEvent[]): Record<string, Standing[]> {
  const targets = new Map<string, Map<string, Standing>>();
  for (const { kind, ts, actor, facts } of events) {
    if (facts.review !== true || typeof facts.target !== "string" || kind === "comment") continue;
    const people = targets.get(facts.target) ?? new Map<string, Standing>();
    targets.set(facts.target, people);
    const via = (facts.via as { by?: string } | undefined)?.by ?? null;
    // The same name arriving in a file must not replace a decision made here.
    const person = JSON.stringify([actor.name, via]);
    if (kind === "withdrawal") people.delete(person);
    else if (kind === "approval" || kind === "rejection") people.set(person, { decision: kind, name: actor.name, ts, via, outdated: false });
  }
  if (targets.size === 0) return {};

  const parents = new Map(prompts.map((prompt) => [prompt.id, prompt.parentId]));
  for (const event of events) {
    if (event.kind !== "file_change") continue;
    for (let id = event.promptId; id; id = parents.get(id) ?? null) {
      for (const standing of targets.get(id)?.values() ?? []) if (event.ts > standing.ts) standing.outdated = true;
    }
  }
  return Object.fromEntries([...targets].filter(([, people]) => people.size > 0).map(([target, people]) => [target, [...people.values()]]));
}

const WORDS: Record<Decision, string> = { approval: "Approved", rejection: "Rejected", comment: "Commented on", withdrawal: "Withdrew the review of" };

/** Adds a review to the history. The target is a prompt, a changed file or a commit in that run. */
export function addReview(store: Store, runId: string, target: string, decision: Decision, text: string, human: Actor): void {
  const run = store.runInfo(runId);
  const found = store.reviewTarget(runId, target);
  if (!run || !found) throw new Error("This can no longer be reviewed, because it is not in the history.");
  store.append(run, [{
    type: "event", id: stableId("ev", randomUUID()), ts: Date.now(), ord: Number.MAX_SAFE_INTEGER, kind: decision,
    promptId: found.promptId, parentEventId: found.kind === "prompt" ? null : target, actor: human, source: "human-entered",
    summary: text.trim().split("\n")[0]!.slice(0, 200) || `${WORDS[decision]} ${found.kind === "prompt" ? "this prompt's result" : found.kind === "commit" ? "this commit" : "this change"}`,
    payload: { review: true, target, ...(text.trim() ? { text: text.trim() } : {}) },
  }]);
}
