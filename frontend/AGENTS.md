# Desktop app guide

Electron and React 19. The repo-wide rules in [../AGENTS.md](../AGENTS.md) also apply. Setup, commands and a map of the code are in [README.md](README.md). Read [../DESIGN.md](../DESIGN.md) before any visual change.

## Checks

Run `npm ci` here and in `../packages/product-ui/` first. This app compiles that package from source.

| When | Run |
| --- | --- |
| First | `npx vitest run src/renderer/<file>.test.tsx` |
| You changed a class or component | `npx vitest run src/renderer/design-system-guard.test.ts` and `npm run lint:design` |
| Always | `npm run typecheck` (needs several GB of memory) |
| Before the pull request | `npm test` |
| You changed `e2e/` or a main flow | `npm run typecheck:e2e && CI=true npm run test:e2e:renderer`. Once per machine, first run `npx playwright install chromium` |

`CI=true` stops Playwright from using another checkout's server on port 5173. If the port is taken, set `AO_E2E_PORT` to a free one.

## Show a change

Use the headless web path for screenshots, GIFs and UI checks. It has sample data, a fixed theme and size, and never touches `~/.ao`.

```bash
npm run web:capture -- --route /projects/ao-demo --out /tmp/board.png
npm run web:capture -- --route /projects/ao-demo --gif /tmp/flow.gif --click 'text=Resolve reviewer feedback' --pause 800
npm run web:preview
npm run web:preview -- --stop
```

- Add `--sample v2` for Orchestrator V2. [README.md](README.md#see-the-ui-in-a-browser) has the other options.
- **Stop a preview only with `--stop`**, or Ctrl+C in its terminal on Windows. Never `pkill`, `killall` or `kill` by name or port: other worktrees run the same command.
- Inside a session, run `ao preview [url]` so the page opens in the Browser tab. Don't just describe it. `ao preview`, `ao browser open` and `ao browser tab new` bring the tab forward. Other browser commands only badge it, so say "check the Browser tab".
- **Use the real app** ([ao-desktop-dev skill](../.agents/skills/ao-desktop-dev/SKILL.md)) only for main, preload or IPC changes; window chrome, translucency or menus; the Browser panel's `WebContentsView`; live terminals; changes to daemon data or event streams; file pickers, editor handoff or local files; the updater; Cloud sign-in; or dictation.

## UI rules

CI fails on these. [DESIGN.md](../DESIGN.md#hard-rules-checked-by-ci) has the full tables.

| | Use | Never |
| --- | --- | --- |
| Text strength | `text-foreground`, `text-muted-foreground`, `text-passive` | An opacity step (`text-muted-foreground/60`). `opacity-*` is for disabled, pending or dragged |
| Type size | `text-caption` (11), `text-xs` or `text-label` (12), `text-control` (13), `text-sm` or `text-body` (14), `text-subtitle` (16), `text-heading-sm` (18), `text-heading` (22) | `text-[Npx]`, a new size token |
| Icon size | `size-icon-xs` (12), `size-icon-sm` (14, default), `size-icon-md` (16), `size-icon-lg` (18) | `size-4`, `h-3 w-3`, `size={16}`, `[&_svg]:size-4` |
| Radius | `rounded-xs/sm/md/lg/full` or a token. Controls take `--radius-control`. A container's is its inner radius plus the gap | `rounded-[Npx]` |
| Color | `text-success`, `text-warning`, `text-caution`, `text-destructive`, `text-status-*` | Raw palette colors, also in constants |
| Dialogs | `DialogContent` with only size and layout, `ConfirmDialog`, Cancel as `<Button variant="secondary">` | A Cancel beside a ✕, a raw `<button>` |
| Motion | Duration and easing tokens | Scale or move on hover or press |
| Controls | `components/ui/*`, `Button`, `Pressable` | A raw `<button>`, `buttonVariants`, restyling color, height, radius or hover with `className` |
| Icons | `@/components/app-icons` | `lucide-react`, `@mynaui/icons-react` |
| Copy | Sentence case | `uppercase`, `…` or `...` |

- The shell has one gap, the window inset. The gap between the session panel and the inspector is half of it. Use no other fraction.
- No gradients.
- Every `oxlint-disable` and `@ts-expect-error` says why after ` -- `.
- Counts in `design-lint-baseline.json` only go down. Lower them with `npm run lint:design -- --update`. Never add a file to the legacy lists in `.oxlintrc.json`.
- **When a check fails, change the class.** Don't add an exception, invent a token or spell the same value another way.
- **Existing code is not precedent.** Take sizes from DESIGN.md, not from the component next to yours.

## Other rules

- **Message previews:** how the chat shows a message must match the sidebar row's preview. Both read it through `src/renderer/lib/chat-message-words.ts`. Put the rule in the chat function it calls, never in `bot-message-preview.ts`.
- **Words go through i18n.** Add each key to `en.json` and every other catalog in `src/renderer/i18n/`. Tests fail on a missing key and on English written in JSX.
- **Never edit** `src/api/schema.ts` or `src/renderer/routeTree.gen.ts` by hand.
- **Restart Electron** after a change to main, preload or IPC. The renderer reloads by itself.
- **`userData` stays** at `~/.ao/electron`, set in `src/main.ts`.
