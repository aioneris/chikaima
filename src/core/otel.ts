import { createHash } from "node:crypto";

import { FACTS, type Detail, type ExportedRun } from "./share.ts";

/**
 * Writes runs as OpenTelemetry traces: one JSON object per line, as the OTLP file format asks.
 * Names follow the GenAI semantic conventions v0.1.0, which are still marked "Development". Anything they have no
 * name for, such as cost and human approval, is under `chikaima.`.
 */

type Any =
  | { stringValue: string } | { boolValue: boolean } | { intValue: string } | { doubleValue: number }
  | { arrayValue: { values: Any[] } } | { kvlistValue: { values: Attribute[] } } | Record<string, never>;
interface Attribute { key: string; value: Any }
interface Span {
  traceId: string; spanId: string; parentSpanId?: string; name: string; kind: number;
  startTimeUnixNano: string; endTimeUnixNano: string; attributes: Attribute[];
  events: Array<{ timeUnixNano: string; name: string; attributes: Attribute[] }>;
  status?: { code: number };
}
type Prompt = ExportedRun["prompts"][number];
type Event = ExportedRun["events"][number];
type Usage = ExportedRun["usage"][number];

/** Readers limit how long a line may be; the OpenTelemetry Collector stops at 1 MiB unless told otherwise. */
const LINE_LENGTH = 500_000;
const INTERNAL = 1;
const CLIENT = 3;
const ERROR = 2;
const AGENTS: Record<string, { name: string; provider: string }> = {
  "claude-code": { name: "Claude Code", provider: "anthropic" },
  codex: { name: "Codex", provider: "openai" },
};

function any(value: unknown): Any {
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") return Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(any) } };
  if (value && typeof value === "object") return { kvlistValue: { values: Object.entries(value).map(([key, entry]) => ({ key, value: any(entry) })) } };
  return {};
}
/** Unknown values are left out, never filled in. */
const attributes = (values: Record<string, unknown>): Attribute[] =>
  Object.entries(values).filter(([, value]) => value !== null && value !== undefined).map(([key, value]) => ({ key, value: any(value) }));
const nanos = (ms: number) => `${ms}000000`;
/** The same run always gets the same ids, so sending it twice does not look like two runs. */
const hex = (length: number, ...parts: string[]) => createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, length);
const snake = (name: string) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

function group<T>(items: T[], key: (item: T) => string | null): Map<string | null, T[]> {
  const groups = new Map<string | null, T[]>();
  for (const item of items) {
    const list = groups.get(key(item));
    if (list) list.push(item);
    else groups.set(key(item), [item]);
  }
  return groups;
}

