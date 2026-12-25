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

## Privacy

History is stored in VS Code's storage folder for the workspace. Chikaima has no telemetry and makes no network
requests itself. In a comparison, the agents you choose contact their own services as usual. Common kinds of keys and passwords are removed before saving. That relies on patterns, so it can miss
unusual ones.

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
