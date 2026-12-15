# ao preview

Open a URL or workspace file in the desktop browser panel for the current
session.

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

An open workspace file reloads by itself when the page or a file it loaded
changes.

When the project has its own dev server, reuse the repository's existing dev
command and open the address it prints. A `localhost` address is the computer
the session runs on, and opens in the user's Browser panel from there too.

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
