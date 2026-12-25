// @ts-check
/* Shared by every Chikaima page. Recorded text always goes through el(), which never parses HTML. */
const ui = (() => {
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

  return {
    el,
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
      human_edit: "Edit", approval: "Approval", rejection: "Rejection", interrupted: "Stopped", notice: "Notice", error: "Error", gap: "Gap",
    },
  };
})();
