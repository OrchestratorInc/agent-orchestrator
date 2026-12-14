# ao artifact

Register files in the session's artifact directory as its deliverables, list
or download any session's artifacts, and publish this session's artifacts as
share links.

## Syntax

```text
ao artifact add <path>...
ao artifact ls <session> [--json]
ao artifact get <session> <path> [-o FILE | -o -]
ao artifact share <path> [--access anyone|restricted] [--invite WHO]... [--uninvite WHO]... [--json]
ao artifact unshare <path> [--json]
ao artifact shares [--json]
```

A path is absolute, or relative to the artifact directory. Run from a folder
inside the artifact directory, a relative path is read from that folder when the
file is there. Put quotes around a path that contains spaces. It names a regular
file or a bundle directory (`.icon`, `.app`, `.bundle`, `.xcassets`), which is
listed as one artifact.

## What belongs in the artifact directory

- A finished deliverable the user asked for or will open directly: a document,
  page, dashboard, image, video, dataset, or export.
- Files a deliverable needs to work, such as images a page links to. Keep the
  relative links between them intact.

Everything else is working material and goes in the system temp directory unless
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

Register each deliverable once, when it first exists:

```bash
ao artifact add report.html
```

- **Edits and overwrites** need no command. AO records new versions on its own.
- **A renamed or moved file** stays registered and keeps its version history and share link. Rename it with `mv` in the artifact directory.
- **A copied file** is a new file, so run `ao artifact add` on the copy if it is a deliverable.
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
- Review visuals nobody asked to see go in the system temp directory, not in
  the artifact directory.

The command prints how many files stay unlisted and names the ones at the root
of the directory. If one of those is a deliverable, register it too.

## Listing and downloading

`ao artifact ls` prints a session's artifacts: path, kind, size and last change.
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

## Share links

Saving or attaching a file does not authorize publishing it. Publish an
artifact only when the user asks for a link, or the project's rules require one
(for example a proof page on every fix PR).

```bash
ao artifact share proof/index.html
```

- `share` publishes a file in this session's artifacts and prints its link. An
  HTML page goes with the images and other files it uses from its own folder;
  the command names any it left out. Sharing the file again updates the same
  link, so run it after each change you want the link to show.
- A new link opens for anyone with it. `--access restricted` opens it only for
  the link's owner and the people it is shared with; `--access anyone` opens it
  again. `--invite` and `--uninvite` take an email, `team:NAME`, or `workspace`
  (everyone in the Orchestrator Cloud organization). Inviting sends no email.
  On a file that is already published, these flags change only who the link
  opens for; the file is not published again.
- `unshare` unpublishes the link: it stops opening at once.
- `shares` lists this session's links: path, link, who it opens for, and who it
  is shared with.

The links belong to the person signed in with `ao login` on this machine, and
show in the desktop app's Share menu and in `ao session get` (not with `--host
cloud`; there, list them with `ao artifact shares <session> --host cloud`). Without `ao login`
these commands fail; then ask the user to publish with the desktop app's Share
button. With `--host cloud`, Orchestrator must also be running on this machine. These commands act
only on the links of this session's own artifacts. `--host NAME` shares another
machine's session and `--host cloud` an Orchestrator Cloud session; name the
session before the path, as in `ao artifact share <session> <path> --host
cloud`. `--dry-run` checks that you may share without publishing, except with
`--host cloud`.
