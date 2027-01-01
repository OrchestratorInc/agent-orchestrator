---
name: agent-orchestrator-design-system
description: "Use for any renderer UI, visual polish, component, layout, theme, motion, or interaction change in Agent Orchestrator. Read before proposing or implementing visual work."
---

# Design system

Rules for everything visible in the desktop app. Read this page before any UI change, then the page for the area you touch:

| You change | Also read |
| --- | --- |
| Sidebar, orchestrator and session rows, folders | [docs/design/sidebar.md](docs/design/sidebar.md) |
| Board, cards, archive | [docs/design/board.md](docs/design/board.md) |
| A dialog, Settings, Add Project, Clone Repository | [docs/design/dialogs.md](docs/design/dialogs.md) |
| Toasts, the bell, notifications | [docs/design/notifications.md](docs/design/notifications.md) |
| Chat or terminal | [docs/design/chat.md](docs/design/chat.md) |
| An icon | [ICONS.md](ICONS.md) |

**Existing code is not precedent.** Much of the app predates these rules. Take sizes and classes from this page, not from the component next to yours. When old code breaks a rule, keep its behavior and move what you touch toward the rule.

[The decisions log](docs/design/decisions.md) records why rules were made, and details of recent surfaces. Older rows quote values that were later replaced. Where a row and a rule disagree, the rule wins.

## Hard rules, checked by CI

These apply to every file under `frontend/src/renderer` and `packages/product-ui/src`. Three checks enforce them. Each prints the file, the class and what to write instead.

`src/renderer/design-system-guard.test.ts` covers:

