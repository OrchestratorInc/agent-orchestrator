# ao folder

Group a project's worker sessions into folders in the sidebar. A folder changes
only the list: branches, worktrees and the sessions stay as they are. A session
is in at most one folder, and folders do not nest. The user sees every change
at once, and can make the same changes in the sidebar.

## Syntax

```text
ao folder list [--project <id>] [--json]
ao folder create <name> [session...]
ao folder add <folder> <session...>
ao folder remove <session...>
ao folder rename <folder> <new-name>
ao folder delete <folder>
```

- `<folder>` is a folder's name or id (`fld_...`). `--project` (alias
  `--orchestrator`) defaults to your own project; you can change only that one.
- `create` with a name the project already has uses that folder.
- `add` moves sessions out of any other folder. `remove` takes them out and
  keeps the folder. Either all the sessions you name move, or none do.
- `delete` keeps the folder's sessions; they go back to the project's list.
- Only worker sessions go in folders, not orchestrators or subagents. An
  orchestrator can also file workers it started in another project. An
  archived session keeps its place and is back in it when restored.
- `list` shows who made each folder: `user`, or the session that did.
- The sidebar shows folders under a project's orchestrator. Without one they
  are kept, but not shown.
- Standalone sessions have folders of their own, shown in the sidebar's
  Standalone sessions list: `--project __standalone__`, the default in a
  standalone session. Only standalone sessions go in them.
- Folders are not available for Orchestrator Cloud projects.

## When to use it

- Only when the user asks. Never make, fill, rename or delete folders on your
  own.
- An orchestrator may suggest folders, once, when the user seems to lose track
  of their sessions: they ask which session holds something, mix sessions up,
  or say the list is hard to follow. Make them only after the user agrees. A
  few sessions, or one topic, need no folder.
- Run `ao folder list` first and reuse a folder that fits.
- Don't rename, delete or empty a folder the user made unless they ask.

## Example

```bash
ao folder create "Checkout redesign" shop-12 shop-15
ao folder add "Bug fixes" shop-18
```
