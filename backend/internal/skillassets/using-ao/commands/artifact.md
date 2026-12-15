# ao artifact

Register files in the session's artifact directory as its deliverables, and
list or download any session's artifacts.

## Syntax

```text
ao artifact add <path>...
ao artifact ls <session> [--json]
ao artifact get <session> <path> [-o FILE | -o -]
```

A path is absolute, or relative to the artifact directory. Run from a folder
inside the artifact directory, a relative path is read from that folder when the
file is there. Put quotes around a path that contains spaces. It names a regular
file or a bundle directory (`.icon`, `.app`, `.bundle`, `.xcassets`), which is
listed as one artifact.

## What belongs in the artifact directory

- A durable file the human asked for or a finished output the human needs
  to review to make a decision, such as a preview clip, demo or comparison page.
  An orchestrator instruction counts as a user request only when it says the
  human asked for that output.
- Files a deliverable needs to work, such as images a page links to. Keep the
  relative links between them intact. Register and attach only the entry file
  unless the user also asked for a supporting file as a separate deliverable.

For local and cloud HTML, embed small assets and use relative links for large
media. Download saves only the selected file. For offline use, provide a
self-contained file or a single archive with the page and its dependencies
in the same relative layout.

Only sessions with a registered deliverable may store an unregistered
diagnostic needed for a [failure attachment](report.md).
Other working material goes in the system temp directory unless
the user asked for it: frames and partial renders, drafts, downloaded inputs,
caches, build output, logs, and the scripts that generate the deliverable. Do not
write deliverables into the git workspace, even temporarily or under `docs/` or
`notes/`.

A chart, table, or diagram that answers a question in a chat goes in the thread
(`html_render`), not here.

## What registering does

Only registered files are listed as the session's artifacts. Other files stay in
the directory, so a page's relative links to its images keep working, but they
are not listed. A session that registers nothing lists the files at the root of
its artifact directory instead.

Register each finished user-facing deliverable once.

```bash
ao artifact add report.html
```

- **Edits and overwrites** need no command. AO records new versions on its own.
- **A renamed or moved file** stays registered and keeps its version history and share link. Rename it with `mv` in the artifact directory.
- **A copied file** is a new file. Link the worker's original deliverable instead of copying it to your artifact directory.
- **Supporting files**, such as a page's images, stay unregistered.

## Iterating on a deliverable

A later round on the same thread or topic is a revision, not a new deliverable,
even when it covers a new detail. Do not write a new file and register it.

- Edit or overwrite the existing artifact. To retitle it for the latest state,
  rename it with `mv` to an unused name, for example
  `mv draft-report.html q3-report.html`. Moving it onto another artifact's path
  drops the moved artifact's history.
- When the user asks to keep before/after comparisons, keep one HTML page per
  thread, such as `design-polish.html`, register it once, and add each round to
  it. Its images are supporting files and stay unregistered.
- A before/after the user asked to see but not keep goes in the chat thread
  (`ao render` or `html_render`). A terminal session has no thread, so it uses
  the one comparison page above.
- Keep internal review visuals in the system temp directory.

The command prints how many files stay unlisted and names the ones at the root
of the directory. If one of those is a deliverable, register it too.

## Listing and downloading

`ao artifact ls` includes supporting files. To verify registration, run
`ao artifact ls <session> --json` and check for `"registered": true` on the
specific file in `artifacts`. A path alone does not establish registration.
`ao artifact get` downloads one file by the path `ls` prints; a bundle directory
such as `.app` cannot be downloaded. It saves the file under its own name in the
current folder, and stops if a file with that name is already there. `-o FILE`
saves it to FILE and replaces FILE if it exists; `-o -` writes it to standard
output. Both work for another machine's session with `--host NAME`, and for an
Orchestrator Cloud session with `--host cloud`. `ao artifact add` runs only on
this machine.

`ao report --artifact` does not register a file. Neither does keeping a render
with `ao render --artifact` or `artifact: true` in `html_render`: run
`ao artifact add` on the path it returns.