| Rule | Never write | Write |
| --- | --- | --- |
| Text strength | `text-muted-foreground/60`, `text-foreground/80` | `text-foreground`, `text-muted-foreground` or `text-passive` |
| Type size | `text-[12.5px]`, `text-[length:11px]`, or a retired name (`text-micro`, `text-2xs`, `text-sm-md`, `text-md-sm`) | A class from the [type scale](#type-scale) |
| Icon size | `size-4`, `h-3 w-3` or `size={16}` on an icon, `[&_svg]:size-4`, or a retired name (`size-icon-base`, `size-icon-xl`, `size-icon-2xs`) | A class from [icon sizes](#icon-sizes) |
| Corner radius | `rounded-[7px]` | `rounded-xs` (4), `rounded-sm` (6), `rounded-md` (8), `rounded-lg` (10), `rounded-full`, or a named token such as `rounded-(--radius-control)` |
| Color | A raw palette color (`text-orange-300`, `bg-emerald-400/20`), in a class or a constant | `text-success`, `text-warning`, `text-caution`, `text-destructive`, a `text-status-*` tone, or another theme color |
| Cursor | `cursor-pointer`, `cursor-not-allowed` | Nothing. `styles.css` sets it. See [Cursors](#cursors) |
| Dialogs | A raw Radix dialog, a frame class on `DialogContent`, a Cancel that isn't `variant="secondary"`, a ✕ beside a Cancel (pass `showCloseButton={false}`), a `*Confirm*.tsx` without the confirm layout, a raw `<button>` | `DialogContent`, `DialogTitle`, `DialogDescription` and `DialogClose` from `components/ui/dialog`, or `ConfirmDialog`. See [Modal composition](#modal-composition) |

Identity colors picked by hash (project tiles, commenter dots, build channel dots) are the only raw colors allowed. The guard names them.

Orchestrator's own lint rules (`frontend/oxlint-plugin-ao`), run by `npm run lint:design`:

| Rule | Never write | Write |
| --- | --- | --- |
| Hover and press | `hover:scale-105`, `active:scale-95`, `group-hover:-translate-y-0.5` | Change the surface. Controls never move |
| Motion | `duration-200`, `duration-[180ms]`, `ease-[cubic-bezier(…)]`, `ease-in` | A step from [Motion](#10-motion). `duration-0` for none |
| Gradients | `bg-linear-to-b`, `bg-[linear-gradient(…)]` | Surfaces and hairlines. Fade clipped content with a `mask-*` utility |
| ALL CAPS | `uppercase` | Sentence case in the copy, without wide tracking |
| Buttons | A raw `<button>` outside `components/ui` | `Button` for an action, `Pressable` for a row, card, tab or disclosure |
| Actions inside a row | A compact sidebar icon `Button` without `sidebar-icon-action`, or a `Button` in a `NavRowHighlight` row with the default `--radius-control` | `sidebar-icon-action` in the sidebar, or a radius smaller than the row's |
| Imports | `lucide-react`, `@mynaui/icons-react`, `buttonVariants`, `badgeVariants`, `toggleVariants` | `@/components/app-icons`, and the `components/ui` component (`<Button asChild>`) |
| `:has()` | One anchored to nothing below the root (`[body:has(…)_&]`) | Anchor it to a class, attribute or tag, or use `has-*` |
| Ellipses in copy | `…` or `...` in a locale string, JSX text, a string prop or a `t()` default | "Loading pull request", "Rename". Cut long text with CSS `truncate` |
| Suppressions | `oxlint-disable-next-line <rule>`, `eslint-disable` or `@ts-expect-error` without a reason | The same, with ` -- <why>` |

`@shadcn/lint`, in the same command, fails on a raw color or a class that generates no CSS.

**Counts only go down.** Off-scale values (`p-[13px]`), restyled primitives, inline styles, dynamic class strings and ellipses are counted per file in `frontend/design-lint-baseline.json`. After you fix some, run `npm run lint:design -- --update`. Never use `--rebaseline` to get past a finding, and never add a file to the legacy lists in `frontend/.oxlintrc.json`.

**When a check fails, change the class.** Don't add an exception to the guard, invent a token, or spell the same value another way (`h-[13px] w-[13px]`, an inline `style`). A real exception to a lint rule, such as Finder's own brand colors, is a disable comment with its reason. If a design really needs a size the scales don't have, change this page and the guard together, in their own pull request.

**The checks miss some things.** Reviewers still look for inline styles, sizes set in `.css` files, icon sizes passed through props, `opacity-*` used to dim a label, and a Cancel or ✕ passed in from another component.

The first-run illustrations (`components/onboarding/Onboarding{Schematic,Previews,Phone}.tsx`) are drawings of the app, not interface. They are the only files the guard skips.

## 1. What matters most

The reader is an engineer running several agents at once. They need to see the state in seconds, open the right session, step in, and get back without losing their place.

When requirements compete, keep them in this order:

1. True state and safe actions.
2. The task at hand and the next useful action.
3. The session's chat, terminal, files, pull request and reviews.
4. Fast scanning across projects and sessions.
5. A consistent look and refined motion.

Never let polish hide a state change, a destructive action, a failed connection or uncertainty.

When the same feedback comes up twice, add it here as a rule.

## 2. Look

Dark first, calm and dense. It should feel like a desktop tool, not a SaaS dashboard.

- **Structure** comes from type, alignment, spacing and surface tone. Add a one-pixel line only when those aren't enough.
- **Surfaces** are layers of charcoal, never pure black.
- **Color** is rare. Every colored element answers "what does this mean?"
- **Shape** is modest. Controls are rounded, metadata is plain text, and little is a pill.
- **No decoration.** No gradients, glow, textures, stock images, emoji or glass. Four transient surfaces may use glass: see [docs/design/dialogs.md](docs/design/dialogs.md#glass).

## 3. Shell

One shell stays in place. Routes replace only the center.

| Region | Job |
| --- | --- |
| Sidebar | Where am I, and what can I switch to? |
| Center | The task: home, board, session, terminals or settings |
| Inspector | Detail and secondary actions. Collapsible and resizable |
| Top bar | Orientation and the few most useful actions |

When space runs out, keep the task, then shrink the sidebar, then collapse the inspector. Don't shrink targets below a usable size.

**Home** is the New session page, which the sidebar's Sessions **+** also opens. Only Home shows recents, under the composer:

- Orchestrators only, one row per project, most recent first, with the time of last activity. Three show, and a quiet Show more opens ten in place.
- With Orchestrator V2, a row has the bot's mascot and name. In V1 it has the project's avatar and name, for projects with an orchestrator session.
- Rows use `NavRowHighlight` with the pill on `bg-card`, not a flat hover wash.

**The brand mark** in the sidebar goes home. It has no hover or focus fill (`[data-sidebar-brand]`).

**Terminals** is for standalone shells. Don't send people there from board shortcuts.

### Resize grips

The sidebar and inspector share `ResizeHandle`.

- On hover only, a 2px line appears over the center pane's border and fades out at both ends. Nothing shows on click or drag.
- The line is pure CSS. `useResizable` is the only thing that changes width.
- Dragging stops at the panel's own limits. Never follow raw `clientX`. The inspector also stops at its CSS `max-width`, `--session-inspector-max-width`.
- Call sites pass the same `minWidth` and `maxWidth` as `useResizable`.

### Platforms

- **macOS:** keep room for the traffic lights and the fixed titlebar controls. Page and session headers drag the window, and the controls in them don't.
- **Windows and Linux:** a 36px app row sits above the panel with the app menu, sidebar toggle, Back and Forward: 28px buttons, 16px icons, 4px gaps, 8px after the menu, 10px from the left. They never move. An unavailable arrow dims but keeps focus. On Windows the row is the title bar and drags the window. On Linux it sits under the system title bar and doesn't.

## 4. Lists and rows

- **Peers share one surface.** Projects, settings, options and sources are rows in one container with thin dividers, not separate cards. Board cards are the exception, because each one is something you act on.
- **Rows** are 28 to 32px tall, with 12 or 13px text and a 14px icon. The target is at least 32px.
- **Actions** appear on hover and on focus. They never move the label, change the row's width or trigger navigation.
- **Sidebar and recent rows** use `NavRowHighlight`. The row's own background stays transparent and the pill is the fill. Use `:focus-visible`, not `:focus-within`, so that a click doesn't leave the pill on.
- **Section labels** are sentence case, and only where a list needs one.

Everything else about the sidebar is in [docs/design/sidebar.md](docs/design/sidebar.md).

## 5. Status

Status comes from the daemon's facts. The renderer shows it and never invents or stores its own.

| Meaning | Token | Used for |
| --- | --- | --- |
| Working | `--color-status-working` | The spinner, live progress |
| Needs you | `--color-status-needs-you` | Blocked, a question, something to act on |
| Validating | `--color-status-validating` | Orchestrator is handling the PR: checks, review, fixes |
| In review | `--color-status-in-review` | Review pending, changes requested |
| Ready | `--color-status-ready` | Can merge, approved, done |
| Merged | `--color-status-merged` | History |
| Failed | `--color-status-exited`, `--destructive` | Failed CI, a failed or destructive action |
| Idle or unknown | Muted or passive text | Neutral. Never a hidden failure |

- One status per card or row, in a fixed place. Prefer a glyph to a text badge.
- Show working first. Otherwise show the PR glyph, tinted by its state. Otherwise show a dot.
- Color is never the only signal. Pair it with a shape, a label or a position.
- A failed or missing check on a process doesn't mean a session is dead. Say it's unknown.

The sidebar's exact glyphs are in [docs/design/sidebar.md](docs/design/sidebar.md#status-glyphs).

## 6. Color

Use the tokens in `frontend/src/styles/tokens.css` and their aliases in `frontend/src/renderer/styles.css`. Never write a hex value.

| Surface | Token |
| --- | --- |
| Canvas | `--color-bg-primary` |
| Card or group | `--color-bg-secondary` |
| Hover or selected | `--color-bg-tertiary`, `--color-interactive-active` |
| Menu or dialog | `--color-bg-elevated` |
| Sidebar | `--color-bg-sidebar` |
| Terminal | `--color-bg-terminal-opaque`, with its own text colors |
| Hairline | `--color-border`. `--color-border-strong` only when dense content hides it |

### Text

Text and icons have three strengths: `text-foreground`, `text-muted-foreground` and `text-passive`.

- Passive is the floor. It has at least 4.5:1 contrast in every theme, and nothing anyone reads goes below it. Never use it for essential task information.
- To make something quieter, go one strength down. Never dim it with opacity or `color-mix(… transparent)`.
- `opacity-*` is only for state: disabled, unavailable, pending or being dragged.
- An icon matches its label. An icon-only control is at least `text-muted-foreground`. A tab's close or menu button is `text-foreground`.
- Code is `--color-text-markdown-code` and links are `--color-text-markdown-link`.

### Accent

`--color-accent` marks the primary action, focus, a meaningful selection or progress. Success, warning and destructive colors never decorate neutral UI.

## 7. Typography

Use the font tokens: `--font-family-base` (SF Pro on macOS, Geist elsewhere) and `--font-family-mono` (SF Mono on macOS, Geist Mono elsewhere). Don't add a font. Markdown documents with More Artifacts on (`.ao-document`) use Geist on every platform, through `--font-family-document`.

### Type scale

| Role | Size | Class | Use |
| --- | --- | --- | --- |
| Caption | 11px | `text-caption` | Badges, counts, times, shortcuts, section labels |
| Secondary | 12px | `text-xs`, `text-label` | Metadata, helper text, compact detail |
| Control | 13px | `text-control` | Buttons, rows, tabs, menus, sidebar |
| Body | 14px | `text-sm`, `text-body` | Chat and normal content |
| Title | 16px | `text-subtitle` | Dialog and section titles |
| Heading | 18px | `text-heading-sm`, `text-dialog-title` | Empty states and first run |
| Page heading | 22px | `text-heading` | The title of a route |
| Display | 24, 30px | `text-2xl`, `text-3xl` | The new-chat greeting and one headline number |

### Type rules

- Show hierarchy with weight and strength before size. A screen rarely needs more than three sizes.
- Weight 500 is for controls and small headings. Weight 600 is for headings and selected values.
- Nothing anyone reads is below 11px. `text-glyph`, `text-glyph-xs` and `text-nano` are for marks inside an icon, avatar or count badge.
- `text-xs` and `text-sm` set a line height. `text-label` and `text-body` don't, for lines whose height the layout fixes.
- Use tabular figures for metrics, times, diffs and columns.
- Mono is for code: branches, paths, URLs, commands and aligned numbers. Never use it to make plain text look technical.

### Copy

- Sentence case everywhere: titles, buttons, menus, labels and statuses.
- Say what the person does, not how it works inside.
- Cut text that repeats a title or a control. Keep what changes a decision, explains a failure or gives the next step.
- No ellipses. Write "Loading pull request".

## 8. Spacing and shape

### Spacing

The unit is 4px. Use the scale: 4, 6, 8, 10, 12, 14, 16 or 18px, and 24, 32 or 40px between sections.

| Between | Gap |
| --- | --- |
| Peer controls | 4 to 8px |
| Related groups | 12 to 16px |
| Separate regions | 20 to 32px |

### The shell gap

The shell has one gap, `--size-center-panel-inset-mac`, which is 8px in Interface v2. It's the space from a panel to the window, from the top bar's controls to the panels, and above those controls.

- The gap between the session panel and the inspector is half of it (`--split-panel-gap`), because they are two halves of one surface. Use no other fraction.
- Where gaps cross, they line up. A top bar control that ends above a panel's edge ends on that edge.
- Inside a panel, use the spacing scale.

### Fixed sizes

| Element | Size |
| --- | --- |
| Compact icon control | 20 to 24px |
| Standard control | 28 to 32px |
| Board action | 30 to 36px |
| Row target | At least 32px, or 36px when used often |
| Sidebar | 240px. Icon rail 48px. Mobile overlay 288px |
| Top bar row | 36px |

### Radius

Corners nest: **outer radius = inner radius + the gap between them.** Work out a container's radius from what it holds. If the padding is larger than the outer radius, the inner element takes `--radius-control`.

| Element | Radius |
| --- | --- |
| Every control: buttons, inputs, selects, tabs, menu rows | `--radius-control` |
| A control close inside a container with a similar corner, such as a dialog's footer buttons | `--radius-control-nested` |
| Menu, select or popover panel | `--radius-overlay`. Its rows take `--radius-overlay-row` |
| Dialog | `--radius-dialog` |
| Center panel | `--radius-center-panel` |
| Composer controls | The composer's radius minus its inset |
| Question dock's buttons, rows and fields | The dock's radius minus its 1px edge and 8px inset |
| Chat bubbles, a bot's question and setup cards | `--radius-chat-bubble` |
| Large framed surfaces | `--radius-panel` |
| Avatars and dots | `--radius-full` |

- Pills (`shape="pill"`) are only for chips.
- A routine component goes no rounder than `--radius-lg`. Tiny marks take `--radius-xs` or `--radius-sm`.

### Borders and shadows

- Start with no border. Add a 1px line only to separate lasting regions: shell panes, lanes, rows in a shared list, or an input that needs contrast.
- Don't put cards inside cards, or outline every row, field and group.
- Shadows are for things that float: dialogs, menus and tooltips. Filled buttons have only their own faint shading.

## 9. Components

Build from `frontend/src/renderer/components/ui/`. A `className` sets layout, never a control's color, height, radius or hover.

### Buttons

Pick the variant by what the action means:

| Variant | Use |
| --- | --- |
| `primary` | The one main action in a region |
| `accent` | A decision the agent is waiting for: approve, open a link |
| `secondary` | Other actions, including Cancel |
| `ghost`, `quiet` | Toolbar and row actions |
| `destructive` | A dangerous action |
| `destructive-ghost` | Remove, delete or kill, in a quiet place |
| `link` | Inline text |
| `outline` | Only when nothing else has enough contrast |

- Sizes are `xs` (24), `sm` (28) and `default` (32), plus `icon-xs`, `icon-sm` and `icon`.
- Rows, cards, tabs and disclosures use `Pressable`. A dialog's ✕ is `CloseButton`.
- An icon-only button needs an accessible name, and a tooltip unless everyone knows the icon.
- Confirm a destructive action that is hard to undo.
- If a control is disabled for a reason that isn't obvious, say why.
- **While its action runs,** set `loading` and `loadingLabel`. It shows the spoke spinner and a word such as "Saving" at full contrast. Clicks stop at once, but the working look waits 200ms so quick actions don't flicker. If the width changes, it eases there once over `normal`.
- **On states** come from `aria-pressed`, `data-state="open"` or `data-active="true"`, not from swapping variants. Tabs keep `role="tab"` and `aria-selected`, and add `data-active` for the look.
- The ghost variants hover with the sidebar's growing pill.
- The top bar, settings and dialogs use these same variants. Top bar icons are `quiet` with `size="icon-sm"`.
- Pressing darkens the fill. An open or toggled button keeps the pressed look. Nothing scales or shifts.
- Filled buttons pick black or white text from their resting fill and keep it on hover and press. Their shading is in `button.tsx`. Don't redo it by hand.
- Destructive red is the same in every palette.

### Cursors

Controls keep the arrow, including disabled ones. Only real links (`a[href]`) show the hand. People who want a hand can turn on **Pointer cursor** in Settings → General → Appearance, so never hardcode one. Cursors with a job, such as `cursor-text`, `cursor-grab`, `cursor-col-resize` and `cursor-crosshair`, stay.

### Icon sizes

| Class | Size | Use |
| --- | --- | --- |
| `size-icon-xs` | 12px | Dense metadata, chevrons, beside 11 or 12px text |
| `size-icon-sm` | 14px | The default. Rows, menus, tabs, beside 12 or 13px text |
| `size-icon-md` | 16px | Icon buttons, toolbars, the top bar |
| `size-icon-lg` | 18px | A large button or a section heading |
| `size-icon-glyph` | 10px | Only a mark inside a control or badge |
| `size-icon-display` | 24px | Only the icon that heads an empty state or choice tile |

- Import icons from `@/components/app-icons`. [ICONS.md](ICONS.md) has the set.
- Pick by the text beside it. Icons in one row or toolbar are all one size.
- A wrapper that only holds an icon takes the same class. So does a selector: `[&_svg]:size-icon-sm`.
- Keep stroke weight and alignment like the controls around it. Don't mix in filled, multicolor or emoji icons.

### Tooltips

A tooltip names an icon-only action, shows a cut-off value, or reveals a small metric. Keep it to a short phrase. Never use one to repeat visible text or explain a menu item that could be named better. It waits before it appears, never blocks the pointer, and works with keyboard focus.

### Inputs and menus

- Every input has a label before it. Placeholder text is an example.
- Put errors next to the field, in words and in color.
- A select shows its value, then a chevron. Don't add a second label. In the composer, selectors use the ghost pill.
- Settings and New task use the same menu and select. Don't build another.
- Switches press by changing their background, and the thumb slides unless the person asked for reduced motion.
- Options are rows on one surface, with dividers only between real groups. Separate destructive items once.
- A menu closes after a single choice and keeps its focus order.
- **A menu, popover or hover card opens with its final contents.** Load what it shows when the pointer rests on the trigger, or right away on press or focus. Never open on a placeholder that changes size.

### Modal composition

- Every modal is `DialogContent`, which owns the background, edge, corner and shadow. Pass only size and layout.
- It has one title, one body, and one way out: **Cancel or the ✕, never both.** Outside click and Escape also close it. Cancel is always called Cancel.
- A yes-or-no question uses `ConfirmDialog`, with Cancel and then the action.
- Use a dialog for a real decision, not for navigation or to report success. Return focus to the trigger when it closes.

Widths, glass, and the rules for Settings, Add Project and Clone Repository are in [docs/design/dialogs.md](docs/design/dialogs.md).

### Empty states

Every empty state uses `components/EmptyState.tsx`:

- an 18px title that says what's missing, without a full stop: "No pull requests yet";
- one muted 13px line that says where things will show up: "Pull requests your sessions open show up here.";
- `size="sm"` buttons 16px below, the main one primary and a second one secondary.

The surface only decides where the block sits.

### Empty-state drawings

Some empty states show one sketch of Ruto, the mascot, above the title in place of an icon (`components/illustrations/RutoIllustration.tsx`). One per surface. Use `size="page"` on pages and `size="panel"` in the right sidebar and canvas.

- **Used by:** the board, Automations, Artifacts, the Canvas tab, Pull requests (All and Open only), the Files tab with no changes, an empty folder in the file tree, the file preview with nothing selected, the notification list, Connectors, an agent's "Your servers", Shortcuts with no custom ones, Computer use before its first screenshot, a pull request with no description, the iOS simulator and Android emulator lists, a background task with no output, a Browser tab with no page, the Reviews tab's comments before a pull request exists, Usage with nothing to report (Limits, and Spend on its opening period with no project filter), and the Archive page and search.
- **Never in:** a row, menu, toast or chat; a popover other than the notification list; a dialog other than the archive search; or a filtered or failed state.
- New scenes are generated from the sketch source, not drawn by hand. They take their tones from `--primary`, `--foreground` and the surface.

## 10. Motion

Motion explains a change. It never decorates.

| Step | Time | Use |
| --- | --- | --- |
| `quick` | 80ms | Exits, overlay fades |
| `fast` | 120ms | Hover, color, icons, small fades |
| `normal` | 150ms | Small changes, menus opening |
| `moderate` | 200ms | Toasts, rows and accordions entering |
| `slow` | 250ms | Larger entries, docks |
| `panel` | 280ms | The sidebar and shell settling |

Use `duration-<step>` in Tailwind and `var(--duration-<step>)` in CSS. Code that can't read CSS variables imports `frontend/src/renderer/lib/motion.ts`, which has the same steps and `EASE_OUT`, `EASE_IN_OUT` and `EASE_DRAWER`. Never write a literal time or curve.

- **Easing** is `ease-out` for anything that enters or leaves, `ease-in-out` for something on screen that moves, or `--ease-drawer`. Never `ease-in`.
- **Keep it under 300ms.** Loops, springs and onboarding drawings have their own timing.
- **Sidebars** open and close on `SHELL_SPRING`, so a click halfway through turns them around smoothly. The inspector never slides: a clip sweeps across it, and its content stays still. A toggle re-renders the rail and its button, never the chat.
- **Things opened many times a day,** such as Cmd+K and the archive search, don't animate.
- **Nothing scales from 0.** Start at 0.95.
- **Loops,** and anything that runs while the person types, animate only `transform` or `opacity`. Other properties repaint every frame and slow typing down, and `will-change` doesn't help. Check a new loop in a performance trace: an idle page should show no Recalculate Style or Paint on each frame.
- **For a light sweep across text,** copy `.sidebar-title-shimmer`. Don't add uses of `.chat-working-shimmer`.
- **With reduced motion,** changes happen at once.
- Don't animate text, numbers or layout to look busy.

## 11. Accessibility

- Meet contrast in dark and light themes. Test real token pairs.
- Never remove the focus ring or replace it with a faint background.
- Everything that appears on hover is also reachable by keyboard.
- Icons, avatars, status glyphs and icon-only buttons have text alternatives.
- Shortcuts respect the current page and never jump somewhere unexpected.
- Show loading, error, offline, empty and permission states.
- While data streams in, don't flicker, reorder suddenly, or swap a page for skeletons over a small update.

## 12. New tokens

Show that no existing token fits. Then add it to `frontend/src/styles/tokens.css`, and to `styles.css` only if a component needs it as a class. Don't start a second token system or a global style for one screen.

## 13. Don't

- Marketing layouts, hero sections or feature grids inside the app.
- Spaced cards where a list with dividers works.
- Metric tiles where a table or a glyph is clearer.
- Text that repeats the control beside it.
- A new button, select, menu, tooltip or dialog when a shared one exists.
- Large empty padding, or avatars and icons that outweigh the task's name.
- Small, faint text that hides an important state.
- Fake terminals, fake progress or generic "AI" art.

## 14. Check your change

Look at it in each of these:

- dark and light;
- sidebar open and collapsed, and a narrow center panel;
- long project and session names;
- keyboard only, and reduced motion;
- loading, error, empty and disabled;
- new data arriving while it's open;
- Escape, close, lost focus or a lost connection halfway through, without losing the person's work.

Then ask:

1. Is the next useful action clear before the details?
2. Does every color mean something, and is every status true?
3. Can any word, border or shadow go?
4. Does it use the shared components and tokens?

In a review, sort what you find:

- **Blocker:** a misleading state, something a keyboard can't reach, an unsafe destructive action, or a new one-off primitive.
- **Must fix:** it breaks a rule on this page.
- **Follow-up:** an old surface that this change didn't touch. Note it, and don't lower the bar because of it.

## Where to look

| Surface | Files in `frontend/src/renderer/` |
| --- | --- |
| Shell and top bar | [CenterPanelShell](frontend/src/renderer/components/CenterPanelShell.tsx), [PageTopbar](frontend/src/renderer/components/PageTopbar.tsx), [ResizeHandle](frontend/src/renderer/components/ResizeHandle.tsx), [useResizable](frontend/src/renderer/hooks/useResizable.ts) |
| Home and New task | [NewChatPage](frontend/src/renderer/components/NewChatPage.tsx), [HomeRecents](frontend/src/renderer/components/HomeRecents.tsx), [TaskComposer](frontend/src/renderer/components/TaskComposer.tsx), [TurnSettingsBar](frontend/src/renderer/components/chat/TurnSettingsBar.tsx) |
| Sidebar | [Sidebar](frontend/src/renderer/components/Sidebar.tsx), [SidebarV2](frontend/src/renderer/components/SidebarV2.tsx), [NavRowHighlight](frontend/src/renderer/components/NavRowHighlight.tsx) |
| Board | [SessionsBoard](frontend/src/renderer/components/SessionsBoard.tsx), [SessionsBoardView](packages/product-ui/src/SessionsBoardView.tsx), [session-presentation](frontend/src/renderer/lib/session-presentation.ts) |
| Settings | [SettingsDialog](frontend/src/renderer/components/SettingsDialog.tsx), [GlobalSettingsForm](frontend/src/renderer/components/GlobalSettingsForm.tsx), [ProjectSettingsForm](frontend/src/renderer/components/ProjectSettingsForm.tsx) |
| Adding a project | [CreateProjectFlow](frontend/src/renderer/components/CreateProjectFlow.tsx), [CloneRepositoryDialog](frontend/src/renderer/components/CloneRepositoryDialog.tsx) |
| Primitives | [Button](frontend/src/renderer/components/ui/button.tsx), [Dialog](frontend/src/renderer/components/ui/dialog.tsx), [Input](frontend/src/renderer/components/ui/input.tsx), [Select](frontend/src/renderer/components/ui/select.tsx), [DropdownMenu](frontend/src/renderer/components/ui/dropdown-menu.tsx), [Tooltip](frontend/src/renderer/components/ui/tooltip.tsx) |
| Tokens | [tokens.css](frontend/src/styles/tokens.css), [styles.css](frontend/src/renderer/styles.css) |
