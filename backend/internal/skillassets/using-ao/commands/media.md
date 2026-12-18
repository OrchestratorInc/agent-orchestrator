# ao media

Post a local photo or video inline in the current **chat** session's thread,
directly above your final reply. Use it whenever a screenshot, photo, or video
recording shows something better than prose would.

In a chat session, the `media_post` tool does the same as `ao media`. It works
without shell access to the daemon, so use it when you have it. The rules below
apply to both.

```bash
ao media "$TMPDIR/screenshot.png" --caption "After fixing sidebar alignment"
ao media "$TMPDIR/demo.mp4" --title "Login flow"
```

## Rules

- Run it before writing your final reply. The photo or video is already on
  screen above the reply, so the reply neither introduces it, points to it, nor
  repeats it; say only what it leaves out.
- Supported photos: PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, SVG (up to 50 MiB).
  Photos appear inline and open at full size when clicked.
- Supported videos: MP4, M4V, MOV, WebM (up to 500 MiB). Videos play
  inline with playback controls, seeking, speed, loop, and fullscreen.
  Convert OGV files to MP4 or WebM before posting; OGV does not play inline.
- Write temporary captures outside the repository (for example under `$TMPDIR`)
  so they do not appear in the diff. Orchestrator stores its own durable copy.
- Chat sessions only. In a terminal session, write the file inside the session
  workspace and open it with `ao preview <workspace-relative-path>`. Run
  `ao preview clear` before removing temporary files, because the preview reads
  the workspace file on each request.
- To keep the file as a session artifact as well, add `--artifact` (or set
  `artifact: true` in `media_post`). Do this only when the user asks to keep
  the file, then run `ao artifact add` on the path it prints so the file is
  listed. If your shell cannot reach the daemon, share both the returned path
  and session ID (`AO_SESSION_ID`) and give the user the registration command
  for their shell:
  - POSIX: `AO_SESSION_ID=<session-id> ao artifact add "<path>"`
  - PowerShell: `$env:AO_SESSION_ID="<session-id>"; ao artifact add "<path>"`
  - Command Prompt: `set "AO_SESSION_ID=<session-id>" && ao artifact add "<path>"`
