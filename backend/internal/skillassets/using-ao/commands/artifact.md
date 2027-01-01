# ao artifact

Register files in the session's artifact directory as its deliverables, list
or download any session's artifacts, and publish this session's artifacts as
share links.

## Syntax

```text
ao artifact add <path>...
ao artifact ls <session> [--json]
ao artifact get <session> <path> [-o FILE | -o -]
ao artifact share [<session>] <path> [--json]
ao artifact unshare [<session>] <path> [--json]
ao artifact shares [<session>] [--json]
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

Before/after pictures and recordings for a PR go on the PR, not here:
[pr.md](pr.md) says how to attach them.

A chart, table, or diagram that answers a question in a chat goes in the thread
(`html_render`), not here.

## Videos

Save a video as MP4 (H.264 and AAC) with its index first and a keyframe every 2
seconds, so it starts and seeks quickly for everyone who opens it:

```bash
ffmpeg -i in.mov -vf "scale=w='min(1920,iw)':h='min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p" \
  -c:v libx264 -crf 20 -maxrate 6M -bufsize 12M -force_key_frames "expr:gte(t,n_forced*2)" \
  -c:a aac -b:a 128k -movflags +faststart out.mp4
```

With Remotion, render with `--gop=60 --max-rate=6M --buffer-size=12M`. Skip this
when there is no `ffmpeg`: do not install it for this. Most videos still play.

## What registering does

Only registered files are listed as the session's artifacts. Other files stay in
the directory, so a page's relative links to its images keep working, but they
are not listed. A session that registers nothing lists the files at the root of
its artifact directory instead, and its done report names them so you can
register or move them.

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

- The user can edit an HTML page's text in the viewer, so the file may differ
  from what you last wrote. Read it again before you change it, and keep their
  wording. Write visible text as plain HTML, not from a script: only text in the
  markup can be edited there.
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

## Share links

Inside a session, omit the session argument to use the current session.
Outside a session, supply its ID. An explicit empty or whitespace-only session
argument is a usage error (exit 2) for `share`, `unshare` and `shares`.

Saving or attaching a file does not authorize publishing it. Publish an
artifact only when the user asks for a link, or the project's rules require one
(for example a proof page on every fix PR).

```bash
ao artifact share proof/index.html
```

- `share` publishes a file in this session's artifacts as a private link and
  prints it. Only the user can open it: they review it and make it public, or
  share it with people, from the Share menu in the desktop app. You never make a
  link public or share it with anyone. An HTML page goes with the images and
  other files it uses from its own folder; the command names any it left out.
  Write each image's path in the markup, or as one whole string in a script
  (`"icons/logo.png"`). A path a script builds from parts
  (`` `icons/${name}` ``) goes only when the file names in the script complete
  it. The command lists a path it could not complete as `script_path`: fix the
  page and share it again.
- Sharing the file again updates the same link while it is still private, so
  run it after each change you want the link to show. Once the user has made
  the link public or shared it with someone, `share` refuses (exit 5): only the
  user can change that link, from the app. Tell them the file changed.
- While the Artifacts v2 preview is on, slides (`.slides.html`), sheets
  (`.sheet.html`) and whiteboards (`.board.html`) can't be published, except from
  a Cloud session: `share` refuses them (exit 5). When it does, do not publish a copy under another name;
  tell the user. `unshare` still works for one published earlier.
- `unshare` unpublishes the link: it stops opening at once. It takes the link's
  `shareId` in place of the path, also once the session is deleted.
- `ao session delete <id> --delete-artifacts` unpublishes the session's links
  too. Exit 5 means nothing was deleted because a link can't be closed: tell the
  user to sign in as the account that published it, or delete without the flag.
  Exit 1 naming links that still open means the session is gone: give the user
  the `unshare` commands it prints.
- `shares` lists this session's links: path, link, who it opens for, and who it
  is shared with.

The links belong to the person signed in with `ao login` on this machine, and
show in the desktop app's Share menu and in `ao session get` (not with `--host
cloud`; there, list them with `ao artifact shares <session> --host cloud`). Without `ao login`
these commands fail; then ask the user to publish with the desktop app's Share
button. In an Orchestrator Cloud session they need no login: the links belong
to the person who started the session. With `--host cloud`, Orchestrator must also be running on this machine. These commands act
only on the links of this session's own artifacts. `--host NAME` shares another
machine's session and `--host cloud` an Orchestrator Cloud session; name the
session before the path, as in `ao artifact share <session> <path> --host
cloud`. `--dry-run` checks that you may share without publishing, except with
`--host cloud`.