/** The run must already have been through `prepare`. */
export function toOtlp(exported: ExportedRun, detail: Detail, version: string): string {
  const { run, prompts, events, usage } = exported;
  const agent = AGENTS[run.adapter] ?? { name: run.adapter, provider: null };
  const reported = events.find((event) => event.actor.type === "agent" && event.actor.provider)?.actor.provider ?? null;
  const conversation = { "gen_ai.conversation.id": run.sessionKey };
  const spans: Span[] = [];

  const promptIds = new Set(prompts.map((prompt) => prompt.id));
  const promptOf = (id: string | null) => (id && promptIds.has(id) ? id : null);
  const eventsBy = group(events, (event) => promptOf(event.promptId));
  const usageBy = group(usage, (entry) => promptOf(entry.promptId));
  const nested = group(prompts, (prompt) => promptOf(prompt.parentId));
  const byId = new Map(events.map((event) => [event.id, event]));

  /** The tool call that an event is part of, if any. */
  const callOf = (event: Event): Event | null => {
    const seen = new Set<string>();
    for (let current: Event | undefined = event; current && !seen.has(current.id); current = current.parentId ? byId.get(current.parentId) : undefined) {
      if (current.kind === "tool_call") return current;
      seen.add(current.id);
    }
    return null;
  };

  const spanEvent = (event: Event) => ({
    timeUnixNano: nanos(event.ts),
    name: `chikaima.${event.kind}`,
    attributes: attributes({
      "chikaima.source": event.source,
      "chikaima.actor.type": event.actor.type,
      "chikaima.actor.name": event.actor.name,
      "chikaima.summary": event.summary,
      ...Object.fromEntries(FACTS.filter((key) => key in event.payload).map((key) => [`chikaima.${snake(key)}`, event.payload[key]])),
      ...(detail === "full" ? Object.fromEntries(["text", "message", "body", "diff", "command", ...(event.kind === "test_result" ? ["output"] : [])].filter((key) => event.payload[key]).map((key) => [`chikaima.${key}`, event.payload[key]])) : {}),
    }),
  });

  /** Adds the spans for a group of events and usage. Returns the moment of the last one. */
  const fill = (owner: Span, own: Event[], used: Usage[], subagents: Prompt[]): number => {
    const { traceId } = owner;
    let last = 0;
    const calls = new Map<string, Span>();
    const byCall = group(own, (event) => callOf(event)?.id ?? null);
    for (const call of own) {
      if (call.kind !== "tool_call") continue;
      const effects = (byCall.get(call.id) ?? []).filter((event) => event !== call);
      const results = effects.filter((event) => event.kind === "tool_result" || event.kind === "command");
      const failed = results.some((event) => event.payload.ok === false);
      const outputs = results.map((event) => event.payload.output).filter((output) => typeof output === "string");
      const tool = String(call.payload.tool ?? "unknown");
      const span: Span = {
        traceId, spanId: hex(16, "span", call.id), parentSpanId: owner.spanId, name: `execute_tool ${tool}`, kind: INTERNAL,
        startTimeUnixNano: nanos(call.ts), endTimeUnixNano: nanos(Math.max(call.ts, ...results.map((event) => event.ts))),
        attributes: attributes({
          "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": tool, "gen_ai.agent.name": agent.name, ...conversation,
          "error.type": failed ? "_OTHER" : null,
          "gen_ai.tool.call.arguments": detail === "full" ? call.payload.input : null,
          "gen_ai.tool.call.result": detail === "full" && outputs.length > 0 ? { value: outputs.length === 1 ? outputs[0] : outputs } : null,
          "chikaima.source": call.source,
          // Without this, a call whose result was never seen would look instant.
          "chikaima.result.known": results.length > 0,
        }),
        events: effects.filter((event) => event.kind !== "tool_result").map(spanEvent),
        ...(failed ? { status: { code: ERROR } } : {}),
      };
      calls.set(call.id, span);
      spans.push(span);
    }
    for (const event of own) {
      if (!isReview(event)) last = Math.max(last, event.ts);
      const inCall = calls.has(callOf(event)?.id ?? "");
      if (!inCall && !(event.kind === "response" && detail === "full")) owner.events.push(spanEvent(event));
    }
    for (const entry of used) {
      last = Math.max(last, entry.ts);
      const { inputTokens: input, cacheReadTokens: read, cacheWriteTokens: write } = entry;
      spans.push({
        // Agents log when a reply arrived, not when it was asked for, so these spans have no length.
        traceId, spanId: hex(16, "span", entry.id), parentSpanId: owner.spanId, name: "chat", kind: CLIENT, startTimeUnixNano: nanos(entry.ts), endTimeUnixNano: nanos(entry.ts),
        attributes: attributes({
          "gen_ai.operation.name": "chat", "gen_ai.provider.name": reported ?? agent.provider, ...conversation, "gen_ai.response.model": entry.model,
          // The convention counts cached tokens as input. Chikaima keeps them apart.
          "gen_ai.usage.input_tokens": input === null ? null : input + (read ?? 0) + (write ?? 0),
          "gen_ai.usage.output_tokens": entry.outputTokens, "gen_ai.usage.cache_read.input_tokens": read, "gen_ai.usage.cache_write.input_tokens": write,
          "chikaima.source": entry.source, "chikaima.provider.source": reported ? "reported" : "inferred", "chikaima.duration.known": false, "chikaima.cost_usd": entry.costUsd,
        }),
        events: [],
      });
    }
    for (const prompt of subagents) last = Math.max(last, invocation(prompt, traceId, calls.get(prompt.parentEventId ?? "")?.spanId ?? owner.spanId));
    return last;
  };

  const invocation = (prompt: Prompt, traceId: string, parentSpanId: string | null): number => {
    const own = eventsBy.get(prompt.id) ?? [];
    const used = usageBy.get(prompt.id) ?? [];
    const total = (pick: (entry: Usage) => number | null) => {
      const known = used.map(pick).filter((value) => value !== null);
      return known.length > 0 ? known.reduce((sum, value) => sum + value, 0) : null;
    };
    const replies = own.filter((event) => event.kind === "response" && typeof event.payload.text === "string");
    const span: Span = {
      traceId, spanId: hex(16, "span", prompt.id), ...(parentSpanId ? { parentSpanId } : {}), name: `invoke_agent ${agent.name}`, kind: INTERNAL,
      startTimeUnixNano: nanos(prompt.ts), endTimeUnixNano: nanos(prompt.ts), events: [],
      attributes: attributes({
        "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": agent.name, ...conversation,
        "gen_ai.usage.input_tokens": total((entry) => (entry.inputTokens === null ? null : entry.inputTokens + (entry.cacheReadTokens ?? 0) + (entry.cacheWriteTokens ?? 0))),
        "gen_ai.usage.output_tokens": total((entry) => entry.outputTokens),
        "gen_ai.input.messages": detail === "full" && prompt.text !== null ? [{ role: "user", parts: [{ type: "text", content: prompt.text }] }] : null,
        "gen_ai.output.messages": detail === "full" && replies.length > 0 ? replies.map((reply) => ({ role: "assistant", parts: [{ type: "text", content: reply.payload.text }] })) : null,
        "chikaima.prompt.id": prompt.id, "chikaima.actor.type": prompt.actor.type, "chikaima.actor.name": prompt.actor.name,
      }),
    };
    spans.push(span);
    const last = Math.max(prompt.ts, fill(span, own, used, nested.get(prompt.id) ?? []));
    span.endTimeUnixNano = nanos(last);
    return last;
  };

  // Each prompt is its own trace, joined by the conversation id: a session can stay open for days.
  for (const prompt of nested.get(null) ?? []) invocation(prompt, hex(32, "trace", prompt.id), null);

  const loose = eventsBy.get(null) ?? [];
  const looseUsage = usageBy.get(null) ?? [];
  if (loose.length + looseUsage.length > 0) {
    const start = nanos([...loose, ...looseUsage].reduce((min, entry) => Math.min(min, entry.ts), Infinity));
    const span: Span = {
      traceId: hex(32, "trace", run.id), spanId: hex(16, "span", run.id), name: "chikaima.session", kind: INTERNAL, startTimeUnixNano: start, endTimeUnixNano: start, events: [],
      attributes: attributes(conversation),
    };
    spans.push(span);
    const last = fill(span, loose, looseUsage, []);
    if (last > 0) span.endTimeUnixNano = nanos(last);
  }

  const resource = { attributes: attributes({ "service.name": run.adapter, "service.version": run.agentVersion, "chikaima.run.id": run.id, "chikaima.branch": run.branch, "chikaima.detail": detail }) };
  const line = (batch: string[]) => `{"resourceSpans":[{"resource":${JSON.stringify(resource)},"scopeSpans":[{"scope":${JSON.stringify({ name: "chikaima", version })},"spans":[${batch.join(",")}]}]}]}\n`;
  const lines: string[] = [];
  let batch: string[] = [];
  let size = 0;
  for (const span of spans) {
    const text = JSON.stringify(span);
    if (batch.length > 0 && size + text.length > LINE_LENGTH) {
      lines.push(line(batch));
      batch = [];
      size = 0;
    }
    batch.push(text);
    size += text.length;
  }
  if (batch.length > 0) lines.push(line(batch));
  return lines.join("");
}

const isReview = (event: Event) => event.payload.review === true;
