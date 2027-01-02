# Desktop app guide

Electron and React 19 app. The repo-wide rules in [../AGENTS.md](../AGENTS.md) also apply. Read [../DESIGN.md](../DESIGN.md) before any visual or UI decision.

## Where things are

| Need | Look in |
| --- | --- |
| Electron main process, daemon supervision, browser runtime | `src/main.ts`, `src/main/` |
| Preload bridge (`window.ao`) | `src/preload.ts` |
| Routes, components, hooks, state | `src/renderer/routes/`, `components/`, `hooks/`, `lib/`, `stores/` |
| Shared controls | `src/renderer/components/ui/`, `../packages/product-ui/src/` |
| Copy in every language | `src/renderer/i18n/` |
| Code used by both main and renderer | `src/shared/` |
| Generated daemon API types | `src/api/schema.ts` (run `npm run api` from the repo root) |
| Playwright tests | `e2e/` |
| macOS helpers, TinyASR speech engine | `native/` |
| Public manual | `src/docs/`, a separate npm package |
| Release and update docs | `docs/` |

## Checks

Run `npm ci` here and in `../packages/product-ui/` first; this app compiles that package from source.

```bash
npx vitest run src/renderer/<file>.test.tsx                    # first
npx vitest run src/renderer/design-system-guard.test.ts        # any class or component change
npm run typecheck                                              # needs several GB of memory
npm run lint:design
npm test                                                       # full Vitest suite
npx playwright install chromium                                # once per machine, before the next line
npm run typecheck:e2e && CI=true npm run test:e2e:renderer     # when e2e/ or a primary flow changes
```

`CI=true` stops Playwright from reusing a server that is already on port 5173, which may be another checkout's. If the port is taken, also set `AO_E2E_PORT` to a free one.

## Showing a change

- **Default for UI screenshots, GIFs, and renderer checks:** use the headless web path instead of launching Electron + daemon. It strips `AO_*` env vars, picks its own free loopback port, applies the Rosé Pine dark theme (`#191724`, non-translucent) at a fixed `1440x900` viewport, and renders against realistic sample data (`--sample v2` gives Orchestrator V2 bots with workers in every card state, unread rows and a live bot chat at `/orchestrators/web-app`; or a read-only snapshot from an isolated dev daemon via `--daemon http://127.0.0.1:<port>`, refusing port `3001`):

```bash
cd frontend
npm run web:capture -- --route /projects/ao-demo --out /tmp/board.png
npm run web:capture -- --route /projects/ao-demo --gif /tmp/flow.gif --click 'text=Resolve reviewer feedback' --pause 800
npm run web:preview                                                    # interactive server on a free port, reused per worktree
npm run web:preview -- --stop                                          # stop this worktree's preview and captures
npm run web:capture -- --url http://127.0.0.1:<port> --route /usage?view=spend --out /tmp/usage.png
```

- Stop a preview only with `npm run web:preview -- --stop` (`npm run web:capture -- --stop` does the same). It stops only the server and captures recorded for this worktree in `frontend/.web-preview/`, after checking each PID still runs here. On Windows it cannot verify ownership, so stop the preview with Ctrl+C in its terminal. Never `pkill`, `killall` or `kill` by script name or port: other worktrees run the same command.
- Run `ao preview [url]` from inside the session so a web page renders in the desktop Browser tab; do not just describe it. A new `ao preview` target, `ao browser open` or `ao browser tab new` reveals that tab. Passive browser commands only badge it, so mention "check the Browser tab" when those are the only update.
- **Fall back to the real Electron app** (`.agents/skills/ao-desktop-dev/SKILL.md`) only when the change needs real Electron or native behavior: main/preload/IPC changes, macOS window translucency/traffic lights/native titlebar or menus, `WebContentsView` browser panel composition, live PTY terminals, live daemon/SQLite mutations or SSE streaming, OS file pickers/editor handoff/local-file access, auto-updater, Cloud OAuth sign-in, or native dictation.

## UI hard rules

These are not taste. `src/renderer/design-system-guard.test.ts` fails CI on text strength, type size, icon size, corner radius, raw colours and dialog composition. The full tables are in `DESIGN.md`, "Hard rules, checked by CI".

- **Text strength:** only `text-foreground`, `text-muted-foreground` or `text-passive`. Never an opacity step (`text-muted-foreground/60`). `opacity-*` is for disabled, pending and dragging states, never for a label or icon.
- **Type size:** `text-caption` (11), `text-xs`/`text-label` (12), `text-control` (13), `text-sm`/`text-body` (14), `text-subtitle` (16), `text-heading-sm` (18), `text-heading` (22). Never `text-[Npx]` or a new font-size token.
- **Icon size:** `size-icon-xs` (12), `size-icon-sm` (14, the default), `size-icon-md` (16, icon buttons and the top bar), `size-icon-lg` (18). Never `size-4`, `h-3 w-3`, `size={16}` or `[&_svg]:size-4`.
- **Corner radius:** `rounded-xs/sm/md/lg/full` or a named token. Controls take `--radius-control`; a container's radius is its inner radius plus the gap between them. Never `rounded-[Npx]`.
- **Colour:** semantic tokens only (`text-success`, `text-warning`, `text-caution`, `text-destructive`, `text-status-*`), in classes and constants.
- **Dialogs:** every modal is `DialogContent` from `components/ui/dialog`, which owns the frame: pass only size and layout. The glass New task dialog and the attachment viewer use `surface="glass"` / `"bare"`. Cancel is `<Button variant="secondary">` and never sits beside a ✕. Confirmations use `ConfirmDialog`. No raw `<button>` inside a dialog.
- **Shell gaps** equal the window inset; the gap between the session panel and the inspector is half of it. No other fraction.
- **Build from `components/ui/*`.** Do not restyle a control's colour, height, radius or hover through `className`.
- **Design lint** (`npm run lint:design`): fix what it reports; CI fails on it. Counts in `design-lint-baseline.json` may only go down; lower them with `npm run lint:design -- --update`.
- **Orchestrator's lint rules** (`oxlint-plugin-ao`): no hover or press scale/translate, motion only from duration and easing tokens, no gradients, no `uppercase`, no raw `<button>` outside `components/ui`, icons only from `@/components/app-icons`, no borrowed `buttonVariants`, no `…` or `...` in copy (ratcheted, locale catalogs included). Every `oxlint-disable` or `@ts-expect-error` says why after ` -- `. Never add a file to the legacy lists in `.oxlintrc.json`.
- **Existing code is not precedent.** Take sizes from `DESIGN.md`, not from a neighbouring component. Its decisions log is history and quotes superseded values.
- **When the guard fails, change the class.** Do not add an exception, invent a token, or respell the literal (`h-[13px]`, an inline `style`).

## Other invariants

- A change to how the chat shows a message must also be right in the sidebar row's last-message preview. Both read a message through `src/renderer/lib/chat-message-words.ts`; put the rule in the chat function it calls, never in `bot-message-preview.ts`.
- User-visible text goes through i18n. Add each key to `en.json` **and** every other catalog in `src/renderer/i18n/`; tests fail on a missing key or on hardcoded English JSX.
- Never hand-edit `src/api/schema.ts` or `src/renderer/routeTree.gen.ts`.
- Changes to main, preload or IPC need an Electron restart; the renderer hot reloads.
- `userData` stays pinned to `~/.ao/electron` in `src/main.ts`.
