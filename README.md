# Chikaima

A VS Code extension that keeps a history of what AI coding agents do in your project: each prompt, the tokens it
used, the files it changed, the commands and tests it ran, and the commits that came from it.

Chikaima does not write code. It records the agents you already use. This version supports **Claude Code**.

## Use it

1. Open a project and choose **Start Recording** when asked, or click **Chikaima off** in the status bar.
2. Use Claude Code as usual, in the terminal or in VS Code.
3. Open the Chikaima view and pick a run.

| Command | What it does |
| --- | --- |
| Search History | Finds words in prompts, replies, commands, output, diffs and commit messages. Filters by file, commit, person or agent, model and date |
| Show Agent History of File | Lists every recorded change to a file, with its prompt, agent and commit. Also in the Explorer's right-click menu |
| Find Run for Commit | Opens the prompt behind a commit. Accepts a SHA, tag or branch |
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

### Searching

Every word must appear, in any order. A word also matches longer ones that start with it, so `greet` finds
`greeting`. Use quotes to keep words together: `"exit code 1"`. With words, the file and commit filters narrow the
search to the prompts behind that file or commit. Without words, they list the changes themselves.

## Where values come from

- **reported**: the agent, git or a check you configured said so.
- **estimated**: calculated from partial information, such as line counts for a subagent's edits.
- **inferred**: worked out from evidence, such as a commit matched by the files it contains.
- **human-entered**: typed by a person. Nothing uses this yet; it is reserved for ratings and comments.

Anything unknown is shown as unknown.

## Limits

- One Claude Code session is one run. Each message you send in it is a prompt.
- Claude Code reports cost for a whole session, when it ends. There is no cost per prompt.
- Claude Code's log format is not a public interface, so an update to it could need a change here.
- A test hidden behind a pipe, such as `npm test | tail`, is marked unclear, because its exit status proves nothing.
- Changes made by shell commands are noticed on disk while VS Code is open. They have no diff.
- An edit saved in the editor counts as yours, although a formatter could have made it.
- Search and file history cover the current project only. File history does not follow renames.
- Very long output is shortened when it is saved, and only the saved part can be searched.
- The agent's hidden reasoning is not stored.

## Privacy

History is stored in VS Code's storage folder for the workspace. Chikaima has no telemetry and makes no network
requests. Common kinds of keys and passwords are removed before saving. That relies on patterns, so it can miss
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
