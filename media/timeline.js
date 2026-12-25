// @ts-check
(() => {
  const { el, vscode, diffStat, clock, labels, duration, tokenText, tokenDetail, agentNames, moment } = ui;
  const header = /** @type {HTMLElement} */ (document.getElementById("header"));
  const timeline = /** @type {HTMLElement} */ (document.getElementById("timeline"));

  /** @type {any} */ let view = null;
  /** @type {string | null} */ let cwd = null;
  let me = "";
  /** Entries that arrived but are not shown yet, because more are coming. @type {any[]} */ let arriving = [];
  let loading = true;
  /** Asked for before it arrived. @type {string | null} */ let wanted = null;
  /** How many of the newest entries of a long prompt to draw. @type {Map<string | null, number>} */ const drawn = new Map();
  /** @type {Set<string>} */ const open = new Set();
  /** @type {Set<string>} */ const closed = new Set();
  /** @type {Map<string, any>} */ const details = new Map();
  let filter = "all";
  /** The entry someone asked to see. @type {string | null} */ let revealed = null;

  const FILTERS = [
    ["all", "Everything"],
    ["files", "Files"],
    ["checks", "Commands & tests"],
    ["commits", "Commits"],
    ["people", "People"],
    ["problems", "Problems"],
  ];
  const METHODS = {
    trailer: "matched by Prompt-Id in the commit message",
    "command-output": "matched by the agent's git output",
    files: "matched by the files it changed",
    time: "matched by time only",
  };


  /** @param {any} a @param {any} b */
  const before = (a, b) => a.ts < b.ts || (a.ts === b.ts && a.ord < b.ord);
  /** @param {string} path */
  const shortPath = (path) => (cwd && (path.startsWith(cwd + "/") || path.startsWith(cwd + "\\")) ? path.slice(cwd.length + 1) : path);
  /** One label for several values. @param {string[]} sources */
  const mixed = (sources) => (sources.every((source) => source === sources[0]) ? sources[0] : "partly inferred");

  /** @param {any[]} events */
  function fileTotals(events) {
    const files = new Set();
    let additions = 0;
    let deletions = 0;
    let unknown = 0;
    let estimated = false;
    for (const event of events) {
      if (event.kind !== "file_change") continue;
      files.add(event.facts.path);
      if (event.facts.additions === null && event.facts.deletions === null) unknown++;
      additions += event.facts.additions ?? 0;
      deletions += event.facts.deletions ?? 0;
      if (event.source === "estimated") estimated = true;
    }
    return { count: files.size, additions, deletions, unknown, estimated };
  }

  /** Whether a decision is about this entry, in a word. @param {string} id */
  function verdict(id) {
    /** @type {any[]} */ const all = view.reviews[id] ?? [];
    if (all.length === 0) return null;
    const names = (/** @type {any[]} */ list) => list.map((entry) => `${entry.name}${entry.via ? ` (in a file from ${entry.via})` : ""}, ${moment(entry.ts)}`).join("\n");
    const rejected = all.filter((entry) => entry.decision === "rejection");
    if (rejected.length > 0) return el("span", { class: "del", title: names(rejected) }, "rejected");
    const stale = all.every((entry) => entry.outdated);
    return el("span", { class: stale ? "warn" : "add", title: names(all) }, stale ? "changed since approval" : "approved");
  }

  /** Who decided what, and the buttons to add your own decision. @param {string} id */
  function reviewBar(id) {
    /** @type {any[]} */ const all = view.reviews[id] ?? [];
    const mine = all.find((entry) => entry.name === me && !entry.via);
    const act = (/** @type {string} */ decision, /** @type {string} */ label) =>
      el("button", { class: "link", "data-id": `${decision}:${id}`, onclick: () => vscode.postMessage({ type: "review", target: id, decision }) }, label);
    return el("p", { class: "review" },
      all.map((entry) => el("span", {}, el("span", { class: entry.decision === "approval" ? "add" : "del" }, entry.decision === "approval" ? "Approved" : "Rejected"),
        ` by ${entry.name}${entry.via ? ` in a file from ${entry.via}` : ""}`, entry.outdated && el("span", { class: "warn" }, ", files changed since"))),
      (mine?.decision !== "approval" || mine.outdated) && act("approval", "Approve"), mine?.decision !== "rejection" && act("rejection", "Reject"), act("comment", "Comment"), mine && act("withdrawal", "Withdraw my review"));
  }

  function reviewTotals() {
    const top = view.prompts.filter((/** @type {any} */ prompt) => !prompt.parentId && prompt.actor.type === "human");
    const states = top.map((/** @type {any} */ prompt) => view.reviews[prompt.id] ?? []);
    const rejected = states.filter((/** @type {any[]} */ all) => all.some((entry) => entry.decision === "rejection")).length;
    const approved = states.filter((/** @type {any[]} */ all) => all.length > 0 && all.every((entry) => entry.decision === "approval") && !all.every((entry) => entry.outdated)).length;
    if (Object.keys(view.reviews).length === 0) return ["Review", "Not reviewed", "", "Open a prompt to approve or reject its result."];
    return ["Review", [`${approved} of ${top.length} approved`, rejected && `${rejected} rejected`].filter(Boolean).join(", "), "human-entered", "Counts decisions about whole prompts. Files and commits can also be reviewed one by one."];
  }

  function renderHeader() {
    const { run, events, commits } = view;
    const files = fileTotals(events);
    const checks = events.filter((/** @type {any} */ event) => event.kind === "test_result");
    const passed = checks.filter((/** @type {any} */ event) => event.facts.ok === true).length;
    const failed = checks.filter((/** @type {any} */ event) => event.facts.ok === false).length;
    const unclear = checks.length - passed - failed;
    const shas = new Set(commits.map((/** @type {any} */ link) => link.sha));

    const facts = [
      ["Tokens", tokenText(run), run.input === null ? "" : "reported", tokenDetail(run)],
      ["Cost", run.costUsd === null ? "Not reported" : `$${run.costUsd.toFixed(2)}${run.costPartial ? " or more" : ""}`, run.costUsd === null ? "" : "reported, whole session",
        run.costUsd === null ? `${agentNames[run.adapter] ?? "This agent"} ${run.adapter === "codex" ? "does not report cost" : "reports cost when a session ends"}. Chikaima does not guess it.` : "Claude Code reports cost for a whole session, not for each prompt."],
      ["Files", files.count === 0 ? "None changed" : el("span", {}, `${files.count} · `, diffStat(files.additions, files.deletions)),
        files.unknown > 0 ? `${files.unknown} of unknown size` : files.count === 0 ? "" : files.estimated ? "partly estimated" : "reported", ""],
      ["Checks", checks.length === 0 ? "None seen" : [passed && `${passed} passed`, failed && `${failed} failed`, unclear && `${unclear} unclear`].filter(Boolean).join(", "),
        checks.length === 0 ? "" : mixed(checks.map((/** @type {any} */ event) => event.source)), ""],
      ["Commits", shas.size === 0 ? "None linked" : String(shas.size), shas.size === 0 ? "" : mixed(commits.map((/** @type {any} */ link) => link.source)), ""],
      reviewTotals(),
    ];

    header.replaceChildren(
      el("h1", {}, run.title),
      el("p", { class: "muted" }, [
        `${agentNames[run.adapter] ?? run.adapter}${run.agentVersion ? ` ${run.agentVersion}` : ""}`, run.models.join(", ") || "model not reported", run.branch,
        new Date(run.startedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }), `${duration(run.lastAt - run.startedAt)} from first to last activity`,
      ].filter(Boolean).join(" · ")),
      ...(!run.shared ? [] : [el("p", { class: "shared" }, `Shared by ${run.shared.by}, exported ${moment(run.shared.exportedAt)}. This is their copy, and Chikaima can't check whether it was edited.`,
        run.shared.detail === "activity" && " They left out prompts, replies, code, commands and output.")]),
      el("dl", {}, facts.map(([name, value, source, title]) => el("div", { title: title || null }, el("dt", {}, name), el("dd", {}, value), el("dd", { class: "source" }, source)))),
      el("div", { class: "toolbar" },
        el("div", { class: "filters", role: "group", "aria-label": "Show" },
          FILTERS.map(([id, label]) => el("button", { "aria-pressed": String(filter === id), onclick: () => { filter = /** @type {string} */ (id); render(); } }, label))),
        el("div", { class: "filters" }, el("button", { onclick: () => vscode.postMessage({ type: "export" }) }, "Export"),
          !run.shared && el("button", { class: "primary", onclick: () => vscode.postMessage(view.comparisonId ? { type: "comparison", id: view.comparisonId } : { type: "checks" }) }, view.comparisonId ? "Open comparison" : "Run checks"))),
    );
  }

  /** @param {any} event */
  function matches(event) {
    switch (filter) {
      case "files": return event.kind === "file_change" || event.kind === "human_edit";
      case "checks": return event.kind === "command" || event.kind === "test_result";
      case "commits": return event.kind === "commit";
      case "people": return ["human_edit", "approval", "rejection", "comment", "withdrawal", "interrupted"].includes(event.kind);
      case "problems": return event.kind === "error" || event.kind === "gap" || event.kind === "rejection" || event.facts.ok === false;
      default: return true;
    }
  }

  /** @param {any} event */
  function status(event) {
    const { facts, kind } = event;
    if (kind === "file_change" || kind === "human_edit") {
      return [(facts.operation === "create" || facts.operation === "delete") && el("span", { class: "muted" }, facts.operation === "create" ? "new" : "deleted"), kind === "file_change" && diffStat(facts.additions, facts.deletions)];
    }
    if (kind === "test_result") return facts.ok === null ? el("span", { class: "warn" }, "unclear") : facts.ok ? el("span", { class: "add" }, "passed") : el("span", { class: "del" }, "failed");
    if (facts.ok === false) return el("span", { class: "del" }, typeof facts.exitCode === "number" ? `exit ${facts.exitCode}` : "failed");
    if (facts.background) return el("span", { class: "muted" }, "in background");
    if (kind === "commit") return el("code", {}, facts.sha.slice(0, 8));
    return null;
  }

  /** @param {string} id @param {"prompt" | "event"} of */
  function toggle(id, of) {
    if (open.delete(id)) return render();
    open.add(id);
    if (!details.has(id)) vscode.postMessage({ type: "detail", id, of });
    render();
  }

  /** @param {string} text @param {string} [title] */
  const block = (text, title) => el("div", { class: "block" }, title && el("div", { class: "source" }, title), el("pre", { tabindex: "0" }, text));

  /** @param {string} diff */
  function diffBlock(diff) {
    const lines = diff.split("\n").map((line) =>
      el("span", { class: line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "line-add" : line.startsWith("-") ? "line-del" : "" }, `${line}\n`));
    return el("pre", { class: "diff", tabindex: "0" }, lines);
  }

  /** @param {any} event */
  function detail(event) {
    const payload = details.get(event.id);
    if (payload === undefined) return el("p", { class: "muted" }, "Loading…");
    if (payload === null) return el("p", { class: "muted" }, "This is no longer in the history.");
    const parts = [];
    const { facts, kind } = event;
    if (kind === "file_change" || kind === "commit") parts.push(reviewBar(event.id));
    if (payload.text) parts.push(block(payload.text));
    if (facts.review && facts.via) parts.push(el("p", { class: "muted" }, `This review came in a file from ${facts.via.by}. Chikaima can't check who wrote it.`));
    if (payload.message) parts.push(block(payload.message));
    if (payload.command) parts.push(block(payload.command, "Command"));
    else if (payload.input && Object.keys(payload.input).length > 0) parts.push(block(JSON.stringify(payload.input, null, 2), "Input"));
    if (payload.output) parts.push(block(payload.output, "Output"));
    if (kind === "file_change" || kind === "human_edit") {
      parts.push(el("p", {}, el("button", { class: "link", onclick: () => vscode.postMessage({ type: "openFile", path: facts.path }) }, "Open file"), " · ",
        el("button", { class: "link", onclick: () => vscode.postMessage({ type: "fileHistory", path: facts.path }) }, "File history")));
      if (payload.diff) parts.push(diffBlock(payload.diff));
      else if (view.run.shared?.detail === "activity") parts.push(el("p", { class: "muted" }, "The code was not shared."));
      else if (kind === "file_change") parts.push(el("p", { class: "muted" }, "The agent did not report this change. Chikaima saw it on disk, so it has no diff."));
      if (facts.candidates > 1) parts.push(el("p", { class: "warn" }, `${facts.candidates} runs were active, so any of them could have made this change.`));
      if (kind === "human_edit") parts.push(el("p", { class: "muted" }, "Saved from the editor. A formatter or another extension could also have made this change."));
    }
    if (kind === "commit") {
      const how = /** @type {Record<string, string>} */ (METHODS)[facts.method];
      parts.push(el("p", { class: "muted" }, `By ${facts.author}. Link ${facts.linkSource}: ${how}. `, el("button", { class: "link", onclick: () => vscode.postMessage({ type: "copy", text: facts.sha }) }, "Copy SHA")));
      if (payload.body) parts.push(block(payload.body));
      parts.push(el("ul", { class: "files" }, (facts.files ?? []).map((/** @type {any} */ file) => el("li", {}, el("span", {}, file.path), diffStat(file.additions, file.deletions)))));
    }
    if (kind === "gap") parts.push(el("p", { class: "muted" }, facts.reason === "limit" ? `Activity up to ${new Date(facts.to).toLocaleString()} was deleted, because it passed the limit in your settings. Import this session to get it back, if the agent still has it.` : `Recording was off from ${new Date(facts.from).toLocaleString()} to ${new Date(facts.to).toLocaleString()}. Import this session to fill the gap.`));
    if (kind === "test_result" && facts.ok === null) parts.push(el("p", { class: "muted" }, "The command's exit status does not show whether this check passed."));
    if (facts.scope) parts.push(el("p", { class: "muted" }, `Scope: ${facts.scope}`));
    return parts.length > 0 ? parts : el("p", { class: "muted" }, "Nothing more was recorded.");
  }

  /** @param {any} event @param {any[]} nested @param {any} [result] The outcome of a tool call, shown in the same row. */
  function row(event, nested, result) {
    const isOpen = open.has(event.id);
    const path = event.facts.path;
    const who = event.actor.type === "human" ? event.actor.name : event.actor.type === "system" && event.kind === "file_change" ? "source unknown" : null;
    return el("li", { class: `event ${event.kind}${revealed === event.id || (result && revealed === result.id) ? " revealed" : ""}` },
      el("button", { class: "row", "data-id": event.id, "aria-expanded": String(isOpen), onclick: () => {
        if (result && !details.has(result.id)) vscode.postMessage({ type: "detail", id: result.id, of: "event" });
        toggle(event.id, "event");
      } },
        el("time", {}, clock(event.ts)),
        el("span", { class: "kind" }, event.kind === "test_result" && event.facts.category === "build" ? "Build" : labels[event.kind] ?? event.kind),
        el("span", { class: "summary" }, path ? shortPath(path) : cwd ? event.summary.replaceAll(`${cwd}/`, "") : event.summary),
        el("span", { class: "status" }, verdict(event.id), status(result ?? event), who && el("span", { class: "muted" }, who)),
        el("span", { class: "source" }, event.kind === "commit" ? event.facts.linkSource : event.source)),
      isOpen && el("div", { class: "detail" }, detail(event), result && detail(result)),
      nested.length > 0 && el("ol", {}, nested));
  }

  /** @param {any} prompt @param {any} index @param {boolean} latest */
  function promptSection(prompt, index, latest) {
    const events = index.events.get(prompt.id) ?? [];
    const inside = index.all(prompt.id);
    const files = fileTotals(inside);
    const isOpen = filter !== "all" || open.has(prompt.id) || (latest && !closed.has(prompt.id));
    const last = inside.reduce((/** @type {number} */ max, /** @type {any} */ event) => (event.facts.review ? max : Math.max(max, event.ts)), prompt.ts);
    const rows = isOpen ? eventRows(events, index, index.unplaced.get(prompt.id) ?? []) : [];
    if (filter !== "all" && rows.length === 0) return null;
    const full = `text:${prompt.id}`;

    return el("section", { class: prompt.parentId || prompt.actor.type === "agent" ? "prompt sub" : "prompt" },
      el("button", {
        class: "prompt-head", "data-id": prompt.id, "aria-expanded": String(isOpen),
        onclick: () => {
          if (isOpen) { open.delete(prompt.id); closed.add(prompt.id); } else { open.add(prompt.id); closed.delete(prompt.id); }
          render();
        },
      },
        el("span", { class: "who" }, prompt.actor.type === "human" ? prompt.actor.name : "Subagent"),
        el("span", { class: "title" }, prompt.title),
        el("span", { class: "meta", title: tokenDetail(prompt) }, verdict(prompt.id), view.reviews[prompt.id] && " · ",
          [clock(prompt.ts), duration(last - prompt.ts), tokenText(prompt), files.count > 0 && `${files.count} file${files.count === 1 ? "" : "s"}`].filter(Boolean).join(" · "))),
      isOpen && filter === "all" && el("div", { class: "prompt-text" },
        !prompt.parentId && reviewBar(prompt.id),
        !prompt.parentKnown && el("p", { class: "warn" }, "The prompt that started this subagent was not recorded."),
        view.run.shared?.detail !== "activity" && el("button", { class: "link", onclick: () => { if (!open.delete(full)) { open.add(full); if (!details.has(prompt.id)) vscode.postMessage({ type: "detail", id: prompt.id, of: "prompt" }); } render(); } },
          open.has(full) ? "Hide full prompt" : "Show full prompt"),
        open.has(full) && (details.has(prompt.id) ? block(details.get(prompt.id)?.text ?? "") : el("p", { class: "muted" }, "Loading…"))),
      isOpen && el("ol", { class: "events" }, rows),
      isOpen && rows.length === 0 && el("p", { class: "muted" }, "No activity recorded for this prompt yet."));
  }

  /** @param {string | null} key */
  const limitFor = (key) => drawn.get(key) ?? (filter === "all" ? 300 : 100);

  /** A tool call, its result and its effects read as one step, so results sit under the call that caused them.
   * @param {any[]} events @param {any} index @param {any[]} [prompts] Subagents known by their parent prompt only, placed by time. @returns {any[]} */
  function eventRows(events, index, prompts = []) {
    /** @type {any[]} */ const out = [];
    // Drawing tens of thousands of rows would freeze the page, so start with the newest.
    const key = events[0]?.promptId ?? null;
    const limit = limitFor(key);
    const shown = filter === "all" ? events : events.filter((event) => matches(event) || index.subagents.has(event.id));
    const hidden = Math.max(0, shown.length - limit);
    if (hidden > 0) {
      out.push(el("li", {}, el("button", { class: "link earlier", "data-id": `earlier:${key}`, onclick: () => { drawn.set(key, limit + 1000); render(); } }, `Show earlier activity (${hidden} more)`)));
      // A result must not appear without the call that caused it.
      events = shown.slice(hidden).filter((event) => !(event.parentId && index.ids.has(event.parentId)) || filter !== "all");
      prompts = prompts.filter((prompt) => prompt.ts >= shown[hidden].ts);
    } else events = shown;
    const waiting = [...prompts];
    const place = (/** @type {number} */ until) => {
      while (waiting.length > 0 && waiting[0].ts <= until) {
        const node = promptSection(waiting.shift(), index, false);
        if (node) out.push(el("li", {}, node));
      }
    };
    for (const event of events) {
      place(event.ts);
      if (event.kind === "session_cost") continue;
      if (filter !== "all") {
        if (matches(event)) out.push(row(event, []));
        out.push(...(index.subagents.get(event.id) ?? []).map((/** @type {any} */ prompt) => promptSection(prompt, index, false)).filter(Boolean).map((/** @type {any} */ node) => el("li", {}, node)));
        continue;
      }
      if (event.parentId && index.ids.has(event.parentId)) continue;
      const nest = (/** @type {any} */ parent) => {
        /** @type {any[]} */ const children = (index.children.get(parent.id) ?? []).filter((/** @type {any} */ child) => child.kind !== "tool_result").flatMap((/** @type {any} */ child) => step(child));
        return children.concat((index.subagents.get(parent.id) ?? []).map((/** @type {any} */ prompt) => el("li", {}, promptSection(prompt, index, false))));
      };
      /** @type {(event: any) => any[]} */
      const step = (current) => {
        const effects = index.children.get(current.id) ?? [];
        // The command event repeats the call and adds the outcome, so it stands in for the call.
        if (current.kind === "tool_call" && effects.some((/** @type {any} */ effect) => effect.kind === "command")) return nest(current);
        return [row(current, nest(current), effects.find((/** @type {any} */ effect) => effect.kind === "tool_result"))];
      };
      out.push(...step(event));
    }
    place(Infinity);
    return out;
  }

  function buildIndex() {
    /** @type {Map<string | null, any[]>} */ const events = new Map();
    /** @type {Map<string, any[]>} */ const children = new Map();
    /** @type {Map<string, any[]>} */ const subagents = new Map();
    /** @type {Map<string, any[]>} */ const nestedPrompts = new Map();
    /** @type {Map<string, any[]>} */ const unplaced = new Map();
    const ids = new Set(view.events.map((/** @type {any} */ event) => event.id));
    const push = (/** @type {Map<any, any[]>} */ map, /** @type {any} */ key, /** @type {any} */ value) => (map.has(key) ? map.get(key)?.push(value) : map.set(key, [value]));
    for (const event of view.events) {
      push(events, event.promptId, event);
      if (event.parentId) push(children, event.parentId, event);
    }
    for (const prompt of view.prompts) {
      if (prompt.parentEventId && ids.has(prompt.parentEventId)) push(subagents, prompt.parentEventId, prompt);
      else if (prompt.parentId) push(unplaced, prompt.parentId, prompt);
      if (prompt.parentId) push(nestedPrompts, prompt.parentId, prompt);
    }
    /** Everything under a prompt, including its subagents. @type {(id: string) => any[]} */
    const all = (id) => [...(events.get(id) ?? []), ...(nestedPrompts.get(id) ?? []).flatMap((prompt) => all(prompt.id))].sort((a, b) => a.ts - b.ts);
    return { events, children, subagents, unplaced, ids, all };
  }

  function render() {
    if (!view) return;
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.id : undefined;
    const scroll = document.documentElement.scrollTop;
    renderHeader();
    const index = buildIndex();
    const top = view.prompts.filter((/** @type {any} */ prompt) => !prompt.parentId);
    const loose = (index.events.get(null) ?? []).filter((event) => event.kind !== "session_cost" && !(event.parentId && index.ids.has(event.parentId)) && matches(event));
    /** @type {Array<{ ts: number, node: any }>} */
    const entries = top.map((/** @type {any} */ prompt) => ({ ts: prompt.ts, node: promptSection(prompt, index, prompt === top[top.length - 1]) }));
    if (loose.length > 0) {
      const gapsOnly = loose.every((event) => event.kind === "gap");
      entries.push({
        ts: loose[0].ts - 1,
        node: el("section", { class: "prompt loose" }, !gapsOnly && el("p", { class: "muted" }, "Not linked to a recorded prompt"), el("ol", { class: "events" }, eventRows(loose, index))),
      });
    }
    const nodes = entries.sort((a, b) => a.ts - b.ts).map((entry) => entry.node).filter(Boolean);
    timeline.replaceChildren(...(nodes.length > 0 ? nodes : [el("p", { class: "muted" }, "Nothing of this kind was recorded in this run.")]));
    document.documentElement.scrollTop = scroll;
    if (focused) /** @type {HTMLElement | null} */ (document.querySelector(`[data-id="${CSS.escape(focused)}"]`))?.focus({ preventScroll: true });
  }

  /** Opens whatever contains an entry, then scrolls to it. @param {string} id */
  function reveal(id) {
    if (!view || loading) { wanted = id; return; }
    filter = "all";
    const events = new Map(view.events.map((/** @type {any} */ event) => [event.id, event]));
    const prompts = new Map(view.prompts.map((/** @type {any} */ prompt) => [prompt.id, prompt]));
    let target = events.get(id);
    // A result is drawn in the row of its call, and a call that ran a command is drawn as that command.
    if (target?.kind === "tool_result" && events.has(target.parentId)) target = events.get(target.parentId);
    if (target?.kind === "tool_call") target = view.events.find((/** @type {any} */ event) => event.parentId === target.id && event.kind === "command") ?? target;
    revealed = target?.id ?? id;
    for (let prompt = prompts.get(target ? target.promptId : id); prompt; prompt = prompts.get(prompt.parentId)) {
      open.add(prompt.id);
      closed.delete(prompt.id);
    }
    if (target) {
      const siblings = view.events.filter((/** @type {any} */ event) => event.promptId === target.promptId);
      const needed = siblings.length - siblings.indexOf(target) + 50;
      if (needed > limitFor(target.promptId)) drawn.set(target.promptId, needed);
      open.add(target.id);
      const wanted = [target, ...view.events.filter((/** @type {any} */ event) => event.parentId === target.id && event.kind === "tool_result")];
      for (const event of wanted) if (!details.has(event.id)) vscode.postMessage({ type: "detail", id: event.id, of: "event" });
    }
    render();
    const node = /** @type {HTMLElement | null} */ (document.querySelector(`[data-id="${CSS.escape(/** @type {string} */ (revealed))}"]`));
    node?.scrollIntoView({ block: target ? "center" : "start" });
    node?.focus({ preventScroll: true });
  }

  window.addEventListener("message", ({ data }) => {
    if (data.type === "run") {
      if (data.fresh) { arriving = []; loading = true; }
      view = { ...data.head, events: data.fresh ? [] : view?.events ?? [], comparisonId: data.comparisonId };
      cwd = data.cwd;
      me = data.me;
      // The entries follow at once. Drawing now would only flash.
      return;
    } else if (data.type === "events") {
      arriving.push(...data.events);
      if (!data.done || !view) return;
      loading = false;
      const late = arriving.length > 0 && view.events.length > 0 && before(arriving[0], view.events[view.events.length - 1]);
      view.events = view.events.concat(arriving);
      if (late || arriving.some((event, at) => at > 0 && before(event, arriving[at - 1]))) view.events.sort((/** @type {any} */ a, /** @type {any} */ b) => a.ts - b.ts || a.ord - b.ord);
      arriving = [];
      if (wanted) {
        const id = wanted;
        wanted = null;
        return reveal(id);
      }
    } else if (data.type === "detail") {
      details.set(data.id, data.payload);
    } else if (data.type === "reveal") {
      return reveal(data.id);
    }
    render();
  });
  vscode.postMessage({ type: "ready" });
})();
