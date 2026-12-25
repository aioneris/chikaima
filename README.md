# Chikaima

A VS Code extension that keeps a history of what AI coding agents do in your project: each prompt, the tokens it
used, the files it changed, the commands and tests it ran, and the commits that came from it.

Chikaima does not write code. It records the agents you already use. This version supports **Claude Code**
and **Codex**, and can give both the same task and compare the results.

## Use it

1. Open a project and choose **Start Recording** when asked, or click **Chikaima off** in the status bar.
2. Use Claude Code or Codex as usual, in the terminal or in VS Code.
3. Open the Chikaima view and pick a run.

| Command | What it does |
| --- | --- |
| Search History | Finds words in prompts, replies, commands, output, diffs and commit messages. Filters by file, commit, person or agent, model and date |
| Show Agent History of File | Lists every recorded change to a file, with its prompt, agent and commit. Also in the Explorer's right-click menu |
| Find Run for Commit | Opens the prompt behind a commit. Accepts a SHA, tag or branch |
| Compare Agents | Gives two to four agents the same task and shows the results side by side |
| Export Runs | Saves runs to a file, for someone else with Chikaima or for an observability tool |
| Open Shared Runs | Adds runs from someone else's file. Also in the Explorer's right-click menu for `.chikaima.json` files |
| Import Past Session | Adds a session from before you started recording |
| Run Checks | Runs the commands in `chikaima.checks` and attaches the results to a run |
| Install Commit Hook | Adds a `Prompt-Id` line to commits made while an agent works, so they link exactly |
| Pause Recording | Stops recording. Activity during a pause is never saved, and the gap is shown |
| Delete Run | Permanently deletes a run and everything recorded with it |

```json
"chikaima.checks": [
  { "name": "Unit tests", "kind": "test", "command": "npm test" },
  { "name": "Types", "kind": "build", "command": "npm run check" }
]
```

### Comparing agents

Each agent works in its own git worktree, starting from your latest commit, so your files are not touched. When all
of them have finished, Chikaima runs your `chikaima.checks` on each result, one at a time. You then see time, tokens,
cost, changed files and check results side by side, and can add your own rating.

- Agents run without asking for approval. They can edit files in their worktree and run commands inside their own
  sandbox, which normally has no network access. Anything beyond that is refused.
- They use your normal accounts, so comparisons count towards your limits or bill.
- Worktrees do not include ignored files. Set `chikaima.worktreeSetup`, for example to `npm ci`, to install
  dependencies first. The setup command and the checks run outside the sandbox.
- Results are kept as git refs under `refs/chikaima/`, not on a branch. **Create branch** turns one into a branch.
- Worktrees are created in `~/.chikaima/worktrees` and removed at the end.

### Reviewing

Open a prompt, a changed file or a commit in a run to approve it, reject it or comment. Reviews are events in the
history: a later decision replaces an earlier one, and both stay visible. If the agent changes files after a prompt
was approved, the approval is shown as out of date. A review records a decision. It does not undo changes or block a
commit.

### Sharing

**Export Runs** saves one or more runs to a file. Nothing is sent anywhere; you choose who gets it. There are two levels:

- **Everything**: prompts, replies, code changes, commands and output.
- **Activity only**: tokens, times, names, branch, file names, commits, check results and approvals. No prompts, replies, code,
  commands, output or comments.

Paths are made relative to the project, your home folder is replaced with `~`, and known kinds of secrets are removed
again. Your name is included; set `chikaima.name` to change it.

A colleague opens the file with **Open Shared Runs**, reviews the run and exports it back to you. Opening that file
adds their reviews to your run and changes nothing else in it. Files are not signed, so a name in one is a claim and
not proof. Comparisons are not part of an export, though the runs in them can be.

### Limiting how much is kept

History is kept forever unless you set a limit:

- `chikaima.limits.maxAgeDays`: delete runs that have not been active for this many days.
- `chikaima.limits.maxSizeMb`: delete the oldest runs when this project's history grows past this size.

Limits delete whole runs, with their reviews, comments and any comparison they were part of. Export what you need to
keep. Chikaima asks before the first deletion under new limits, and then applies them once a day without asking. Runs
active in the last day are always kept. If a deleted session continues later, only the new part is recorded, and the
gap is shown.

### Export formats

- `.chikaima.json`: one JSON object with `format`, `version`, `detail`, `sharedBy`, `exportedAt`, `project` and `runs`.
  Each run has `run`, `prompts`, `events`, `usage` and `commits`. Every event names its `source`. See
  `src/core/share.ts` for the types.
- `.otel.jsonl`: OpenTelemetry traces in the OTLP JSON file format, which the Collector's `otlp_json_file` receiver reads.
  Names follow the GenAI conventions v0.1.0, which are still in development and may change. Each prompt is one trace, and
  `gen_ai.conversation.id` joins the prompts of a session. Cost, file changes, tests, commits and approvals have no
  standard name, so they are under `chikaima.`. Model calls have no length, because agents only log when a reply arrived.

### Searching

Every word must appear, in any order. A word also matches longer ones that start with it, so `greet` finds
`greeting`. Use quotes to keep words together: `"exit code 1"`. With words, the file and commit filters narrow the
search to the prompts behind that file or commit. Without words, they list the changes themselves.

## Where values come from

- **reported**: the agent, git or a check you configured said so.
- **estimated**: calculated from partial information, such as line counts for a subagent's edits.
- **inferred**: worked out from evidence, such as a commit matched by the files it contains.
- **human-entered**: typed by a person, such as a rating.

Anything unknown is shown as unknown.

## Limits

- One Claude Code or Codex session is one run. Each message you send in it is a prompt.
- Claude Code reports cost for a whole session, when it ends. There is no cost per prompt. Codex reports no cost.
- Codex often does not record a command's exit code. Its outcome is then shown as unknown.
- Neither agent's log format is a public interface, so an update to one could need a change here.
- A test hidden behind a pipe, such as `npm test | tail`, is marked unclear, because its exit status proves nothing.
- Changes made by shell commands are noticed on disk while VS Code is open. They have no diff.
- An edit saved in the editor counts as yours, although a formatter could have made it.
- Search and file history cover the current project only. File history does not follow renames.
- Very long output is shortened when it is saved, and only the saved part can be searched.
- The agent's hidden reasoning is not stored.
- A long prompt shows its newest 300 entries first. **Show earlier activity** adds more.
- A history started before version 0.5 keeps its file size after deletions. The space is wiped and used again.

## Privacy

History is stored in VS Code's storage folder for the workspace. Chikaima has no telemetry and makes no network
requests itself. Runs leave this computer only in files you export. In a comparison, the agents you choose contact their own services as usual. Common kinds of keys and passwords are removed before saving. That relies on patterns, so it can miss
unusual ones.

## For other extensions

Other extensions can read the history through a versioned API:

```ts
const extension = vscode.extensions.getExtension<ChikaimaExports>("chikaima.chikaima");
const api = (await extension?.activate())?.getAPI(1);
const runs = await api?.runs();
```

It covers runs, search, file history and the prompts behind a commit, and says when runs change. It cannot change
anything. The types are in `api/chikaima.d.ts`; copy that file into your project. Within version 1, nothing is removed or
renamed. VS Code does not say which extension is asking, so any extension you install can read the history this way.

## Develop

```sh
npm install
npm run check        # types
npm test             # unit tests
npm run test:editor  # opens a real VS Code window with a temporary profile
npm run package      # builds the .vsix
```

Press F5 in VS Code to try it. To support another agent, implement `AgentAdapter` in `src/adapters/types.ts`.
Adapters return events and never write to the store, so redaction always applies.
