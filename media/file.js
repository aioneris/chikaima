// @ts-check
(() => {
  const { el, vscode, diffStat, moment } = ui;
  const root = /** @type {HTMLElement} */ (document.getElementById("file"));

  /** @param {any} entry */
  function row(entry) {
    const open = (/** @type {string} */ id) => () => vscode.postMessage({ type: "open", runId: entry.runId, id });
    const who = entry.kind === "commit" ? "Seen in commit" : entry.actorType === "agent" ? (entry.model ?? "Agent, model unknown") : entry.actorType === "human" ? entry.actor : "Source unknown";
    return el("li", { class: "change" },
      el("button", { class: "change-main", onclick: open(entry.id) },
        el("span", { class: "title" }, entry.kind === "human_edit" ? "Edited in VS Code" : entry.promptTitle ?? "Prompt not recorded"),
        el("span", { class: "muted" }, [moment(entry.ts), who, entry.kind === "human_edit" && entry.promptTitle && `After: ${entry.promptTitle}`, entry.runTitle !== entry.promptTitle && `Run: ${entry.runTitle}`].filter(Boolean).join(" · "))),
      el("span", { class: "status" }, entry.operation === "create" ? el("span", { class: "muted" }, "new") : entry.operation === "delete" && el("span", { class: "muted" }, "deleted"),
        entry.operation !== "delete" && diffStat(entry.additions, entry.deletions), el("span", { class: "source" }, entry.source)),
      entry.commit
        ? el("button", { class: "change-commit", onclick: open(entry.commit.eventId) }, el("code", {}, entry.commit.sha.slice(0, 8)), " ", entry.commit.subject, " ", el("span", { class: "source" }, `link ${entry.commit.source}`))
        : el("span", { class: "change-commit muted" }, "No commit linked"));
  }

  window.addEventListener("message", ({ data }) => {
    if (data.type !== "file") return;
    const runs = new Set(data.entries.map((/** @type {any} */ entry) => entry.runId)).size;
    root.replaceChildren(
      el("h1", {}, data.name),
      el("p", { class: "muted" }, data.entries.length === 0
        ? "No recorded run has changed this file. Changes made while recording was off are not known."
        : `${data.entries.length} recorded change${data.entries.length === 1 ? "" : "s"} in ${runs} run${runs === 1 ? "" : "s"}. Changes made while recording was off are not included.`),
      el("ol", { class: "changes" }, data.entries.map(row)));
  });
  vscode.postMessage({ type: "ready" });
})();
