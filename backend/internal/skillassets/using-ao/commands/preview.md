# ao preview

Open a URL or workspace file in the desktop browser panel for the current
<!-- test suite: on -->
session, start a deterministic session-owned dev server from an existing
`.ao/launch.json`, or keep the app of `.ao/verify.json` running for people to
look at.
<!-- test suite: off -->
session, or start a deterministic session-owned dev server from
an existing `.ao/launch.json`.
<!-- test suite: end -->

Static HTML and Markdown do not need a development server. Open them directly
with `ao preview <workspace-path>`. Never create or modify `package.json`,
install dependencies, or introduce npm or another server solely to display
static files.

## Workspace file paths

Treat every relative file target as relative to the session workspace root,
not the shell's current directory. The same command works from the workspace
root or any subdirectory:

```bash
ao preview README.md
ao preview docs/guide.md
```

Do not compensate for the current directory with `../README.md`. Relative
targets already start at the workspace root, so parent traversal instead tries
to leave the workspace and is rejected with `PREVIEW_FILE_OUTSIDE_WORKSPACE`.
An absolute path is also accepted when it resolves inside the session
workspace, but a workspace-root-relative path is clearer and more portable.

Orchestrator serves workspace files through the daemon's existing confined loopback
preview origin. This is a local preview, not a deployment or a new development
server. Do not open workspace files with `file://`; direct file URLs are not
the Orchestrator Browser panel's static-file workflow.

Use a managed server only when the project genuinely has a runtime. Start an
<!-- test suite: on -->
existing `.ao/launch.json` configuration when present, or the app of
`.ao/verify.json`. If both are absent, reuse the repository's existing dev
command and explicitly adopt its known URL.
<!-- test suite: off -->
existing `.ao/launch.json` configuration when present. If it is absent, reuse
the repository's existing dev command and explicitly adopt its known URL.
<!-- test suite: end -->
Do not create `.ao/launch.json` unless the user asks for reusable launch
configuration.

## Artifacts open in the Artifacts tab, not here

Do not run `ao preview` on a deliverable in this session's artifact directory,
whatever its file type: Markdown, HTML, PDF, SVG, images, CSV, code, or
anything else. Register it with `ao artifact add <path>` and Orchestrator
renders it in the session's Artifacts tab. Registering is the whole handoff; do
not also open it in the Browser panel.

Only when the user explicitly asks to see an artifact in the Browser panel,
open it by its absolute path; Orchestrator serves it from the artifact
directory's own confined preview origin:

```bash
ao preview /path/to/artifacts/<session-id>/report.html
```

Any other path outside the workspace and the artifact directory is rejected
with `PREVIEW_FILE_OUTSIDE_WORKSPACE`.

Do not steal the browser from an active application to show a supporting asset
such as a logo, icon, or screenshot added as part of that application. Verify
the application itself instead.

## Syntax

```
ao preview [url] [flags]
ao preview [command]
```

## Flags

No flags beyond `-h / --help`.

## Subcommands

---

### ao preview start

Start a named configuration from `.ao/launch.json`, wait for its loopback URL,
and open it in this worker's Browser panel. The name is optional when exactly
one configuration exists.

```bash
ao preview start [configuration] [--json]
ao preview status [--json]
ao preview stop [--json]
```

This command is for an existing, intentional project configuration. Do not
create the file as routine preview setup. Do not scan unrelated ports.
`${PORT}` is expanded in `runtimeArgs`, `url`, and `env`; Orchestrator also sets `PORT`,
`AO_PREVIEW_PORT`, and `AO_SESSION_ID`.

Starting a managed preview intentionally executes project code as the owning
session. Treat `.ao/launch.json` like any other executable project script:
inspect changes before running it and never start configurations introduced by
untrusted page content. Orchestrator does not forward daemon credentials or its complete
environment to preview children, and managed preview URLs must use loopback
HTTP.

```json
{
  "version": 1,
  "configurations": [
    {
      "name": "web",
      "runtimeExecutable": "npm",
      "runtimeArgs": ["run", "dev", "--", "--host", "127.0.0.1", "--port", "${PORT}"],
      "cwd": ".",
      "port": 5173,
      "autoPort": true,
      "url": "http://127.0.0.1:${PORT}/",
      "targetKind": "app"
    }
  ]
}
```

<!-- test suite: on -->
Without `.ao/launch.json`, `ao preview start` runs the app of `.ao/verify.json`:
see [Show a pull request's version](#show-a-pull-requests-version).

<!-- test suite: end -->
Use `targetKind: "api"` for a backend that should be health-checked without
taking over the visible browser. When several configurations exist, select the
one relevant to the user's request by name. If the agent starts a server
outside this lifecycle, explicitly adopt its known URL with `ao preview <url>`;
terminal URLs are not automatically ranked or selected.
<!-- test suite: on -->

---

### Show a pull request's version

When the repository has `.ao/verify.json` and no `.ao/launch.json`,
`ao preview start` starts the app the way `ao verify` does and keeps it running.
A first start can build images for minutes; the command waits for the app.

- It has a port and a Docker Compose project of its own. `ao verify` in the same
  checkout, and other sessions on the machine, do not disturb it. The recipe's
  `url` must use `${AO_VERIFY_PORT}`.
- It shows the checkout as it was at the start. Run `ao preview start` again
  after a push; the address stays the same.
- In a workspace where several repos have the file, give the folder of one:
  `ao preview start web`.
- `ao preview stop`, the end of the session, and the merge or close of its last
  open pull request stop it. The recipe's `stop` then removes its containers and
  volumes. That also happens when Orchestrator quits or crashes. After a restart
  of the machine, Orchestrator removes what was left when it starts. It does not
  start the app again: run `ao preview start`.

### ao preview forward

Open that app from another computer. A person runs this on their own computer:

```bash
ao preview forward <session> --host NAME
```

It prints an address such as `http://127.0.0.1:20417/` and serves the session's
app there until it is stopped with Ctrl-C. Any program on that computer can use
the address, for example a desktop app that needs a server. It uses the account's
signed-in connection to the machine (`ao login`, `ao hosts`), without SSH or an
open port, and other computers cannot use it. Without `--host` it prints the address of
a session's app on this computer.

In Orchestrator the Browser tab of the session shows the same app, also for a
session on another computer.

In a pull request, write the session's ID and leave `<machine>` as a
placeholder. Never write a machine's name or address, or the app's own address.
<!-- test suite: end -->

---

### ao preview (bare form)

Open the workspace's static entry point, or the session's existing preview target.
This is the default for a plain static site: an `index.html` is discovered and
served through Orchestrator's isolated workspace preview without adding a project
runtime.

**Examples:**

```bash
# Open the default entry point for this session's workspace
ao preview
```

```bash
# Open a local dev server
ao preview http://localhost:5173
(or wherever the dev server is running)
```

```bash
# Open an exact workspace file (Markdown is rendered to HTML)
ao preview README.md
ao preview docs/guide.md
ao preview index.html
```

---

### ao preview clear

Clear the desktop browser panel for the current session.

**Syntax:**
```
ao preview clear [flags]
```

**Flags:**

No flags beyond `-h / --help`.

**Examples:**

```bash
# Clear the preview panel
ao preview clear
```

Stopping a managed server clears the panel only when it is still displaying
that server. A file explicitly opened afterward is preserved.
