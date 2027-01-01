# Desktop app

The Orchestrator desktop app: Electron and React 19. It's a thin UI over the Go daemon, so product logic belongs in `backend/`.

This page gets you from a fresh clone to a change you can show. Rules are in [AGENTS.md](AGENTS.md), and the design rules are in [DESIGN.md](../DESIGN.md).

## Set up

You need Node 24 and the Go version in `backend/go.mod`.

```bash
cd frontend
npm run dev:warm
npm --prefix ../packages/product-ui ci
```

The first command installs everything and prepares the build. If another checkout already did that, it clones the result in seconds. The second is needed for type checks and tests.

## See the UI in a browser

Use this for most work. It needs no Electron and no daemon, and never touches your real data.

```bash
npm run web:preview
```

It opens the app with sample data on a free port and reloads as you edit. Stop it with:

```bash
npm run web:preview -- --stop
```

Take a screenshot, or a GIF if you have `ffmpeg`, without opening a browser:

```bash
npm run web:capture -- --route /projects/ao-demo --out /tmp/board.png
```

```bash
npm run web:capture -- --route /projects/ao-demo --gif /tmp/flow.gif --click 'text=Resolve reviewer feedback' --pause 800
```

| Option | What it does |
| --- | --- |
| `--sample v2` | Shows Orchestrator V2: two bots, workers in every state and a live chat at `/orchestrators/web-app` |
| `--daemon http://127.0.0.1:<port>` | Uses a read-only copy of a dev daemon's data. Refuses port 3001, your real one |
| `--url http://127.0.0.1:<port>` | Captures from a preview that is already running |

Run `npm run web:capture -- --help` for the rest.

## Run the real app

You need this only for Electron itself, native behavior, live terminals or changes to data.

```bash
AO_DEV_SKIP_INTRO=1 npm run dev
```

It starts Electron and its own daemon, with separate data in `~/.ao/dev`. Leave out `AO_DEV_SKIP_INTRO=1` when you work on onboarding. Stop it with `npm run dev:stop`.

React and CSS changes reload by themselves. After a change to `src/main.ts`, `src/main/`, `src/preload.ts` or IPC, type `rs` in the terminal.

To run two checkouts at once, or to see your real sessions, follow the [ao-desktop-dev skill](../.agents/skills/ao-desktop-dev/SKILL.md).

## Find your way around

| Looking for | Go to |
| --- | --- |
| A page | `src/renderer/routes/` |
| A component | `src/renderer/components/`. Shared controls are in its `ui/` folder |
| State and data | `src/renderer/hooks/`, `stores/`, `lib/` |
| Words, in every language | `src/renderer/i18n/` |
| Colors, sizes and motion | `src/styles/tokens.css` |
| Electron and the daemon's process | `src/main.ts`, `src/main/` |
| The bridge between the two (`window.ao`) | `src/preload.ts` |
| Types for the daemon's API (generated) | `src/api/schema.ts` |
| Browser tests | `e2e/` |
| The public manual | `src/docs/` |

## Check your change

```bash
npx vitest run src/renderer/<file>.test.tsx
npm run typecheck
npm run lint:design
```

Before a pull request, also run `npm test`. [AGENTS.md](AGENTS.md#checks) says when you need more.

## Build an installer

```bash
npm run package
```

This makes an app for your platform. `npm run make` makes installers, and on Linux it needs `rpm` as well. Real releases are made elsewhere: see [Releases](docs/desktop-release.md). Never run `npm run publish`.

## When something breaks

| Problem | Try this |
| --- | --- |
| Type errors in API types | `npm run api` from the repository root |
| `aoBridge.<method> is not a function` | The preload is old. Type `rs`, or restart the app |
| Black window with `Invalid hook call` | `node_modules` is linked from another checkout. Delete the link and run `npm ci` |
| Blank window | Start with `ELECTRON_ENABLE_LOGGING=1` to see renderer errors in the terminal |
| Blank window or a crash on Linux | Start with `AO_DISABLE_GPU=1` |
| `Failed to resolve import` after merging `main` | Stop the app, run `npm ci`, and start it again |
| The app exits right away | Another checkout is using the same dev profile. See [the skill](../.agents/skills/ao-desktop-dev/SKILL.md#run-two-checkouts) |
| Native modules fail to build | Install Python and C++ build tools for `node-gyp` |

## More

- [Local logs](docs/local-logs.md): what the app writes down when it crashes, quits or updates.
- [Releases](docs/desktop-release.md): who publishes, and how the files are checked.
- [Cloud suggestions](src/renderer/lib/cloud-suggestions/README.md): when the app suggests moving work to Cloud.

## Details

**`dev:warm`** clones another checkout's install when the lockfile, Node, npm and platform match, and otherwise runs `npm ci` and keeps a copy in `~/.ao/warm` (`AO_WARM_DIR`). Windows always runs `npm ci`. It writes only git-ignored files and keeps a `node_modules` that still matches the lockfile. It then runs each build step whose inputs changed, sharing results through `~/.ao/build-cache/outputs` (`AO_BUILD_CACHE_DIR`; `AO_DEV_BUILD_CACHE=0` turns that off).

Its options are `--dry-run`, `--worktree <path>`, `--skip-prepare`, `--replace` (swap an existing `node_modules`) and `--reuse-daemon <ao binary>` (when you know the backend hasn't changed).

To warm every new Orchestrator session, add this as a **Setup** step in the project's settings. The `echo` matters, because a failing step stops the session from starting:

```bash
cd frontend && (npm run dev:warm || echo "dev:warm failed; run npm ci in frontend/")
```

**Previews** drop `AO_*` variables, turn off translucency, use the Rosé Pine dark theme at 1440x900, and answer with sample data. Requests that would change something get a `405`. Each worktree records its preview in `.web-preview/` and reuses it. Asking for a different port, `--daemon`, `--sample`, theme or style then fails with a hint. `--sample v2` can't be combined with `--daemon` or `--url`; to capture a running V2 preview, start it with `--sample v2` and pass `--route` with `--url`. The sample data is in `src/renderer/lib/mock-data.ts` and `scripts/web-preview-bridge.mjs`.

**`--stop`** ends only what this worktree started, after checking each process. On Windows it can't check, so press Ctrl+C in the preview's terminal instead. Never stop a preview by name or port, because other worktrees run the same command.

**`npm run dev:web`** is plain Vite with no sample data. `/api` and `/mux` return 502. `AO_DEV_API_TARGET=http://127.0.0.1:3002` sends them to a daemon, but only for scripts: the daemon refuses browser requests with `403 ORIGIN_FORBIDDEN`. They reach that daemon's real data, so use a dev one.
