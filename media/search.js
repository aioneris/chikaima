// @ts-check
(() => {
  const { el, vscode, labels, moment } = ui;
  const form = /** @type {HTMLFormElement} */ (document.getElementById("form"));
  const results = /** @type {HTMLElement} */ (document.getElementById("results"));
  let latest = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */ let timer;

  /** @param {string} name @param {string} label @param {Record<string, any>} [props] */
  const field = (name, label, props = {}) => el("label", {}, el("span", {}, label), el("input", { name, spellcheck: "false", autocomplete: "off", ...props }));
  /** @param {string} name @param {string} label */
  const choice = (name, label) => el("label", {}, el("span", {}, label), el("select", { name }, el("option", { value: "" }, "Any")));

  form.append(
    el("input", { name: "text", type: "search", class: "main-search", "aria-label": "Search history", placeholder: "Search prompts, replies, commands, output and diffs", spellcheck: "false", autocomplete: "off" }),
    el("div", { class: "fields" }, field("file", "File", { placeholder: "src/app.ts" }), field("commit", "Commit", { placeholder: "a1b2c3d" }), choice("actor", "Who"), choice("model", "Model"),
      field("from", "From", { type: "date" }), field("to", "To", { type: "date" })),
  );
  form.addEventListener("submit", (event) => event.preventDefault());
  form.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(send, 150);
  });

  function send() {
    vscode.postMessage({ type: "search", id: ++latest, query: Object.fromEntries(new FormData(form)) });
  }

  /** @param {any} hit */
  function row(hit) {
    return el("li", { class: `event ${hit.kind}` },
      el("button", { class: "row result", onclick: () => vscode.postMessage({ type: "open", runId: hit.runId, id: hit.id }) },
        el("time", {}, moment(hit.ts)),
        el("span", { class: "kind" }, labels[hit.kind] ?? hit.kind),
        el("span", { class: "summary" }, hit.excerpt.map((/** @type {any} */ part) => (part.match ? el("mark", {}, part.text) : part.text)),
          hit.kind !== "prompt" && hit.promptTitle && hit.promptTitle !== hit.runTitle && el("span", { class: "context" }, `In: ${hit.promptTitle}`)),
        el("span", { class: "status muted" }, hit.model ?? hit.actor),
        el("span", { class: "source" }, hit.source ?? "")));
  }

  /** @param {{ hits: any[], more: boolean }} found @param {boolean} filtered */
  function show({ hits, more }, filtered) {
    /** @type {Map<string, any[]>} */ const runs = new Map();
    for (const hit of hits) runs.set(hit.runId, [...(runs.get(hit.runId) ?? []), hit]);
    const count = `${more ? "Newest " : ""}${hits.length} ${filtered ? "match" : "prompt"}${hits.length === 1 ? "" : filtered ? "es" : "s"} in ${runs.size} run${runs.size === 1 ? "" : "s"}`;
    results.replaceChildren(
      el("p", { class: "muted", role: "status" }, hits.length > 0 ? `${count}${more ? ". Narrow the search to see older ones." : ""}` : filtered ? "Nothing in the recorded history matches." : "No runs recorded yet."),
      ...[...runs.values()].map((group) => el("section", { class: "prompt" }, el("h2", {}, group[0].runTitle), el("ol", { class: "events" }, group.map(row)))),
    );
  }

  window.addEventListener("message", ({ data }) => {
    if (data.type === "choices") {
      for (const name of ["actor", "model"]) {
        const select = /** @type {HTMLSelectElement} */ (form.elements.namedItem(name));
        const value = select.value;
        select.replaceChildren(el("option", { value: "" }, "Any"), ...data[name].map((/** @type {string} */ entry) => el("option", { value: entry }, entry)));
        select.value = data[name].includes(value) ? value : "";
      }
      send();
    } else if (data.type === "results" && data.id === latest) {
      show(data.results, data.filtered);
    } else if (data.type === "focus") {
      /** @type {HTMLInputElement} */ (form.elements.namedItem("text")).select();
    }
  });
  /** @type {HTMLInputElement} */ (form.elements.namedItem("text")).focus();
  vscode.postMessage({ type: "ready" });
})();
