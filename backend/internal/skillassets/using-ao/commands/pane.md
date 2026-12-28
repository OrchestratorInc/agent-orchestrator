# ao pane

Show or change how this session's tabs are split in the AO desktop window,
and run commands in this session's terminal tabs where the user can watch.
The window can show tabs side by side or stacked: your own chat or terminal,
shell terminals, reviewers and open files, and beside them other sessions on
this computer, each as a live pane the user can read and type into. Use it only when the user asks for
a split ("open a terminal next to the chat", "put the test output below") or
asks to run something where they can watch. Never open, move or close splits or
terminals on your own initiative: the window is the user's, and they did not
ask for a layout change.

When the user asks you to run something "in a terminal", "on the right", or
anywhere they can see it, run it in a terminal tab with `ao pane run` or
`ao pane split terminal --run`. Do not run it in your own shell instead: they
see only the terminal tab. An Orchestrator V2 orchestrator cannot run or type
commands in a terminal tab (`run`, `send` and `split --run` are refused); start
a worker for it instead.

Split panes are a Developer Mode preview. The window refuses changes while
Split panes is off (Settings → General), and only changes the session that is
on screen. If a command says so, tell the user rather than retrying.

```bash
ao pane                                    # tabs, their keys, and the splits
ao pane split terminal                     # new shell terminal right of the tab on screen
ao pane split terminal --side bottom       # ... or below it
ao pane split terminal --run "ls -la"      # new terminal on the right, run a command in it, print its output
ao pane run <terminal-key> "npm test"      # run a command in an existing terminal tab, print its output
ao pane read <terminal-key>                # print what a terminal tab shows now
ao pane send --no-enter <terminal-key> y   # type without Enter (prompt answers, TUI keys)
ao pane interrupt <terminal-key>           # Ctrl-C
ao pane close <terminal-key>               # close a terminal tab, running or exited
ao pane split file:src/app.ts --beside session
ao pane split session:<session-id>         # another session's live chat or terminal on the right
ao pane split <tab-key> --beside <tab-key> --side left
ao pane focus <tab-key>                    # bring a tab (and its split) on screen
ao pane remove <tab-key>                   # take a tab out of its split
ao pane ungroup                            # turn the split on screen back into tabs
```

## Tab keys

`ao pane` lists every tab with its key:

- `session`: your own chat or agent terminal.
- A shell terminal's handle id, for example `shellterm-…`.
- `reviewer:<id>` and `reviewer-chat:<id>`: the reviewer.
- `file:<path>`: an open file.
- `session:<session-id>`: another session shown in a pane of a split.

`split` also takes `terminal` (open a new shell terminal),
`file:<path>` for a file that is not open yet, workspace-relative or absolute
inside this session's workspace, and `session:<session-id>` for another session.

## Showing other sessions

An orchestrator can lay its workers out beside its own chat when the user asks
to watch them side by side ("show my workers", "put the three sessions next to
each other"). Take the ids from `ao session ls`, then split each one in:

```bash
ao pane split session:<worker-1>                               # right of your chat
ao pane split session:<worker-2> --beside session:<worker-1> --side bottom
ao pane remove session:<worker-1>                              # take one out again
```

- Each pane is that session's live chat (or its agent's terminal): the user
  reads it and types to it there. You still talk to workers with `ao send`.
  A terminal pane shares the agent's terminal with its own view; whichever is
  on screen sets the terminal's size.
- Only sessions on this computer can be shown; Cloud and remote sessions,
  archived or ended sessions, and your own session, are refused. An ended
  session's pane leaves the split, the rest even out, and the user gets a
  notice with a way to open it. While its chat holds a draft that is not
  safely saved, the pane stays; once the draft is safe (an attachment finishes
  saving), it leaves like any ended session's pane.
- Panes split their row evenly, and even out again when one leaves. One that
  would be under 160px (below its title bar) is refused with `NO_ROOM`:
  remove a pane or split the other way (`--side`). Shrinking the window later
  does not rearrange panes, so they can end up narrower than that.
- A session pane lives only in a split. Removing it, or the split, closes it;
  the session keeps running.

## Running commands in a terminal tab

- For `run` and `send`, everything after the tab key is typed as is, dashes
  included (`ao pane run <key> ls -la`). Put flags such as `--timeout`,
  `--lines` or `--no-enter` before the tab key.
- `run` and `split --run` type the command and press Enter, wait until the
  screen stops changing (`--timeout`, 15 s by default), then print the last
  `--lines` (60) lines. A long-running command (a dev server, a watcher) keeps
  running after `run` returns. Check on it with `ao pane read`, and stop it with
  `ao pane interrupt`.
- When the user asks you to close or kill a terminal, use `ao pane close`. It
  closes the tab and collapses its split. A terminal whose shell exits (`exit`,
  Ctrl-D) closes on its own.
- The terminal is a normal shell in this session's workspace. Commands run as
  the user and they see every keystroke, so run only what the user asked for or
  what the task needs.
- `ao pane` works only from inside your session: like `ao browser`, it proves
  the session with the `AO_BROWSER_CAPABILITY` AO gives your agent. It can't
  act on another session.
- Only this session's own terminal tabs can be driven. The agent tab, reviewers,
  other sessions' terminals and AO's login terminals are refused.

## Rules

- Run `ao pane` first and use the keys it prints; do not guess handle ids.
- `--beside` defaults to the tab on screen and `--side` to `right`. Sides are
  `left`, `right`, `top` and `bottom`.
- A new terminal from `split terminal` is a normal shell tab; run commands in it
  only if the user asked for that.
- `ao pane` (also `ls`), `split` (without `--run`), `focus`, `remove` and
  `ungroup` print the layout after the change. Add `--json` for the same data
  as JSON (`selected`, `shown`, `tabs`, `groups` with each pane's `x`, `y`,
  `width` and `height` as fractions). `read` prints the terminal's screen (as
  JSON with `--json`), and `run` and `split --run` print the terminal's last
  lines. `close` prints a one-line confirmation, and `send` and `interrupt`
  print nothing.
- Errors are final answers: `SPLIT_PANES_OFF`, `SESSION_NOT_ON_SCREEN`,
  `TAB_NOT_FOUND`, `NO_ROOM`, `NO_DESKTOP_WINDOW`, `PANE_TERMINAL_NOT_FOUND`,
  `PANE_TERMINAL_EXITED`, `UNSAVED_DRAFT`. Report them to the user instead of
  looping. `UNSAVED_DRAFT` means a session pane's chat holds a draft that is not
  safely saved yet: either its save failed, or an attachment in it is still
  being saved (nothing has failed then). `remove`, `ungroup` and `close` refuse
  any change that would take that pane off screen, including one that dissolves
  its split, and leave it for the user to close.
- `run`, `read`, `send` and `interrupt` work without the window. They need only
  the terminal tab's key.
