// @ts-check
(() => {
  const { el, vscode, diffStat, moment, duration, tokenText, tokenDetail } = ui;
  const home = document.getElementById("home");
  const comparisonRoot = document.getElementById("comparison");
  const button = (/** @type {string} */ label, /** @type {() => void} */ onclick, className = "link") => el("button", { type: "button", class: className, onclick }, label);

  // --- Starting a comparison, and past results ---

  /** @type {HTMLElement | undefined} */ let form;
  const notes = el("div", { class: "notes" });
  const past = el("div");
  /** @type {any[]} */ let agents = [];

  /** @param {string} adapter */
  function contestant(adapter) {
    const row = el("div", { class: "contestant" },
      el("select", { name: "adapter", "aria-label": "Agent", onchange: (/** @type {any} */ event) => row.querySelector("input")?.setAttribute("list", `models-${event.target.value}`) }, agents.map((agent) => el("option", { value: agent.adapter, selected: agent.adapter === adapter }, agent.path ? agent.name : `${agent.name} (not found)`))),
      el("input", { name: "model", "aria-label": "Model", placeholder: "Model (blank for the agent's default)", spellcheck: "false", list: `models-${adapter}` }),
      button("Remove", () => { if (rows().length > 2) row.remove(); update(); }));
    return row;
  }
  const rows = () => /** @type {HTMLElement[]} */ ([...document.querySelectorAll(".contestant")]);
  function update() {
    for (const row of rows()) /** @type {HTMLButtonElement} */ (row.querySelector("button")).hidden = rows().length <= 2;
    /** @type {HTMLElement} */ (document.getElementById("add")).hidden = rows().length >= 4;
  }

  function buildForm() {
    const task = /** @type {HTMLTextAreaElement} */ (el("textarea", { rows: "5", "aria-label": "Task", placeholder: "Describe the task. Every agent gets exactly this text." }));
    const list = el("div", {}, contestant(agents[0].adapter), contestant((agents[1] ?? agents[0]).adapter));
    form = el("form", { onsubmit: (/** @type {Event} */ event) => {
      event.preventDefault();
      const entries = rows().map((row) => ({ adapter: /** @type {HTMLSelectElement} */ (row.querySelector("select")).value, model: /** @type {HTMLInputElement} */ (row.querySelector("input")).value }));
      vscode.postMessage({ type: "start", task: task.value, entries });
    } },
      task, list, agents.map((agent) => el("datalist", { id: `models-${agent.adapter}` })),
      el("p", {}, el("span", { id: "add" }, button("Add another agent", () => { list.append(contestant(agents[0].adapter)); update(); }))),
      notes, el("p", {}, el("button", { type: "submit", class: "primary" }, "Start comparison")));
    /** @type {HTMLElement} */ (home).replaceChildren(el("h1", {}, "Compare agents"), form, past);
    update();
    task.focus();
  }

  /** @param {any} data */
  function showHome(data) {
    agents = data.agents;
    if (!form) buildForm();
    for (const agent of agents) document.getElementById(`models-${agent.adapter}`)?.replaceChildren(...agent.models.map((/** @type {string} */ model) => el("option", { value: model })));
    const missing = agents.filter((agent) => !agent.path).map((agent) => agent.name);
    notes.replaceChildren(el("ul", {},
      el("li", {}, "Each agent works in its own git worktree, starting from ", el("code", {}, data.base.sha.slice(0, 8)), ` ${data.base.subject}. Your files are not touched.`),
      data.dirty && el("li", { class: "warn" }, "You have uncommitted changes. The agents will not see them."),
      el("li", {}, "They run without asking for approval, inside their own sandboxes, and use your normal accounts and limits."),
      data.checks.length > 0
        ? el("li", {}, `Afterwards, these checks judge each result: ${data.checks.join(", ")}. `, button("Change", () => vscode.postMessage({ type: "settings", name: "checks" })))
        : el("li", { class: "warn" }, "No checks are set up, so nothing will test the results. ", button("Add checks", () => vscode.postMessage({ type: "settings", name: "checks" }))),
      el("li", {}, data.setup ? ["Each worktree is prepared with ", el("code", {}, data.setup), ". "] : "Worktrees do not include ignored files, such as installed dependencies. ", button(data.setup ? "Change" : "Set a setup command", () => vscode.postMessage({ type: "settings", name: "worktreeSetup" }))),
      missing.length > 0 && el("li", { class: "warn" }, `Not found on this computer: ${missing.join(", ")}. Set the path in the Chikaima settings if it is installed.`)));

    const number = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
    past.replaceChildren(...(data.comparisons.length === 0 ? [] : [
      data.trends.length > 0 && el("h2", {}, "Results so far"),
      data.trends.length > 0 && el("div", { class: "scroll" }, el("table", {},
        el("thead", {}, el("tr", {}, ["Agent", "Results", "Checks passed", "Median time", "Median output", "Median lines", "Median cost", "Your rating"].map((name) => el("th", { scope: "col" }, name)))),
        el("tbody", {}, data.trends.map((/** @type {any} */ row) => el("tr", {},
          el("th", { scope: "row" }, row.name, el("div", { class: "source" }, row.model ?? "default model")),
          el("td", {}, String(row.results)),
          el("td", {}, row.checksKnown === 0 ? "–" : `${row.checksPassed} of ${row.checksKnown}`),
          el("td", {}, row.medianDurationMs === null ? "–" : duration(row.medianDurationMs)),
          el("td", {}, row.medianOutputTokens === null ? "–" : number.format(row.medianOutputTokens)),
          el("td", {}, row.medianLinesChanged === null ? "–" : number.format(row.medianLinesChanged)),
          el("td", {}, row.medianCostUsd === null ? "–" : `$${row.medianCostUsd.toFixed(2)}`),
          el("td", {}, row.averageStars === null ? "–" : `${row.averageStars.toFixed(1)} of 5 (${row.rated})`)))))),
      data.trends.some((/** @type {any} */ row) => row.results < 10) && el("p", { class: "muted" }, "With fewer than ten results, differences may be down to chance or to the tasks chosen."),
      el("h2", {}, "Past comparisons"),
      el("ol", { class: "changes" }, data.comparisons.map((/** @type {any} */ item) => el("li", { class: "change" },
        el("button", { class: "change-main", onclick: () => vscode.postMessage({ type: "open", id: item.id }) },
          el("span", { class: "title" }, item.task.length > 160 ? `${item.task.slice(0, 160)}…` : item.task),
          el("span", { class: "muted" }, `${moment(item.createdAt)} · ${item.entries.map((/** @type {any} */ entry) => `${entry.name}: ${checksText(entry)}`).join(" · ")}`))))),
    ].filter(Boolean)));
  }

  /** @param {any} entry */
  function checksText(entry) {
    if (entry.state !== "done") return STATES[entry.state];
    if (entry.checks.length === 0) return "not checked";
    return `${entry.checks.filter((/** @type {any} */ check) => check.ok).length} of ${entry.checks.length} checks passed`;
  }

  // --- One comparison, side by side ---

  /** @type {Record<string, string>} */
  const STATES = { waiting: "Waiting", setup: "Preparing worktree", working: "Working", checking: "Running checks", done: "Finished", failed: "Failed", cancelled: "Cancelled", interrupted: "Interrupted" };
  /** @type {any} */ let shown = null;
  /** @type {Set<string>} */ const open = new Set();

  /** @param {any} entry @param {any} check */
  function checkCell(entry, check) {
    if (!check) return el("span", { class: "muted" }, entry.state === "checking" || entry.state === "working" ? "Pending" : "Not run");
    const key = `${entry.id}:${check.name}`;
    const result = check.ok === null ? el("span", { class: "warn" }, "did not finish") : check.ok ? el("span", { class: "add" }, "passed") : el("span", { class: "del" }, `failed (exit ${check.exitCode})`);
    return [result, el("span", { class: "source" }, ` ${duration(check.durationMs)} `), check.output && button(open.has(key) ? "Hide output" : "Output", () => { if (!open.delete(key)) open.add(key); showComparison(); }), open.has(key) && el("pre", { tabindex: "0" }, check.output)];
  }

  /** @param {any} entry */
  function ratingCell(entry) {
    if (!["done", "failed"].includes(entry.state)) return el("span", { class: "muted" }, "After it finishes");
    const rating = entry.rating ?? { stars: null, rework: null, note: "" };
    const save = (/** @type {any} */ change) => {
      Object.assign(rating, change); // The page may not redraw between two quick changes.
      vscode.postMessage({ type: "rate", entry: entry.id, rating: { stars: rating.stars, rework: rating.rework, note: rating.note } });
    };
    return [
      el("div", { class: "stars", role: "group", "aria-label": `Rating for ${entry.name}` }, [1, 2, 3, 4, 5].map((value) =>
        el("button", { type: "button", "aria-label": `${value} of 5`, "aria-pressed": String(rating.stars === value), class: value <= (rating.stars ?? 0) ? "on" : "", onclick: () => save({ stars: rating.stars === value ? null : value }) }, "★"))),
      el("select", { "aria-label": "Rework needed", onchange: (/** @type {any} */ event) => save({ rework: event.target.value || null }) },
        [["", "Rework needed?"], ["none", "Usable as it is"], ["minor", "Minor rework"], ["major", "Major rework"]].map(([value, label]) => el("option", { value, selected: (rating.rework ?? "") === value }, label))),
      el("input", { "aria-label": "Note", placeholder: "Note", value: rating.note, onchange: (/** @type {any} */ event) => save({ note: event.target.value }) }),
      entry.rating && el("span", { class: "source" }, "human-entered"),
    ];
  }

  function showComparison() {
    if (!shown || !comparisonRoot) return;
    // Do not pull a field away from someone who is typing in it.
    if (document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLSelectElement) return;
    const { entries } = shown;
    const names = entries.map((/** @type {any} */ entry, /** @type {number} */ index) => (entries.filter((/** @type {any} */ other) => other.name === entry.name).length > 1 ? `${entry.name} ${index + 1}` : entry.name));
    const checks = [...new Set(entries.flatMap((/** @type {any} */ entry) => entry.checks.map((/** @type {any} */ check) => check.name)))];
    const paths = [...new Set(entries.flatMap((/** @type {any} */ entry) => (entry.files ?? []).map((/** @type {any} */ file) => file.path)))].sort();
    const source = (/** @type {string} */ text) => el("div", { class: "source" }, text);
    const row = (/** @type {any} */ label, /** @type {(entry: any) => any} */ cell) => el("tr", {}, el("th", { scope: "row" }, label), entries.map((/** @type {any} */ entry) => el("td", {}, cell(entry))));
    const unknown = () => el("span", { class: "muted" }, "Not reported");

    comparisonRoot.replaceChildren(el("div", {},
      el("h1", {}, "Comparison"),
      el("p", { class: "task" }, shown.task),
      el("p", { class: "muted" }, `${moment(shown.createdAt)} · from `, el("code", {}, shown.base.slice(0, 8)), " · ", shown.running ? button("Stop", () => vscode.postMessage({ type: "stop" })) : button("Delete comparison", () => vscode.postMessage({ type: "delete" }))),
      el("div", { class: "scroll" }, el("table", { class: "versus" },
        el("thead", {}, el("tr", {}, el("td"), entries.map((/** @type {any} */ entry, /** @type {number} */ index) => el("th", { scope: "col" }, names[index], source(entry.models.join(", ") || entry.requestedModel || "default model"))))),
        el("tbody", {},
          row("Status", (entry) => [el("span", { class: entry.state === "failed" ? "del" : entry.state === "interrupted" || entry.state === "cancelled" ? "warn" : "" }, STATES[entry.state]), entry.error && el("div", { class: "muted" }, entry.error)]),
          row("Time", (entry) => (entry.durationMs !== null ? [duration(entry.durationMs), source("measured by Chikaima")] : entry.startedAt && shown.running ? el("span", { "data-since": entry.startedAt }, duration(Date.now() - entry.startedAt)) : "–")),
          row("Tokens", (entry) => (entry.input === null && entry.output === null ? unknown() : [el("span", { title: tokenDetail(entry) }, tokenText(entry)), source("reported")])),
          row("Cost", (entry) => (entry.costUsd === null ? unknown() : [`$${entry.costUsd.toFixed(2)}`, source("reported")])),
          row("Files changed", (entry) => {
            if (!entry.files) return "–";
            if (entry.files.length === 0) return "None";
            const sum = (/** @type {string} */ key) => entry.files.reduce((/** @type {number} */ total, /** @type {any} */ file) => total + (file[key] ?? 0), 0);
            return [`${entry.files.length} · `, diffStat(sum("additions"), sum("deletions")), source("reported by git")];
          }),
          checks.map((name) => row(name, (entry) => checkCell(entry, entry.checks.find((/** @type {any} */ check) => check.name === name)))),
          entries.some((/** @type {any} */ entry) => entry.denied) && row("Refused actions", (entry) => (entry.denied === null ? unknown() : [String(entry.denied), entry.denied > 0 && el("div", { class: "muted" }, "Needed approval, which nobody was there to give")])),
          row("Your rating", ratingCell),
          row("Result", (entry) => el("div", { class: "actions" }, entry.ref && button("View changes", () => vscode.postMessage({ type: "diff", entry: entry.id })), entry.ref && button("Create branch", () => vscode.postMessage({ type: "branch", entry: entry.id })), entry.runId && button("Open run", () => vscode.postMessage({ type: "openRun", runId: entry.runId })), !entry.ref && !entry.runId && "–"))))),
      checks.length === 0 && !shown.running && el("p", { class: "warn" }, "No checks ran, so this comparison does not show whether either result works."),
      paths.length > 0 && el("h2", {}, "Changes by file"),
      paths.length > 0 && el("div", { class: "scroll" }, el("table", { class: "versus" }, el("thead", {}, el("tr", {}, el("th", { scope: "col" }, "File"), names.map((/** @type {string} */ name) => el("th", { scope: "col" }, name)))),
        el("tbody", {}, paths.map((path) => row(path, (entry) => {
          const file = entry.files?.find((/** @type {any} */ candidate) => candidate.path === path);
          return file ? diffStat(file.additions, file.deletions) : el("span", { class: "muted" }, "Not changed");
        }))))),
      ...(entries.some((/** @type {any} */ entry) => entry.message) ? [el("h2", {}, "What each agent said"), el("div", { class: "messages" }, entries.map((/** @type {any} */ entry, /** @type {number} */ index) => el("section", {}, el("h3", {}, names[index]), el("pre", { tabindex: "0" }, entry.message ?? "Nothing reported"))))] : []),
    ));
  }
  setInterval(() => {
    for (const node of document.querySelectorAll("[data-since]")) node.textContent = duration(Date.now() - Number(/** @type {HTMLElement} */ (node).dataset.since));
  }, 1000);

  window.addEventListener("message", ({ data }) => {
    if (data.type === "home") showHome(data);
    else if (data.type === "comparison") {
      shown = data.comparison;
      showComparison();
    }
  });
  // A redraw that was put off while a field was in use happens when the person leaves it, but not before a click lands.
  comparisonRoot?.addEventListener("focusout", () => setTimeout(showComparison, 300));
  vscode.postMessage({ type: "ready" });
})();
