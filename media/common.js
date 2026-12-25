// @ts-check
/* Shared by every Chikaima page. Recorded text always goes through el(), which never parses HTML. */
const ui = (() => {
  const number = new Intl.NumberFormat();
  const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
  /** @param {string} tag @param {Record<string, any>} [props] @param {...any} children */
  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else if (key === "class") node.className = value;
      else node.setAttribute(key, value === true ? "" : String(value));
    }
    node.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false && child !== ""));
    return node;
  }

  /** @param {number | null} additions @param {number | null} deletions */
  function diffStat(additions, deletions) {
    if (additions === null && deletions === null) return el("span", { class: "muted" }, "size unknown");
    return el("span", { class: "stat" }, el("span", { class: "add" }, `+${additions ?? "?"}`), " ", el("span", { class: "del" }, `−${deletions ?? "?"}`));
  }

  /** @param {number} ms */
  function duration(ms) {
    const seconds = Math.round(ms / 1000);
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
  }

  /** @param {any} entry */
  function tokenText(entry) {
    if (entry.input === null && entry.output === null) return "tokens not reported";
    const input = (entry.input ?? 0) + (entry.cacheRead ?? 0) + (entry.cacheWrite ?? 0);
    return `${compact.format(input)} in · ${entry.output === null ? "?" : compact.format(entry.output)} out`;
  }
  /** @param {any} entry */
  function tokenDetail(entry) {
    const show = (/** @type {number | null} */ value) => (value === null ? "not reported" : number.format(value));
    return `New input: ${show(entry.input)}\nRead from cache: ${show(entry.cacheRead)}\nWritten to cache: ${show(entry.cacheWrite)}\nOutput: ${show(entry.output)}`;
  }

  return {
    el,
    duration,
    tokenText,
    tokenDetail,
    /** @type {Record<string, string>} */
    agentNames: { "claude-code": "Claude Code", codex: "Codex" },
    diffStat,
    // @ts-ignore: provided by VS Code
    vscode: acquireVsCodeApi(),
    /** @param {number} ts */
    clock: (ts) => new Date(ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
    /** @param {number} ts */
    moment: (ts) => new Date(ts).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }),
    /** @type {Record<string, string>} */
    labels: {
      prompt: "Prompt", response: "Reply", tool_call: "Tool", tool_result: "Result", file_change: "File", command: "Command", test_result: "Check", commit: "Commit",
      human_edit: "Edit", approval: "Approval", rejection: "Rejection", comment: "Comment", withdrawal: "Withdrawn", interrupted: "Stopped", notice: "Notice", error: "Error", gap: "Gap",
    },
  };
})();
