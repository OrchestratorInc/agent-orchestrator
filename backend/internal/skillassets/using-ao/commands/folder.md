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
ao folder ... --host cloud --project <Cloud project id> [--org <org>]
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
- Orchestrator Cloud projects have folders too, shared by everyone in the
  project. An orchestrator there uses them as described here, for its own
  project only. From this computer, `--host cloud --project <Cloud project id>`
  lists them, and changes them when the user runs it in their own terminal; an
  agent here can only list them. `--host` takes no other machine.

## When to use it

- Only when the user asks. Never make, fill, rename or delete folders on your
  own. The one exception: start a new worker in a folder that fits (see
  Starting a worker in a folder).
- A request to organize, group, sort or tidy sessions, or to put them into
  folders ("make folders here too", "organize these"), asks you to use this
  command. It is not a feature request: do it yourself, right away. Don't
  start a worker, open an issue or change code for it. Build or change folder
  support only when the user explicitly asks for that feature.
- "Here", "these" and "my sessions" mean your own list: for an orchestrator,
  the workers in `ao session ls --orchestrator <your-id>`; for a standalone
  session, the Standalone sessions list.
- If the list they mean belongs to another orchestrator or another computer,
  you can't change it from here. Say so, and point them to that orchestrator,
  by name, or to Orchestrator on that computer, to ask there.
- Steps:
  1. Run `ao folder list`, and list those sessions.
  2. Reuse a folder that fits with `ao folder add`.
  3. Make only the folders still needed with `ao folder create <name>
     <session...>`.
  4. Reply in one line with what went where.
- An orchestrator may suggest folders, once, when the user seems to lose track
  of their sessions: they ask which session holds something, mix sessions up,
  or say the list is hard to follow. Make them only after the user agrees. A
  few sessions, or one topic, need no folder.
- Don't rename, delete or empty a folder the user made unless they ask.

## Example

```bash
ao folder create "Checkout redesign" shop-12 shop-15
ao folder add "Bug fixes" shop-18
```

## Starting a worker in a folder

`ao spawn --folder <folder>` (`folder` on the `session_spawn` tool) files the
new worker as it starts, so it never shows outside the folder. As an
orchestrator it names a folder of your own list, also for a worker in another
project. A name your list does not have makes the folder.

- When your list has folders, run `ao folder list` before you start a worker
  and file it in the one whose topic fits. This is the one way you may fill a
  folder unasked. When none fits clearly, start it in no folder.
- Make a new folder this way only when the user asked for folders, such as
  "put the checkout work in its own folder".

```bash
ao spawn --orchestrator shop --folder "Checkout redesign" \
  --name "Fix the coupon field" --prompt "Fix the coupon field on the checkout page."
```
