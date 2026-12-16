---
name: agent-orchestrator-design-system
description: "Use for any renderer UI, visual polish, component, layout, theme, motion, or interaction change in Agent Orchestrator. Read before proposing or implementing visual work."
---

# Design system — Agent Orchestrator

Agent Orchestrator (AO) is serious desktop software for supervising parallel AI coding work. It makes the state of a project legible: what is running, what needs a human, what is safe to ship, and where intervention will have the most leverage.

This is a product UI, not a marketing site. It must feel calm under sustained use, reward scanning, and preserve the terminal as a first-class working surface.

## Reference boundary and migration stance

This guide is deliberately based only on these approved visual references: the app shell; sidebar and its project section; tooltips; iconography; typography; tokens and themes; borders, shadows and outlines; the New Task, Clone Repository, Settings and Add Project flows; dropdowns used in Settings and New Task; and the kanban board with its cards.

Do **not** infer a visual rule from another AO screen merely because it exists today. Much of the application is still being de-slopped. Existing rounded cards, isolated borders, shadows, all-caps metadata, extra helper copy, or one-off button styling outside the approved references are migration debt, not precedent.

The guide is a future-state standard and a review tool. When current code conflicts with it, preserve functional behavior but move the surface toward this standard in the smallest safe change. Do not copy a legacy inconsistency into new work.

### Hard rules, checked by CI

These rules are mechanical, apply to every file under `frontend/src/renderer` and `packages/product-ui/src` (not only the approved references above), and fail CI when broken. `frontend/src/renderer/design-system-guard.test.ts` scans the source for them and prints the file, the class and what to write instead.

| Rule | Never write | Write |
| --- | --- | --- |
| Text strength | `text-muted-foreground/60`, `text-foreground/80` | `text-foreground`, `text-muted-foreground` or `text-passive` |
| Type size | `text-[12.5px]`, `text-[length:11px]`, a retired name (`text-micro`, `text-2xs`, `text-sm-md`, `text-md-sm`) | `text-caption` (11), `text-xs` / `text-label` (12), `text-control` (13), `text-sm` / `text-body` (14), `text-subtitle` (16), `text-heading-sm` (18), `text-heading` (22) |
| Icon size | `size-4`, `h-3 w-3` or `size={16}` on an icon, `[&_svg]:size-4`, a retired name (`size-icon-base`, `size-icon-xl`, `size-icon-2xs`) | `size-icon-xs` (12), `size-icon-sm` (14), `size-icon-md` (16), `size-icon-lg` (18) |
| Corner radius | `rounded-[7px]` | `rounded-xs` (4), `rounded-sm` (6), `rounded-md` (8), `rounded-lg` (10), `rounded-full`, or a named token such as `rounded-(--radius-control)` |
| Dialogs (outside `components/ui`) | a raw Radix dialog (`@radix-ui/react-dialog`, `Dialog` from `radix-ui`), a frame class on `DialogContent` (`bg-*`, `rounded-*`, `shadow-*`, `border-(…)`, `text-popover-foreground`, `overlay-glass`), a Cancel that is not `variant="secondary"`, a ✕ (the default `DialogContent` one or an unconditional `CloseButton floating`) beside a Cancel, a `*Confirm*.tsx` dialog without the confirm layout, a raw `<button>` inside a dialog | `Dialog`, `DialogContent`, `DialogTitle`, `DialogDescription`, `DialogClose` from `components/ui/dialog`, with only size and layout classes and `surface="glass"` or `"bare"` for the two named surfaces; `<Button variant="secondary">`; `showCloseButton={false}`; `ConfirmDialog` or `data-dialog-layout="confirm"`; `Button` / `Pressable` |
| Cursor | `cursor-pointer`, `cursor-not-allowed` | Omit on controls and disabled states (`styles.css` keeps controls on the default arrow and gives `a[href]` links `pointer`); use functional cursors (`cursor-text`, `cursor-grab`, `cursor-col-resize`, `cursor-crosshair`) only where the interaction calls for them |
| Colour | a raw Tailwind palette colour (`text-orange-300`, `bg-emerald-400/20`, `border-amber-500/60`), in a class or in a constant | a semantic token: `text-success`, `text-warning`, `text-caution`, `text-destructive`, a `text-status-*` tone, or another declared theme colour. Hash-picked identity palettes (project tiles, commenter dots, build channel dots) are the only exception and are named in the guard |

Alongside the guard, `npm run lint:design` (in `frontend/`, run in CI) checks every class against the real theme with `@shadcn/lint`. A raw colour or a class that generates no CSS fails outright. Off-scale values (`p-[13px]`), restyling a shared primitive through `className`, inline styles and dynamic class strings are ratcheted per file against `frontend/design-lint-baseline.json`: a file may not gain one, and the baseline only goes down. Its messages name the fix from our own tokens, sizes and variants. A real exception is a disable comment with a reason (`// oxlint-disable-next-line shadcn/no-raw-colors -- Finder's own brand colours`), never a new baseline entry.

The same command runs Orchestrator's own rules (`frontend/oxlint-plugin-ao`). Each is an error, with no ratchet:

| Rule | Never write | Write |
| --- | --- | --- |
| Hover and press motion | `hover:scale-105`, `active:scale-95`, `group-hover:-translate-y-0.5` | Show hover and press with the surface (the ghost pill, the pressed fill); controls never move |
| Motion tokens | `duration-200`, `duration-[180ms]`, `ease-[cubic-bezier(…)]`, `ease-in` | `duration-quick` / `-fast` / `-normal` / `-moderate` / `-slow` / `-panel`, `ease-out`, `ease-in-out`; `duration-0` for no transition |
| Gradients | `bg-linear-to-b`, `bg-[linear-gradient(…)]` | The surface stack and hairlines; a fade that clips content is a `mask-*` utility |
| ALL CAPS | `uppercase` | Sentence case written in the copy, without the wide tracking that came with the caps |
| Buttons | a raw `<button>` outside `components/ui` | `Button` for an action, `Pressable` for a row, card, tab or disclosure |
| Icons and recipes | an import from `lucide-react` or `@mynaui/icons-react`; importing `buttonVariants`, `badgeVariants` or `toggleVariants` | `@/components/app-icons`; render the `components/ui` export (`<Button asChild>`) |
| `:has()` | a `:has()` anchored to nothing below the root (`[body:has(…)_&]`) | Anchor it to a class, attribute or tag, or use a `has-*` variant |
| Suppressions | `oxlint-disable-next-line <rule>`, an `eslint-disable` that names a design rule or none (Oxlint honours both), or `@ts-expect-error`, with no reason | `oxlint-disable-next-line <rule> -- <why>`; a deliberate exception always says why |

Files not yet moved onto a rule are listed by name in `frontend/.oxlintrc.json` (direct icon imports, ALL CAPS labels). A follow-up fixes a file and removes it from the list; never add a file to it.

CI runs it with `--warn-only` for now, while pull requests opened before the lint catch up: every finding shows as a warning on the PR's diff but does not fail the build. Treat a warning as a failure and fix it. Dropping the flag in `.github/workflows/frontend.yml` makes it blocking; that change also fixes any errors that merged in the meantime and runs `npm run lint:design -- --rebaseline` once, so the baseline starts from main as it is. `--update` only ever lowers counts.

- Existing code is not precedent. Do not copy a class from a neighbouring component because it is there; take the size from the tables in sections 6 to 9.
- If the guard fails, change the class. Do not add an exception to the guard, a new token, or a different spelling of the same literal (`h-[13px] w-[13px]`, an inline `style`) to get past it.
- If a design really needs a size the scales lack, that is a change to this guide and to the guard, made on purpose in its own pull request.
- The dialog rules read the source, not the rendered page. They see a Cancel only when its label (a `t("…cancel…")` key or the word Cancel) is written inside the Button in the same file as the dialog, and they treat a ✕ inside a `{…}` expression as shown only at a step without a Cancel. A Cancel or ✕ passed in from another component is still the reviewer's to check.
- The guard cannot see everything. It does not check an inline `style`, a size set in a `.css` file, an icon size that reaches the icon through a prop or a computed value, or `opacity-*` used to dim a label or icon; those are still wrong, and a reviewer still has to catch them.
- The first-run illustrations (`components/onboarding/Onboarding{Schematic,Previews,Phone}.tsx`) are miniature drawings of the app, not interface, and are the only files the guard skips.

### Reference implementation map

Use these files to inspect the approved references. They show current behavior and component boundaries; this guide decides which details are intentional future-state rules.

| Surface | Primary reference files |
| --- | --- |
| App shell, page layout, topbar | [center-panel shell](frontend/src/renderer/components/CenterPanelShell.tsx), [page topbar](frontend/src/renderer/components/PageTopbar.tsx), [shell styles](frontend/src/renderer/styles.css) |
| Home landing | [HomePage](frontend/src/renderer/components/HomePage.tsx), [NavRowHighlight](frontend/src/renderer/components/NavRowHighlight.tsx) |
| Sidebar, sidebar buttons, project rows | [Sidebar](frontend/src/renderer/components/Sidebar.tsx), [sidebar primitive](frontend/src/renderer/components/ui/sidebar.tsx), [Button](frontend/src/renderer/components/ui/button.tsx), [NavRowHighlight](frontend/src/renderer/components/NavRowHighlight.tsx) |
| Shell resize grips | [ResizeHandle](frontend/src/renderer/components/ResizeHandle.tsx), [useResizable](frontend/src/renderer/hooks/useResizable.ts) |
| Tokens, themes, typography | [tokens](frontend/src/styles/tokens.css), [renderer semantic styles](frontend/src/renderer/styles.css), [docs tokens](frontend/src/docs/src/styles/tokens.css) |
| Tooltips, icons, buttons | [Tooltip](frontend/src/renderer/components/ui/tooltip.tsx), [Button](frontend/src/renderer/components/ui/button.tsx), [icon usage](frontend/src/renderer/components/icons.tsx) |
| Shared dialog and field primitives | [Dialog](frontend/src/renderer/components/ui/dialog.tsx), [Input](frontend/src/renderer/components/ui/input.tsx), [Label](frontend/src/renderer/components/ui/label.tsx) |
| New Task and its selectors | [New chat page](frontend/src/renderer/components/NewChatPage.tsx), [New Task dialog, cloud projects only for now](frontend/src/renderer/components/NewTaskDialog.tsx), [turn settings bar](frontend/src/renderer/components/chat/TurnSettingsBar.tsx), [task launch hook](frontend/src/renderer/components/TaskComposer.tsx), [settings option menu](frontend/src/renderer/components/settings/SettingsOptionMenu.tsx) |
| Clone Repository and Add Project | [Clone Repository](frontend/src/renderer/components/CloneRepositoryDialog.tsx), [Add Project flow](frontend/src/renderer/components/CreateProjectFlow.tsx), [agent sheet](frontend/src/renderer/components/CreateProjectAgentSheet.tsx) |
| Settings and settings selectors | [Settings dialog](frontend/src/renderer/components/SettingsDialog.tsx), [global settings](frontend/src/renderer/components/GlobalSettingsForm.tsx), [project settings](frontend/src/renderer/components/ProjectSettingsForm.tsx), [Select](frontend/src/renderer/components/ui/select.tsx), [Dropdown menu](frontend/src/renderer/components/ui/dropdown-menu.tsx) |
| Kanban board and cards | [Board route](frontend/src/renderer/components/SessionsBoard.tsx), [renderer adapter](frontend/src/renderer/components/SessionsBoardAdapters.tsx), [shared board/card view](packages/product-ui/src/SessionsBoardView.tsx), [board state presentation](frontend/src/renderer/lib/session-presentation.ts) |

When a referenced file and this guide disagree, follow this guide for new work and log a targeted migration rather than spreading the discrepancy.

## 1. Product and reader

- **Reader:** an engineer coordinating several coding-agent sessions, often while switching among repositories, terminals, pull requests, and reviews.
- **Reader's job:** understand the current state in seconds; open the right session; make a precise intervention; return to the board without losing context.
- **Core object:** a session. Each session carries a task, agent, worktree, conversation or terminal, files, PR, checks, review facts, and derived status.
- **Memorable promise:** “I can run several agents without losing the thread.”
- **Product posture:** operational, technically literate, compact, direct. AO does not pretend that software delivery is effortless; it makes the work visible and tractable.

### Working preferences for design changes

- Prefer direct implementation over a long planning conversation when the intended change is clear. Inspect the existing component and nearby primitives first, then make the smallest coherent change.
- Keep updates and handoffs concise. Explain the user-visible result, meaningful tradeoffs, files or surfaces affected, and verification status; do not narrate routine tool use.
- Preserve unrelated work in a dirty worktree. Do not reset, overwrite, or broaden a change without explicit scope.
- Reuse existing primitives, tokens, and interaction patterns before proposing a new abstraction. If a visual mismatch is local, fix it locally.
- Verify visual changes with the narrowest relevant tests and, when possible, the real renderer surface. Report pre-existing verification blockers separately from regressions introduced by the change.
- Treat repeated feedback as a design rule. When a preference recurs—compact copy, sentence case, alignment, no redundant subtext—encode it here instead of solving it as a one-off.

### Non-negotiable hierarchy

When design requirements compete, preserve them in this order:

1. Truthful operational state and safe actions.
2. The user's active task and their next useful action.
3. Terminal, conversation, file, PR, and review context for the active session.
4. Fast scanning across projects and sessions.
5. A coherent visual system and refined motion.

Never use visual polish to obscure a state transition, destructive action, connection failure, or uncertainty.

## 2. Visual thesis

**Dark-first precision instrument.** AO is a low-glare, near-neutral control surface with calm typography, disciplined color, and dense but breathable information. The visual result should feel more like a thoughtful desktop tool than a generic SaaS dashboard.

- **Decoration:** minimal. Type, alignment, spacing, surface tone, and only necessary one-pixel boundaries establish hierarchy.
- **Material:** layered charcoal surfaces—not pure black—with small tonal shifts reserved for nesting, hover, and elevation.
- **Color:** rare, semantic, and stateful. A colored element must answer “what does this mean?”
- **Shape:** modest radius, not a field of pills. A rounded control should read as a control; a panel should read as one composed container; ordinary metadata should remain text.
- **Density:** compact by default. AO is used all day and needs high information capacity without cramped target sizes.
- **Personality:** quiet competence. No gradients, glass, glow, stock imagery, decorative textures, emoji, or novelty visual language in the working UI, except the transient glass surfaces defined below.

## 3. App architecture expressed visually

AO has one persistent shell; routes replace the center surface rather than replacing the app's orientation.

### Shell

- **Sidebar:** persistent project navigation and global utility. It answers “where am I?” and “what can I switch to?”
- **Center:** the primary task surface: home, board, session, terminals, settings, or setup.
- **Inspector:** contextual detail and secondary actions. It is collapsible, resizable, and must never make the center task unreadable.
- **Topbar/titlebar:** orientation and high-value actions only. It must not duplicate the entire page's controls.

The layout is desktop-first. On constrained widths, preserve task content first, compact or hide sidebar chrome second, and collapse secondary inspector content before reducing control targets below usable size.

### Route rules

- **Home:** intentionally minimal. It introduces the next meaningful action, not a fake dashboard.
  - One centered column (`max-w-[640px]`); no decorative upward translate.
  - "Star us" is a quiet text link with dashed underline on hover — never a filled button, accent pill, or bordered card.
  - Primary actions are a 2×2 grid; standalone agent is a grid cell (New cloud project takes that cell when Developer Mode and Cloud are on), never a full-width extra row. Card labels state user intent: Import a repo, Open a local folder, Open a workspace, New cloud project, Start a standalone agent. Connect Mobile stays in settings — not on home.
  - Recent project rows use shared `NavRowHighlight` (same growing pill as sidebar), not a flat `hover:bg-interactive-hover` wash. On home the pill fills with `bg-card` so a hovered row matches the action cards.
- **Board:** the operational overview. Each lane has a semantic reason to exist and derived status determines placement.
- **Session:** the working room. The conversation or terminal is primary; tabs, files, PRs, and inspector are supporting context.
- **Terminals:** a dedicated surface for standalone shells; do not accidentally route users here from unrelated project-board shortcuts.
- **Settings:** a deliberate configuration surface with grouped sections, explicit save feedback, and no dashboard chrome masquerading as preferences.

### Shell resize grips

Sidebar and inspector share `ResizeHandle`. Do not regress:

- On hover only, a 2px line is drawn over the **center-pane border** (sidebar: `.center-panel-surface` left; inspector: panel `border-l`), fading out at the top and bottom, with a short opacity fade in/out. No pill, nothing painted on click/drag, not always-visible.
- The line is pure CSS inside the hit strip (no JS positioning); `useResizable` stays the only width integrator.
- While dragging, width **must stop at the same min/max as the panel**. Never follow raw `clientX` past limits. Inspector also clamps against computed CSS `max-width` (`--session-inspector-max-width`); prop/`rangeRef` max alone is insufficient.
- Call sites must pass the same `minWidth`/`maxWidth` as `useResizable`.

### Brand → home

The sidebar brand mark/name is the home control. Click navigates home. Do **not** add hover or focus fill behind the brand (`[data-sidebar-brand]` opts out of `.sidebar-focusless` wash in `styles.css`).

## 4. Navigation and project rows

The sidebar is a compact directory, not a second dashboard.

- Use a quiet sentence-case section label only when a section needs disambiguation. Prefer no label to ornamental chrome. Never use ALL CAPS labels.
- Projects form one shared list container: no card gap and no individual row border. Use a subtle divider only between sibling rows.
- Project rows are compact: 28–32px visual height in expanded rail, 12–13px label text, and 14px folder/provider icon. Keep the hit target at least 32px high.
- Project icon/avatar and label are the primary scan anchors. Do not place status pills, branches, diffs, or PR counts in the row by default.
- Expanded sessions are visibly children through indentation and reduced contrast, never through heavy nesting or permanent decorative rails.
- The active project/session uses restrained surface contrast plus a clear selection cue; blue is acceptable for focus/active edge, not as a broad row fill.
- Row actions appear on hover or focus without moving the label. Actions must not change the row's measured width or trigger navigation.
- The collapsed rail is icon-first and keeps tooltips, keyboard focus, and fixed titlebar controls usable.
- Interactive nav rows share `NavRowHighlight`: host backgrounds stay transparent on hover/active/focus; the growing pill owns the fill. Keyboard focus uses `:focus-visible` (not `:focus-within`) so mouse click focus does not stick the pill on.
- Sidebar chrome uses `top`/`bottom` (not `inset-y` + `h-svh`) so `top-(--sidebar-chrome-offset)` can clear the titlebar without fighting a second height constraint.

## 5. Operational state and color

Status is derived from durable runtime, PR, CI, and review facts. The renderer communicates it; it does not invent or store a separate display truth.

### Semantic mapping

| Meaning | Token / visual treatment | Use |
| --- | --- | --- |
| Working | `--color-status-working` / #60a5fa | active spinner, live activity, progress that is currently observed |
| Needs human input | `--color-status-needs-you` / #f06445 | blocked, question, actionable interruption |
| Validating | `--color-status-validating` / #e58bb5 | AO is turning the PR: checks, review pass, or fixing feedback |
| Review / caution | `--color-status-in-review` / #f59e0b | review pending, changes requested |
| Ready / success | `--color-status-ready` / #4ade80 | mergeable, approved, completed actionable success |
| Merged | `--color-status-merged` / #c084fc | historical terminal completion state |
| Failure | `--color-status-exited` / `--destructive` | failed CI, destructive or failed operation |
| Idle / unknown | muted or passive tokens | neutral, not a hidden failure |

### Status glyph rules

Use one fixed status slot where status belongs. Prefer an icon/glyph over a prose badge.

1. If the session is actively working, show the working spinner in `--color-status-working`.
2. Otherwise, if a PR is relevant, show the PR glyph tinted by its actionable state.
3. Otherwise, show a dot: amber/red for attention, muted for idle/complete.

Sidebar session rows apply these rules with distinct shapes, so colour is never the only signal:

- Working: blue radial spoke-fading spinner (`--color-status-working`). While actively fixing CI failures (`displayStatus === "Fixing CI failures"`), the same spinner takes the validating rose token (`--color-status-validating`) with a `Fixing CI` label in detailed rows. The title sweep is tinted toward the same status token at low strength (40% mixed into the foreground). The open row keeps the spinner without the sweep, and reduced motion stops both.
- Waiting on the user (a question, a decision or a permission prompt): amber question mark with no circle (`--color-status-in-review`). A question is not an error, so it never takes the red.
- CI failing, merge conflicts, changes requested: red alert icon. A person's review next: amber alert icon. The question mark and the review alert share the amber and differ only by shape: `?` is the agent asking you, `!` is a review that is yours.
- Ready to merge: green pull-request icon. Merged: dimmed purple merge icon.
- A session that changed since the user last opened it: filled muted dot. Once opened: hollow muted ring. The dots stay grey so the sidebar's colour goes to working and to what needs the user.
- A collapsed project shows its strongest state, in this order: an amber question mark in place of its icon when any session waits on the user (an amber corner dot in the icon rail); otherwise its icon keeps the orchestrator button's corner dot, breathing muted while any agent works and solid accent for an unopened finished turn.

Do not show multiple competing status chips on a session card or sidebar row. Text labels are allowed when needed for accessibility, an empty state, an inspector summary, or a decision the user must make.

## 6. Tokens: source of truth

Do not introduce one-off hex values, arbitrary radius, or unreviewed spacing. Use `frontend/src/styles/tokens.css` and the semantic aliases in `frontend/src/renderer/styles.css`.

### Surface stack

- Canvas: `--color-bg-primary`
- Raised card / grouped content: `--color-bg-secondary`
- Hover or selected sub-surface: `--color-bg-tertiary` or `--color-interactive-active`
- Popover / modal elevation: `--color-bg-elevated`
- Sidebar: `--color-bg-sidebar`
- Terminal: `--color-bg-terminal-opaque` as a painted surface; preserve terminal-specific text colors
- Boundaries: `--color-border` for ordinary hairlines; `--color-border-strong` only when separation must survive dense content

### Text stack

- Primary content: `--color-text-primary`
- Secondary explanation: `--color-text-muted`
- Passive metadata / de-emphasized chrome: `--color-text-passive`
- Code and links: `--color-text-markdown-code` and `--color-text-markdown-link`
- Never reduce essential task information to passive contrast.

Contrast rules (hard):

- Text and icons have exactly three strengths: `text-foreground`, `text-muted-foreground`, `text-passive`. Pick one. Passive is the floor: it measures at least 4.5:1 on the canvas in every theme, and nothing a person reads may sit below it.
- Never dim text or an icon with an opacity step: no `text-muted-foreground/60`, `text-foreground/70`, `opacity-60` on a label, chevron or mark, and no `color-mix(... transparent)` on text. If something should be quieter, move it one strength down; if it is already passive, it is as quiet as it gets.
- `opacity-*` is for state only: disabled, unavailable, pending, or being dragged. A decorative separator dot or a resting chevron is not a state.
- An icon takes the strength of the label it sits with. An icon-only control at rest is `text-muted-foreground` or stronger, and a tab's close or menu button is `text-foreground`.

### Accent rules

- `--color-accent` is for the live edge: primary action, focus ring, meaningful selected state, or progress.
- Success, warning, and destructive colors never decorate neutral UI.
- Do not use color as the only state signal. Pair it with a distinct icon, label, position, or action affordance.

## 7. Typography

Use the font tokens. On macOS they resolve to the system faces (SF Pro / SF Mono); elsewhere to the bundled Geist families. Do not add a new web font or substitute a generic font for visual novelty.

- **UI and body:** `--font-family-base` (`-apple-system` on macOS, `Geist Variable` elsewhere).
- **Code, terminal, compact labels:** `--font-family-mono` (`SF Mono` on macOS, `Geist Mono Variable` elsewhere).
- **Weights:** 500 medium for controls and small hierarchy; 600 only for headings, selected values, and genuinely primary emphasis.
- **Numbers:** use tabular figures for metrics, timestamps, diffs, and columns where alignment matters.

### Type scale

| Role | Size | Class | Use |
| --- | --- | --- | --- |
| Caption | 11px | `text-caption` | the smallest label: badges, counts, timestamps, shortcuts, section labels |
| Secondary | 12px | `text-xs` / `text-label` | metadata, helper copy, compact list detail |
| Control | 13px | `text-control` | buttons, rows, tabs, menus, sidebar |
| Body | 14px | `text-sm` / `text-body` | chat prose and normal UI content |
| Title | 16px | `text-subtitle` | dialog and section titles |
| Heading | 18px | `text-heading-sm` / `text-dialog-title` | empty-state and first-run headings |
| Page heading | 22px | `text-heading` | route-level title only |
| Display | 24 / 30px | `text-2xl` / `text-3xl` | the new-chat greeting and one headline number (a price, a usage total); never chrome |

Type rules (hard):

- Chrome text is one of the four sizes 11, 12, 13, 14. Titles are 16, 18 or 22. That is the whole scale; a screen should rarely show more than three of them at once.
- No half-steps and no pixel literals: never `text-[12.5px]`, `text-[11px]` or a new `--font-size-*` token. If a size is missing, the design is asking for a size it should not have.
- The first-run illustrations (`components/onboarding/Onboarding{Schematic,Previews,Phone}.tsx`) are miniature drawings of the app, not interface; their literal sizes and radii are the one exception to the type, icon and radius rules.
- Nothing a person reads is below 11px. `text-glyph`, `text-glyph-xs` and `text-nano` (9, 7, 8px) exist only for a mark drawn inside an icon, avatar or count badge.
- `text-xs` and `text-sm` also set a line height; `text-label` and `text-body` are the same sizes without one, for a line whose height the layout already fixes.
- Make hierarchy with weight and strength before size. Reach for the next size only when the role changes (label to control, control to body, body to title).

Use sentence case everywhere a user reads or acts: page titles, buttons, menu items, field labels, section labels, statuses, and compact metadata. Mono is for code-like values (branches, paths, repository URLs, commands, aligned numbers), not for making ordinary UI feel technical. Never use ALL CAPS labels.

## 8. Spacing, dimensions, and shape

### Spacing

The base unit is 4px. Use the token scale, with 4/6/8/10/12/14/16/18px as the normal dense rhythm. Use 24/32/40px for meaningful section separation, not for routine card padding.

- In a component, keep label → value → helper text close.
- Between peer controls, use 4–8px.
- Between related groups, use 12–16px.
- Between distinct regions, use 20–32px.
- Avoid gaps that only exist to make cards feel separate; let containment and dividers do the work.

### The shell gap

The shell has one gap, the window inset (`--size-center-panel-inset-mac`, 8px in Interface v2). Every gap to the window's frame equals it: a panel to the window edge, the top bar's controls to the panels below them, and the space above the top bar's controls. The one exception is between the session panel and the inspector panel (`--split-panel-gap`), which is half the inset: the two are halves of one surface, and a full inset between them reads as two windows. Where two gaps cross, they must read as one grid: a top-bar control that ends above a panel's edge ends on that edge, so the horizontal gap between the two top-bar groups is the same gap that separates the panels under them. Do not introduce any other fraction of the inset as a structural gap; inside a panel, use the spacing scale above.

### Fixed dimensions

- Compact icon control: 20–24px.
- Standard compact control: 28–32px.
- Board action: 30–36px.
- Minimum pointer target for an ordinary row: 32px; use 36px when the interaction is high-frequency or imprecise.
- Default sidebar: 240px; icon rail: 48px; mobile overlay: 288px.
- Page and session topbar row: 36px on every platform. Windows adds its own 36px window titlebar above the panel.

### Radius and borders

- Borders are exceptional structure, never default decoration. Start with spacing, alignment, type, and a restrained surface shift.
- A hairline is 1px and may separate durable regions: shell panes, a modal from its backdrop, a shared list's adjacent rows, a board lane boundary, or an input's hit area when contrast needs it.
- Do not give every card, row, input group, and nested region its own outline. Never add a border simply because a component is rectangular.
- Radius rules (hard). Corners nest by one formula: **outer radius = inner radius + the gap between them** (equivalently, inner = outer - padding). It is the only relation that keeps the gap even round the curve, so a container's radius is always derived from what it holds, never chosen separately.
  - `--radius-control` is the one corner for every control: buttons, icon buttons, inputs, select triggers, tabs and menu rows. Do not give a control any other radius. `shape="pill"` is only for chips.
  - The one exception is `--radius-control-nested` (`--radius-md`, 8px), one step under it, for a control set close inside a container whose own corner is near the control's: a dialog footer's buttons sit 12px in from its 14px corner, where the full control corner reads as round as the dialog.
  - A menu, select or popover panel is `--radius-overlay`, which is `--radius-overlay-row` (the control radius) plus its 1px edge and 4px padding. Its rows are `--radius-overlay-row`. Never round a row and its panel by the same amount.
  - The centre panel is the window radius minus the window inset (`--radius-center-panel`); a dialog is `--radius-dialog`; the composer's inner controls are the composer radius minus its inset.
  - When the padding is larger than the outer radius the formula goes to zero or below; the inner element then takes `--radius-control`, not a square corner.
  - No radius literals: never `rounded-[7px]`. Use `rounded-xs` (4), `rounded-sm` (6), `rounded-md` (8), `rounded-lg` (10) or a named radius token.
- `--radius-xs` and `--radius-sm` suit tiny marks and chips; `--radius-lg` is the maximum routine component radius.
- `--radius-panel` is reserved for route-level framed surfaces and larger dialogs.
- `--radius-full` is only for avatars, dots, and intentional pills.
- Shadows are elevation cues for transient layers only: dialogs, menus, and tooltips. Filled buttons use inset shading plus a barely-there 1% outer shadow (see Buttons), never a visible lift or glow. No permanent card shadows, glow, or decorative drop shadow.
- Focus is not decoration: use the semantic focus ring/outline with sufficient contrast. Never remove it or replace it with a barely visible background shift.
- Avoid cards inside cards. If hierarchy is weak, fix spacing, typography, or surface contrast before adding another border.

## 9. Components and interaction contracts

### Buttons

- One clear primary action per focused region. It uses accent fill or strong foreground contrast.
- Primary and accent labels use medium (500). Filled buttons choose black or white text with the selected 22% lighter bias against their resting fill and keep that text color on hover and press; primary/accent theme tokens provide the same selection for older browsers. This is a visual preference, not a guarantee of minimum WCAG contrast.
- Secondary actions use a quiet surface; tertiary actions are text/icon controls. An outline is a contrast fallback, not the default secondary-button style.
- Icon-only buttons require an accessible label and tooltip when their meaning is not universally obvious.
- Destructive actions require destructive color and confirmation when the operation is difficult to reverse.
- Destructive color is shared across palettes: Gruvbox red, `#fb4934` in dark mode and `#9d0006` in light mode.
- Disabled states explain why when the missing prerequisite is not obvious.
- Every action is a `Button` (`components/ui/button.tsx`); never a raw `<button>` outside `components/ui/`. Rows, cards, tabs and disclosure toggles use `Pressable` (`components/ui/pressable.tsx`); a dialog ✕ uses `CloseButton`.
- Pick the variant for what the action means, not for a look: `primary` (the one main action), `accent` (brand-blue decision the turn waits on: approve, open link), `secondary` (quiet surface), `ghost`, `quiet` (muted toolbar/row actions), `destructive` (danger fill), `destructive-ghost` (remove/delete/kill), `link` (inline text), `outline` (contrast fallback only). Sizes: `xs` 24, `sm` 28, `default` 32, plus `icon-xs`/`icon-sm`/`icon`; `shape="pill"` only for chips. A `className` adjusts layout, never the variant's color, height or hover.
- Ghost-family buttons (`ghost`, `quiet`, `destructive-ghost`) hover with the sidebar's growing pill. On-states come from `aria-pressed`, `data-state="open"` or `data-active="true"`, not from swapping variants. Tabs keep `role="tab"` + `aria-selected` and add `data-active` for the look.
- Topbars, settings, and modal footers use the same `Button` variants as the rest of the app. Topbar icons use `quiet` with `size="icon-sm"`; there is no separate topbar button family.
- Filled buttons adapt daisyUI's inset highlight (12%) and bottom shade (8%) over an edge 13% darker than the fill, with a barely-there 1% outer shadow and no glow. Pressing deepens the background without moving the button. Toggle/open states keep that pressed surface. Buttons, rows, and other controls never scale or shift on press.
- **Cursors (hard, checked by CI):** desktop controls—buttons, rows, tabs, switches, checkboxes, selects, menus, disclosures, cards, and disabled controls—keep the standard arrow cursor (`cursor: default` from `styles.css`), never `cursor-pointer` or `cursor-not-allowed`. Only real hyperlinks (`a[href]`) show the pointing hand by default (also handled in `styles.css`). Users who prefer hand cursors on controls can opt in via Settings → General → Appearance → **Pointer cursor** (`html[data-pointer-cursor="true"]` in `styles.css`), so components still never hardcode `cursor-pointer`. Functional cursors (`cursor-text`, `cursor-grab`/`cursor-grabbing`, `cursor-col-resize`/`cursor-row-resize`, `cursor-crosshair`) stay where the interaction calls for them.

### Tooltips and iconography

- Import icons from `@/components/app-icons` (the set is specified in `ICONS.md`). Do not import an icon package directly in new code. Icons are functional marks, never decoration or a substitute for a missing information hierarchy.
- Icon sizes (hard, checked by CI): every icon is one of four sizes, set with the `size-icon-*` classes. Never a Tailwind number (`size-4`, `h-3 w-3`), a pixel literal, a `size={n}` prop, or an in-between size such as 13 or 15px.

  | Class | Size | Use |
  | --- | --- | --- |
  | `size-icon-xs` | 12px | dense metadata, chevrons and marks beside 11 to 12px text |
  | `size-icon-sm` | 14px | the default: rows, menu rows, tabs, anything beside 12 to 13px text |
  | `size-icon-md` | 16px | icon buttons, toolbars and the top bar |
  | `size-icon-lg` | 18px | the icon of a large button or a section heading |

  Two more sizes exist, each for one job, and neither belongs in chrome:

  | Class | Size | Use |
  | --- | --- | --- |
  | `size-icon-glyph` | 10px | a mark inside a control or badge: the stop square in a stop button, a warning mark on an avatar |
  | `size-icon-display` | 24px | the one icon that heads an empty state or a choice tile |

  Pick by the text the icon sits with, so an icon and its label always read as one line. Icons in one row or one toolbar are all the same size. Do not enlarge an icon merely to fill empty space. A wrapper that only holds an icon takes the icon's `size-icon-*` class too. A descendant selector sizes icons the same way: `[&_svg]:size-icon-sm`, never `[&_svg]:size-4`.
- Keep stroke weight, optical size, and alignment consistent with nearby controls. Do not mix filled, multicolor, emoji, or custom illustration styles into the working UI. The one exception is the Ruto empty-state drawings below.
- Empty-state drawings: a few empty pages and panels show one ink sketch of Ruto, the mascot, doing that surface's job (`components/illustrations/RutoIllustration.tsx`). These are the board, Automations, Artifacts, the Canvas tab, Pull requests (All and Open only), the Files tab with no changes, an empty folder in the file tree, the file preview with nothing selected, the empty notification list, the Connectors settings list with no connectors, an agent's "Your servers" list with none, Shortcuts with no custom shortcuts, the Computer use preview before its first screenshot, a pull request with no description, the iOS simulator list with none installed, a background task that has printed nothing, and the empty Archive (the archive page and the archive search dialog). There is at most one drawing per surface. It sits centred above the empty state's heading and replaces the state's icon. Pages use `size="page"`; the right sidebar and canvas use `size="panel"`. The drawings take their greys from `--foreground` and the surface, so they follow every theme. Never put one in a row, menu, toast or chat, in any popover other than the notification list, or in any dialog other than the archive search, and never in a filtered or failed state: those keep their plain line. A new scene is generated from the sketch source, not hand-edited.
- Empty states share one layout, `components/EmptyState.tsx`, whatever the surface: the drawing (when the state has one), an 18px semibold title, one muted 13px line and the buttons, 16px under the line. The title names what is missing in a few words, "No pull requests yet", with no full stop. The line says where things will show up, "Pull requests your sessions open show up here.", not how the feature works. Buttons are `size="sm"`; the main action is primary and a second one secondary. The surface only decides where the block sits (centred on a page, under the automation templates, inside a panel).
- A tooltip names an icon-only action, disambiguates a truncated value, or reveals a compact metric. It must be a short phrase, not a paragraph, help article, or duplicate of visible text.
- Tooltips appear after the existing deliberate hover delay, never block pointer interaction, and remain available to keyboard focus. They should use elevated surface contrast and at most a subtle transient elevation—no dramatic shadow, animation, or callout treatment.

### Inputs, dropdowns, menus, and dialogs

- Labels precede inputs. Placeholder text is an example, never the sole label.
- Validation appears close to the field and uses both wording and semantic color.
- Select/dropdown triggers use the secondary button inset surface; chat composer selectors use the ghost hover pill. Switches use inset track/thumb shading, background-only press feedback, and a sliding thumb with reduced-motion support.
- A select/dropdown trigger is one compact control: selected value first, chevron second; it should not add a second visible label when the surrounding field label already establishes meaning.
- Dropdown content is a single elevated surface with a quiet edge, consistent item height, clear selected/focus state, and dividers only between meaningful groups. Never make each option a separately bordered mini-card.
- Settings and New Task selectors use the same shared menu/select primitive and option rhythm. Model, agent, mode, and settings choices must not invent bespoke pills or popovers.
- Menus group related actions, separate destructive actions once, preserve focus order, and close after a completed single-choice action. Do not use a tooltip to explain a menu item that can be named clearly.
- A menu, popover or hover card opens on its final contents. Read whatever it shows (open targets, counts, lists, previews) before it opens: when the pointer rests on its trigger or row, or at once on a press or focus. Never open on a placeholder row that later swaps, grows or reorders; a layout shift inside an open overlay is a bug.
- Dialogs interrupt for a real decision; do not use them for ordinary navigation or success confirmation.
- Dialogs retain the route context beneath them and restore focus to the trigger on close.

### Modal composition

Every modal is one composed, elevated surface: a restrained overlay, one clear title, one visible way out, the decision/form body, and a concise action area when needed. The way out is Cancel or the corner ✕, never both: a dialog whose footer has Cancel has no ✕ (clicking outside and Escape still close it), and a dialog with no Cancel (Settings, viewers, a step that hides its footer button) keeps the ✕. Cancel is always named Cancel, never No. Modal content has no ornamental header band, no nested card stack, no gradient, and no explanatory prose unless it changes the user's decision.

Every modal is the shared `DialogContent` (`components/ui/dialog.tsx`), and it owns the one frame: background (`bg-popover`, the menus' surface), edge, corner, shadow and text colour, from the settings-dialog tokens that Interface v2 retunes (14px corner, 5% edge, one modal shadow, the menus' lift in translucent dark). A dialog passes only its size and layout; the frame classes come after its own, so it cannot restyle them. Two named surfaces cover the exceptions: `surface="glass"` for the cloud New task dialog and `surface="bare"` for the full-window attachment viewer (no frame, the same scrim, its own open animation). The section presets (`settingsDialogContentClass`, `settingsDialogHeaderClass`, `settingsDialogBodyClass`, `settingsDialogFooterClass`) set size and spacing only. In Interface v2 a dialog opens from 0.98 to 1 over the normal duration, opaque throughout; with v2 off it fades in from 0.98 over the fast duration (`modal-in`). A yes/no confirmation uses `ConfirmDialog` or the `data-dialog-layout="confirm"` layout. In Interface v2 the layout sets the width: 400px, or 700px with `data-dialog-size="wide"` for a confirmation that carries reading material (release notes). With v2 off the caller sets it (`ConfirmDialog` 420px, `DirtyFileCloseDialog` 440px). Either way it has header, body and footer with no dividers, Cancel then the action.

Cmd+K, the board's archive, the keyboard shortcuts list (Cmd+/), and the cloud New task dialog may use the shared `overlay-glass` surface to keep the underlying task visible. This exception is limited to those transient surfaces: use the shared background and blur tokens, preserve text contrast, and fall back to a solid surface in translucent windows or when reduced transparency is requested.

- **Clone Repository:** compact back, title, and close controls establish its place in the Add Project sequence. Repository URL is code-like and uses mono; owner/provider identity may be an unobtrusive visual cue. Destination is one full-width chooser row with its action embedded at the trailing edge. Validate after intent to continue and place field errors directly below the field; do not turn errors into a large alarm card.
- **Add Project:** present one decision at a time. With Cloud on, the first step is two tiles, On this computer and the cloud tile, with one line each saying where agents run; the local sources come only after On this computer. The cloud tile's copy is a per-install experiment: Cloud with where it runs, or Orchestrator Cloud with what it does for you and a price badge (the free hour, or Starter; never Pro) after the label in the outline `Badge`. The sources (Import a repo, Open a local folder, Open a workspace, Start a standalone agent) are a 2×2 grid of the same tiles, matching the Home grid. A tile is borderless: a faint `interactive-hover` fill at rest, `interactive-active` on hover with no transition, a bare muted icon aligned with the title, and one short line saying why you would pick it, not restating the label. Steps cross-fade in place while the panel springs to the new height; nothing slides sideways. Cloud sign-in and project creation remain part of this same flow rather than a competing dashboard.
- **Settings:** use one modal split into a quiet navigation rail and a content pane. The rail is a list of compact icon-and-text rows with a restrained selected surface; it is not a collection of pills. The content pane gives the active section one sentence-case title, fields in logical groups, and no redundant introduction. Each group is one card with no outline: a filled background groups it and hairline dividers separate its items (rows fit their content with 10px vertical padding); the page title and section headings share the rows' 16px text inset. For project settings, keep the persistent save action anchored in the rail/footer position so it is predictable and does not float beside every field.
- **Errors and status:** show error text close to the failed action or field. Reserve a full-width alert region for a blocking, form-level failure; it is a state treatment, not a permanently outlined component.

#### Settings language and agent-management rules

- Settings names describe the user's job, not internal vocabulary. Use **Agents** for installing and configuring agent tools, and **Accounts** for signing in and managing Codex accounts. Do not use “Harness” or “Subscriptions” as navigation labels for these surfaces.
- Remove introductory copy when the title, control, or nearby status already explains the task. Keep only text that changes a decision, explains a failure, or provides a required next step.
- Use concise, sentence-case labels and ordinary search placeholders such as “Search agents”. Avoid trailing ellipses in simple search fields and avoid repeating the same context in a label, placeholder, and subtext.
- Agent installation rows use one shared install control: a ghost **Install · <method>** button with a borderless chevron menu for other methods. The installed state is terminal: show muted **Installed** text (not a button), hide installation details, and do not show a separate check icon or retry/details affordance.
- When a completed install method is trustworthy, the secondary line may say “Installed via Homebrew”, “Installed via npm”, or “Installed via Official”. Never display internal cache fingerprints, hashes, or other implementation identifiers as user-facing versions.
- Installation details are an expandable disclosure below the row's primary controls. Animate the details region between collapsed and expanded states, keep the disclosure control below the details, and align the content with the agent icon/list edge.
- Icon-only actions must have an accessible name and a tooltip when their meaning is not obvious. If a text action already fits naturally, prefer the text action over an icon-only control.

### Kanban board and cards

- The board is the project’s operational overview, not a KPI dashboard. The canonical delivery lanes are Working, Needs you, In review, and Ready to merge; archive is a separate history state.
- The archive is not part of the board surface. A quiet Archived sessions button with its count sits under the lanes (30px, with an even 4px gap to the row's divider and the panel's bottom and left edges, so its label sits on the sidebar account row's line) and opens the archive in the Cmd+K surface: a full-height modal (it keeps its size however few cards match) with a focused search field over a grid of the archived sessions as compact board cards (same menu and actions; no Terminated status, PR progress line or footer strip: the title, then the branch with the time at its end, then the PRs on their own line), at least three to a row, every card in a row as tall as the tallest, newest first. One selection lights one card (the hover fill and a `border-strong` edge, switched instantly with no fade): the arrow keys move it through the grid as laid out (Left/Right one card within the row, stopping at its ends, Up/Down one row in the same column, Home/End, PageUp/PageDown), and the pointer takes it only when it actually moves. The search field keeps focus and points at the selected card (a combobox over a grid, since each card holds its own buttons and links). Enter or a click opens the session; ⌘↵ restores the selected card; ⌘⌫ asks to delete it through the same confirm as its trash button (from the search only when there is no text before the caret, so it never takes over text editing). Tab walks the selected card's own controls, then the close ✕, then back to the search. The search bar ends in the dialog's close ✕, and Cmd+K's Archived sessions (current project) and Archived sessions in a sidebar project's ⋮ and right-click menu (one shared list, with the count trailing, hidden while the archive is empty) open the same modal. Every entry point to it is named Archived sessions, a place, never a bare Archive, which reads as archiving the project; Archive stays the verb for archiving one session. It opens over whatever page is showing, never navigating there (only opening or restoring a session from it moves the user), and closing it leaves the page as it was.
- Lanes are one continuous grid separated by shared vertical dividers, with a compact header: semantic dot, sentence-case name, and count. Do not turn every lane into a rounded panel.
- A board card represents one session—the legitimate exception to “no individual borders.” It is an actionable object with a bounded, draggable/clickable area. Keep its edge quiet; attention is expressed by the single semantic status treatment, not extra colored strips, badges, or shadows.
- Card information order: agent avatar + task title; branch only when it adds identity; PR/review evidence only when present; one derived status line; then compact time/usage metadata. Avoid duplicate status words, repeated provider names, and metric clutter.
- Title gets the visual weight. Avatar is small and recognisable, branch is mono and muted, PRs are compact evidence links, and timestamps/numbers use tabular figures where they scan in columns.
- One fixed action slot may appear on hover/focus without shifting the title. Destructive action remains visually quiet until intentional hover/focus but always keyboard reachable.
- Needs-human attention may use the dedicated semantic color and restrained motion. Do not pulse multiple cards, animate lane counts, or make success/caution states compete for attention.

### Shared-list rule

When several peer objects are primarily chosen or scanned—projects, settings sections, source choices, dropdown options—use a shared surface with adjacent rows and subtle dividers where necessary. Use individual cards only when each object carries a distinct, actionable operational payload, as board sessions do. Settings cards follow this with no outline: the filled background groups them and hairline dividers separate the items (rows fit their content with 10px vertical padding).

### Terminal and conversation

- The terminal is a working surface, not a decorative dark panel. Preserve its own palette, contrast, scroll behavior, and selection semantics.
- Never layer translucent UI or decorative gradients over live terminal content.
- Chat and TUI are alternate interfaces for the same session. Their surrounding orientation and actions must remain coherent across mode changes.

## 10. Motion, transitions, and feedback

Motion is functional and modest.

- Every UI transition takes a step from the duration scale in `frontend/src/styles/tokens.css`. In Tailwind use `duration-<step>`; in CSS use `var(--duration-<step>)`. Code that can't read CSS variables (framer-motion, `element.animate`, the annotation overlay injected into web pages) imports the mirror in `frontend/src/renderer/lib/motion.ts`, which `motion.test.ts` keeps in sync:
  - `quick` 80ms: exits and overlay fades.
  - `fast` 120ms: hover, color, icon, and small opacity changes.
  - `normal` 150ms: small state changes, menus opening.
  - `moderate` 200ms: entries such as toasts, rows, and accordions.
  - `slow` 250ms: larger entries and fades, docks.
  - `panel` 280ms: the sidebar and shell settling, where layout must stay spatially legible.
- Never write a literal duration (`180ms`, `duration-200`, `duration: 0.18`) or curve (`cubic-bezier(...)`, `ease`, `"easeOut"`) for UI motion. Easing comes from `--ease-out`, `--ease-in-out` or `--ease-drawer` (`ease-out` and `ease-in-out` in Tailwind; `EASE_OUT`, `EASE_IN_OUT`, `EASE_DRAWER` in TS). Keep standard UI under 300ms. Loops (pulses, shimmers, sweeps), springs, and the onboarding illustrations keep their own rhythm timings.
- Panels the user toggles repeatedly (both sidebars) open and close on `SHELL_SPRING` in `motion.ts`, a critically damped spring that settles in about `panel`, not on a duration and curve: a click mid-motion keeps the velocity, so the panel slows, turns and lands instead of snapping (a reversed CSS transition replays in a fraction of its time). The inspector rail never slides: it stays at its open position and a clip sweeps across it with the gap, so its content does not move. A toggle re-renders only the rail and its button, never the chat beside it.
- Keyboard-triggered surfaces opened many times a day (Cmd+K, the archive search) open and close without animation. Nothing scales up from or down to `scale(0)`; start at 0.95.
- Use ease-out (`--ease-out`, `cubic-bezier(0.23, 1, 0.32, 1)`) for both entry and exit, so motion starts at once; never ease-in, which starts slow and reads as lag. Use ease-in-out only for elements already on screen that move or morph.
- The working spinner/pulse may animate to show liveness. Do not animate text, metrics, or layout merely to make the interface feel busy.
- Animations that loop or run while the user types animate only `transform` or `opacity`. Chromium runs those on the compositor; any other property (`background-position`, `mask-position`, `width`, `top`, `box-shadow`, color) restyles and repaints the element on the main thread every frame and delays input. `will-change` does not change that.
- For a light sweep across text, copy `.sidebar-working-shimmer` in `styles.css`: a masked copy of the text moved with `transform`. Do not add new uses of `.chat-working-shimmer`, which animates `background-position`.
- Check a new looping animation in a DevTools performance trace: while the page is otherwise idle it should show no Recalculate Style or Paint on every frame.
- Respect reduced-motion preferences: remove nonessential transforms and reduce transitions to immediate state changes.

## 11. Platform and responsive behavior

- **macOS:** maintain traffic-light clearance and the fixed titlebar navigation cluster. Page and session headers are the drag region; controls inside them opt out.
- **Windows/Linux:** each page renders its own header inside the center panel; preserve the Windows titlebar and Linux native frame and collapsed-sidebar inset.
- **Narrow center panels:** compact secondary actions, then inspector content, before hiding the task itself.
- **Sidebar:** may collapse to its icon rail or an overlay; every icon must remain labeled through tooltip and accessible name.
- **Inspector:** collapses to zero without reflowing the active terminal/chat into an unusable transient width.
- **Keyboard:** every action that is visible on hover must be reachable by focus; shortcuts must respect the current route and never trigger a surprising cross-surface navigation.

## 12. Accessibility and resilience

- Meet contrast requirements in both dark and light themes; test real token pairs rather than assumed hex values.
- Visible focus rings use the semantic focus/ring token and are never removed for mouse-centric aesthetics.
- Communicate loading, error, offline, empty, and permission states explicitly.
- Preserve text alternatives for icons, provider avatars, status glyphs, and action-only buttons.
- Do not infer that a session is dead from an absent or failed runtime probe; the UI must communicate uncertainty accurately.
- Preserve spatial continuity while data streams: avoid flicker, sudden reorder, and broad skeleton replacement for a small local update.

### Interaction lifecycle to design and test

For every approved surface, design the full lifecycle rather than only the happy-path screenshot:

| Moment | Required question |
| --- | --- |
| Arrive | Is the purpose and next action clear without tutorial copy? |
| Leave untouched | Is there a calm, complete default state with no fake urgency? |
| Begin | Does focus move predictably and does the control state make the pending decision obvious? |
| Active / submitting | Is progress local, truthful, and free of layout shift or duplicate submit affordances? |
| Finish | Does success move the user forward naturally; does failure explain the actionable next step in place? |
| Interrupt | Do Escape, close, navigation, lost focus, daemon/network failure, disabled actions, and changed project/session state preserve user work and restore a predictable focus target? |

Test meaningful variants: dark/light theme, expanded/collapsed sidebar, long project or task text, keyboard-only use, narrow central pane, loading/error/empty state, and a state change arriving while the surface is open.

## 13. Explicit anti-patterns

Reject these patterns in renderer work unless a specific exception is approved:

- Generic SaaS hero/feature-grid language inside the application shell.
- Decorative gradients, glows, glass (except the Cmd+K, archive, keyboard shortcuts and cloud New task surfaces defined above), blobs, textures, or ornamental shadows.
- ALL CAPS labels, uppercase tracking used as decoration, or mono used to make ordinary prose look technical.
- A rainbow of status colors, decorative accent borders, or color-only meaning.
- Oversized avatars or icons that compete with task names and state.
- Large empty padding that lowers operational density without aiding comprehension.
- Uniform rounded cards separated by gaps when a shared container with dividers better expresses a list.
- A border around every row, field, option, card, and nested panel; stacks of outlined containers; or a drop shadow on permanent content.
- Repeated labels, helper paragraphs, captions, or subtext that merely restate an obvious control or choice.
- A new button, select, tooltip, menu, dialog, or icon treatment when the matching shared primitive already exists.
- Repeated metric tiles when one table, timeline, or state glyph is clearer.
- Tiny low-contrast explanatory copy that conceals an important system state.
- Fake terminal screenshots, fake progress, or generic “AI” illustration.
- Moving controls on hover, layout shifts on data refresh, or shortcut behavior that changes routes unexpectedly.

## 14. Implementation rules

- Start with existing renderer components, shadcn primitives, semantic tokens, and nearby patterns.
- Do not create a parallel token system, raw inline color palette, or one-off global style for a single screen.
- Keep visual behavior in the renderer; daemon facts and lifecycle logic remain in the backend.
- For a new named token, prove that existing semantic roles cannot express the need. Add it to `frontend/src/styles/tokens.css`, then expose it through `styles.css` only when Tailwind/component usage requires it.
- For visual changes, test dark and light themes, compact sidebar, narrow center panel, keyboard focus, disabled/loading/error states, and at least one screen with real long project/session names.

## 15. Design QA checklist

Before calling a visual change done, verify:

1. Does the reader see the active task and next useful action before secondary metadata?
2. Is every color semantic and every status truthful?
3. Did we reuse existing tokens and primitives?
4. Is every word sentence case, necessary, and at the right point in the decision—not a label or subtext duplicate?
5. Did we remove default borders/shadows and then add back only the structural ones this surface genuinely needs?
6. Are peer choices a shared list with dividers rather than spaced, individually bordered cards?
7. Are dense lists grouped and scan-friendly without becoming cramped? Are project rows compact enough for an all-day sidebar?
8. Does focus work without hover? Does reduced motion remain coherent? Are icon-only actions named by accessible label and, where needed, tooltip?
9. Does the change hold on dark/light themes, all desktop platforms, compact sidebar, narrow center width, long text, and loading/error/empty states?
10. Did we avoid introducing a generic dashboard/card-grid pattern where AO already has a stronger operational model?

### Review outcome

Approve only when the answer to every applicable check is yes. Otherwise classify the finding so the next step is concrete:

- **Blocker:** creates misleading operational state, inaccessible action/focus, unsafe destructive affordance, or a new one-off primitive.
- **Must fix:** violates an explicit visual rule: heavy/individual borders, gradient, permanent decorative shadow, ALL CAPS label, noisy helper copy, or duplicated component treatment.
- **Follow-up migration:** a legacy surface outside this reference boundary that should be aligned later; record it without using it to lower the standard for this change.

## Decisions log

This log is history: it records why a rule was made, in the order decisions were taken, and older rows quote sizes, radii and class names that later rows replaced. Do not take a value from it. The numbered sections above are the current standard, and where a row disagrees with them the sections win.

| Date | Decision | Rationale |
| --- | --- | --- |
| 2026-09-03 | Dark-first, token-led, compact operational UI | Matches AO's long-running desktop workflow and renderer source of truth. |
| 2026-09-03 | Geist/Geist Mono remain the typographic system | They are bundled, legible at dense sizes, and already define renderer hierarchy. |
| 2026-10-09 | macOS uses SF Pro / SF Mono; Geist stays the bundled default elsewhere | System faces match native macOS chrome and get optical sizing for free. |
| 2026-09-03 | Color is reserved for semantics and active focus | Parallel-agent supervision depends on fast, trustworthy scanning. |
| 2026-09-03 | Shared list containers with dividers are preferred over spaced sibling cards | Better density and clearer grouping for projects and sessions. |
| 2026-09-03 | Existing platform shell behavior is part of the design system | macOS traffic lights, Windows titlebar, and collapsible inspector are product behavior, not incidental CSS. |
| 2026-09-03 | The approved reference set is intentionally narrow | AO is mid-migration; unfinished screens must not become accidental design authority. |
| 2026-09-03 | Sentence case and concise decision-relevant copy are mandatory | The interface should carry operational clarity through hierarchy and state, not verbose explanation or technical-looking labels. |
| 2026-09-03 | Borders and shadows are structural/elevational exceptions | The future UI favors one composed surface, shared lists, quiet dividers, and stable hierarchy over a field of outlined cards. |
| 2026-09-04 | Settings language follows the user's task, not internal architecture | “Agents” describes installation/setup and “Accounts” describes sign-in/account management more clearly than “Harness” or “Subscriptions”. |
| 2026-09-04 | Installed agent rows use a terminal, compact state | A disabled Installed button is clearer than a detached check icon; stale details must not make a completed installation look actionable. |
| 2026-09-04 | Only trustworthy user-facing data belongs below an agent name | The model catalog's `binaryVersion` is an internal cache fingerprint, so it must not be presented as a CLI version. |
| 2026-09-16 | Home: quiet Star-us link; 2×2 action grid with standalone in-grid; recent rows use NavRowHighlight | Rejected accent CTAs, Connect Mobile on home, and flat hover washes — keep home minimal and aligned with sidebar row chrome. |
| 2026-09-16 | Brand mark clicks to home with no hover/focus fill | Separate home affordance and sidebar focus wash on the brand were rejected. |
| 2026-09-16 | Resize grips: fixed 80vh hover pill on center-pane border; clamp to panel min/max ∩ CSS max-width | Rejected always-on/`::after`/inset grips and unclamped pointer-following (inspector flew past both limits). |
| 2026-10-08 | Resize grips: replaced the 80vh pill with a hover-only 2px line on the edge that fades out at both ends | The pill (including active/click state and cursor-following variants) looked bad; JS border tracking removed. |
| 2026-10-09 | Home: with Developer Mode and Cloud on, Clone to the cloud replaces the standalone cell; card labels use verb + source; cards rest on `bg-card` and hover to `bg-accent`; recent rows sit under the grid with no heading of their own, one 40px line each (no path), hover pill on `bg-card` | A fifth full-width row broke the 2×2 grid; the old translucent hover made cards darker instead of lifting them; the separate recent-projects title and two-line rows made home taller than it needs to be. |
| 2026-10-14 | Installed agent rows show muted "Installed" text; install is one ghost "Install · <method>" with a borderless chevron menu | A disabled filled button read as a control, and the bordered split pill broke the settings rule that only inputs, selects and switches carry an edge or fill. Supersedes the 2026-09-04 disabled-button row. |
| 2026-10-14 | Settings cards: no outline, filled background groups them, hairline dividers between items, rows fit their content with 10px vertical padding | The person asked for borders only between items, not around containers. Rows sit 16px in from the card edge and the page title and section headings follow that inset. |
| 2026-10-15 | New Task is a page, not a modal (cloud projects keep the dialog for now): the session's own chat with no session yet. An empty header-height strip (window drag on macOS) holds the session header's place, the empty chat centers in the window, the agent sits at the top of the model menu, and the project is the only control in a tray hung under the composer. Sending keeps everything in place with no composer shimmer; the composer stays usable for queued follow-ups while the session sets up, and the session header slides into the strip. Welcome sample prompts are a centered row of bordered pill chips with short labels | The modal hid the chat the task becomes, and every handoff moved the composer; the chips are an intentional pill exception, read as suggestions rather than list rows. |
| 2026-11-01 | Add Project: Local/Cloud is a first step of two tiles, and the sources are a 2×2 grid of the same borderless tiles | Cloud sat in the same list as local sources, mixing "where agents run" with "where the code comes from"; tiles in both steps keep the flow consistent with Home. |
| 2026-11-04 | One `Button` for every action, `Pressable` for rows/cards/tabs; ghost buttons use the growing hover pill; no press scale anywhere | The person disliked the tap-scale and found ~280 raw buttons and ~200 variant-restyling overrides; the sidebar's hover pill is the ghost interaction they want everywhere. |
| 2026-11-05 | Every settled chat turn opens with "Worked for <time>": the fold, with a chevron, when the turn has steps; plain text when it went straight to its answer. The time never repeats on the action row. As a turn settles nothing in view jumps: "Worked for" fades into the row reserved under the prompt, the reply slides up into the room its steps left, and the live row fades where it was | The person wanted the time on every reply, and the time moved between the top of some turns and the action row of others; the settle handover dipped the whole chat and glided it back. |
| 2026-11-08 | Sidebar updates are one 36px filled row above the footer (no outline or shadow): what is happening ("Update available", "Downloading update", "Ready to install", "Update failed") ending in the update icon, an arrow in a brand-blue circle. The whole row is the button that does the next thing (download, restart, retry), and hovering it steps the fill up a shade instantly (no fade, no growing pill inside an already filled strip); a download in progress is not pressable. Once a download starts the same circle fills with its progress, and when ready it is a solid brand-blue disc with the restart arrow cut out (never a circular icon inside a ring); a failed update is the same disc in the destructive red. No dismiss control and no separate button. "Update available" is plain text with the version (one "v", nightlies cut to their base) beside it in small dimmed text, and no hover card; and release notes live in Settings → Updates and the restart dialog. A failure's reason is in the row's tooltip. Downloads never show a percentage. Failing update checks never reach the sidebar; only a failed download or install does | The team found the orange "Update check failed" card loud for something nobody can act on, the grey "Restart to update" slab read as disabled, the percentage was noise, and the footer stacked up to five rows. An icon whose circle becomes the progress keeps one shape from Update to Restart. |
| 2026-11-10 | The board's archive is a searchable modal of session cards in the Cmd+K surface, opened from a quiet Archive button under the lanes | The inline archive could not be searched and crowded the board. Compact palette-style rows were tried and rejected: the person wants the archived cards themselves, only inside the modal. |
| 2026-11-13 | The archive's entry points (board button, sidebar project menu, Cmd+K) are labelled Archived sessions, not Archive | A bare Archive beside a project's other actions read as the verb, archiving the whole project. A noun names the place; Archive stays the verb for one session. |
| 2026-11-18 | The sidebar update row carries no brand blue. Available and downloading keep the arrow in a ring, drawn in the foreground colour, with the ring as download progress. When a build is ready the row reads "Update ready" and ends in a small "Restart" label on the `primary` button surface; a failed update ends in "Retry" on the `secondary` surface, with the icon in the destructive red. The whole row is the button. The status can wrap to keep the full text visible alongside the action. Supersedes the brand-blue ring and discs of 2026-11-08 | The solid brand-blue Ready disc read as off-brand next to the neutral shell, and an icon alone did not say that pressing restarts the app. |
| 2026-11-18 | Looping animations animate only `transform` or `opacity`; working sidebar titles sweep a masked copy of the title with `transform` | The old `background-position` sweep repainted every working row each frame and delayed typing while replies streamed (ADEMark A8 median 50.1 to 35.4 ms). |
| 2026-11-19 | Sidebar activity carries colour: the working spinner is blue, the working title sweep is tinted blue at low strength, the unread dot stays filled grey, and a collapsed project keeps its icon with the orchestrator button's corner dot for working and unopened finished turns (the red attention alert still replaces it) | Working and finished turns were both grey, so a long list had to be read row by row; the board already used the working blue. A green unread dot was tried and dropped: it competed with ready-to-merge green and made every changed row loud. Swapping a project's avatar for a spinner or dot hid which project it was; the corner dot already means "new reply" on the orchestrator button. |
| 2026-11-22 | Filled buttons keep `--radius-md` corners (in step with the window radius) and use an edge 13% darker than the fill, a 12% top highlight, an 8% bottom shade and a 1% outer shadow; selected tab pills share the bevel. The Orchestrate accent is one mid-tone blue, `#338ad3`, with white text in dark and light. Small text in the accent (links, inline code, skill tokens, file-status letters) uses `--color-brand-logo-text` (`#66a4de` dark, `#2f6da4` light). Supersedes the pastel `#79b0dc` dark and navy `#304c83` light accents | Tuned in the button lab across all themes. One accent in both modes reads as one brand; the fill is too dark for small text, so text gets its own shade that clears 4.5:1. |
| 2026-11-23 | Under Interface v2 (see the 2026-11-24 row), expanded project sessions hang off a tree rail: a 1.5px spine at 15% of the muted text colour under the project icon, an 8px arm into each row's centre, a rounded elbow into the last child, and each row's pill starting 2px after its arm | Requested so a project's sessions read as its children at a glance. The list paints the spine once and each row its own arm, so the spine stays whole while a row is dragged and nothing animates (no layout animation in the sidebar, #8859). |
| 2026-11-23 | Onboarding actions are the shared `Button` at its own sizes in one row under each step: Back (`quiet`, icon and label) at the start, then a way past the step (`ghost`: Skip, Skip setup) and the primary last. No custom arrow tile or enlarged buttons. The welcome page says what Orchestrator is in its opening line and narrates the preview as three numbered steps on a thin rail, the playing step's number filled and the others dimmed (chosen from five copy directions). After setup there is no guided tour: Home opens with Add Project over it, and a new project lands on its orchestrator's chat, which asks for the project's first task with orchestration sample tasks | The oversized arrow button broke consistency, Sign in's "Or continue without an account" sentence under the button read as awkward, and the team wants the app to make the first project and task obvious without a guide |
| 2026-11-24 | A workspace file the chat can open, and a file @-mentioned in a sent message, shows its Files-tree icon (Pierre Trees' complete set, in the tree's colours) on a faint wash of the accent (`--color-chat-file-bg`) with a pale shade of the accent as text (`--color-chat-file-text`), both mixed from the theme's accent so a named theme recolours them, and 2px of margin on each side. Code names and paths not in the workspace keep the plain inline-code chip, and hover stays as before | Every path, function name and missing file looked like the same blue chip, so nothing showed what opens. Reusing the tree's icons makes a file look the same in chat and in Files |
| 2026-11-24 | **Interface v2** (Developer mode preview, off by default; Settings > General). Under `html[data-new-desktop-ui]` (`styles.css`, last block): the dark centre panel is darker than the sidebar and frame (a 15% black plate when translucent; opaque swaps the theme's page and sidebar colours, so the frame takes the page colour and the panel the sidebar colour); the translucent shell tint is 5 points more opaque (75%, 77% light); in translucent dark, menus and popovers lift 6% toward white so they stay above the darker centre; the centre panel edge is 30% of the strong hairline (15% with the sidebar closed), and in dark a 3% text tint (2% with the sidebar closed) so it reads a step lighter than the frame; selected tabs and dropdown triggers are flat (triggers keep a 2% text-tint edge in light and none in dark, where any edge adds up with the tinted face into a ring; in dark a trigger's face brightens 6% toward white on hover and 10% while pressed or open, where light deepens it), and a selected tab does not change on hover; the composer has an 18px corner (`--radius-chat-composer`, 20px with the flag off) and 10px of padding on every side (12px with the flag off), and its add, dictate and send buttons and its pickers take its radius less that padding (8px), so their corners run concentric with its own; the user's message bubble tightens by 1px to 9px above and below and 11px at the sides (10px and 12px with the flag off); sidebar row actions keep their hover fill, with corners at the row's radius less their 4px inset (6px) and 14px icons; hovers are instant and nothing fades, except a menu or popover opening, which scales 0.96 to 1 over 160ms on `cubic-bezier(0.16, 1, 0.3, 1)`, opaque throughout; primary, accent and destructive buttons are the Radix Themes classic button (primary as its high-contrast form, edge drawn as an inset ring, no border) with a thinner edge (the inner face 1px in, 0.5px in dark, and 0.5px outer rings), while secondary and other filled buttons are flat with a 4% text-tint edge; buttons, inputs, select triggers, top-bar tab pills and split buttons take the centre panel's corner radius (`--radius-control` = `--radius-center-panel`); in dark the chat composer has a 6% text-tint hairline, and with the New Chat project tray under it the two share one outline (the composer's bottom edge breaks over the tray, whose sides flow out through 6px fillets); on a page with no top bar (new chat) the panel keeps the floating frame with its top at the window inset, so toggling the sidebar slides the top edge between the inset and the bar's band with the sidebar; the sidebar's slide and everything that follows it use one 450ms drawer ease-out, `cubic-bezier(0.32, 0.72, 0, 1)` (`SHELL_PANEL_DRAWER`, CSS `--ease-shell-panel`); collapsing the sidebar leaves a 48px rail of the nav buttons (Search, Automations, Artifacts, Usage as 32px squares with 16px icons, account, mobile and settings at the foot, 12px from the window's left and bottom edges): the sidebar keeps its layout and is clipped to the rail on the same curve, each nav pill narrows to a square around its unmoving icon as its label fades, and the project and session lists fade out; the Settings nav collapses to the same rail with a Back icon at the foot; page titles slide with the sidebar from their open inset to just past the titlebar cluster; on macOS the window edge spacing grows 2px (centre panel inset 8px so its radius drops to 10px, sidebars 2px further in, traffic lights 2px right) while the top bar keeps its 50px height with 32px controls (8.5px above and below), the sidebar's first row starts on the centre panel's top line, and the panel's top edge slides only on a sidebar toggle, never on a page change; nested chat lists (an open tool-call group, related-call subgroups, a subagent's steps, background updates) hang off the sidebar's tree rail, with each arm on its row's header line; overlays nest their corners by R = r + d (an outer corner is the inner corner plus the gap): rows, highlights and search fields keep 8px, so a menu, select or option menu panel (1px edge, 4px padding) takes 13px and Cmd+K (rows 7px in) 15px, and a segmented switch inside one takes its track's radius less its padding; selects, option menus, popovers, hover cards and Cmd+K share the menus' 5% edge, select rows are menu rows (28px, full-strength labels, 12% highlight) and Cmd+K's highlight is 12%; settings triggers, inspector and board fields and settings groups take the control radius, with triggers 28px tall (the composer's pickers keep the composer's concentric size); in dark, settings group dividers are 5%, chat blocks (code, tables, tool output, plans, docks) take the composer's 6% hairline with a 3% table header, and board cards keep a 4% edge, brighten to 8% under the pointer and never shrink on press; switches are flat, and in dark brighten under the pointer and while pressed. With the flag off the rules above stand unchanged | Requested as one previewable look before it becomes the default. Kept as CSS under one attribute so turning it off is exactly the current UI. |
| 2026-11-24 | The Device tab draws the live device inside a hardware frame: a graphite titanium rim like Space Black (a conic light-and-dark sweep with a dark outer edge and a lit inner edge), a black glass bezel, metal side buttons and a soft shadow under the device. The metal is the same in both themes. This is the one place gradients and a permanent shadow are allowed; they stay on the frame and never cover the live screen | A picture of hardware only reads as a device when it looks like metal; the flat black frame vanished on the dark canvas and the flat grey band looked unfinished. |
| 2026-11-24 | Onboarding ends with "How should agents finish their work?": archive chats when their PR merges, review every PR (with the reviewer agent), and work on assigned issues (only when issue intake is available), as rows of the Tools step's list with switches, plus one muted note. The choices become each new project's config. The preview plays the PRs' trips through CI and review on a loop | Gives new users the finishing defaults up front without a settings page, in the same row list and drawing as the rest of onboarding |
| 2026-11-25 | A sidebar row, a collapsed project and Cmd+K show a session waiting on the user as a bare amber question mark (no circle); the red alert stays for CI failing, merge conflicts and changes requested | The red alert for an agent's question read as an error. `--color-status-needs-you` is almost the same red as `--destructive` in dark, so the question takes the review amber (a person's turn), and the question mark keeps it apart from the review alert. |
| 2026-11-25 | Onboarding's last page becomes "What new projects start with" choices under "How should agents finish their work?": a "Default agent" row with an agent picker (the Add Project sheet's agent menu rows; one agent for the orchestrator and workers, which project settings can split), then switch rows for review, "Fix failing checks and merge conflicts", "Fix review comments", archive on merge and assigned issues, replacing the muted note. Sign in is titled "Continue with an account" and moves on by itself once signed in. Tools lists a few harnesses; "N more harnesses" opens the rest in a dialog over the page, so Tools never scrolls a list inside a list | Picking which agent runs new projects is a choice even on a machine that is already set up, without adding a page; the auto-fix behaviours should be switches, not a statement; a signed-in page with nothing left to do should not wait for a click; two scrollbars, and rows drawn over the actions on macOS, came from the nested list scroller |
| 2026-11-26 | Interface v2 menus: compact 28px rows (20px line, 4px padding) in `--foreground`, no leading icons in action menus (words only; a submenu's chevron stays, in the label's colour; an app's logo stays, on "Open in" and its apps, and a menu listing apps keeps every row's icon so its labels line up; option menus keep their logos), destructive rows red; the highlighted row and an open submenu's row take a 12% foreground fill, and a highlighted destructive row takes a 22% red fill with its label lightened a quarter toward the foreground; the menu panel's 1px edge is a 5% foreground hairline; key hints sit at the right edge in the label's size, muted; dividers inset 8px at a quieter tint. A menu row may take one letter that runs it while the menu is open (Rename R, Pin P, Copy path C, Fork F, Open PR O, Copy branch B, Archive A in the session menu; New task N, Open orchestrator O, Open dashboard D, Copy path C, Pin P, Project settings S in the project menu). A row that removes or deletes a project never takes a letter. Overlays open on their final contents: their data is read on hover-rest, press or focus of the trigger, never after opening | Muted labels on the dark menu surface were hard to read, and 31.5px rows set every label after the first on a half pixel, blurring it. The session menu opened on a "Preparing workspace" row that swapped to "Open in" once its lookup returned. |
| 2026-11-26 | Interface v2 fields share one recipe (`styles.css`, end of the v2 block): the input fill, a 3% edge (`--color-border-settings-input`), the control corner and 13px text, with focus turning the edge to a 55% ring tint. Shapes: field 32px (forms, every `SelectTrigger`, which is flat rather than raised), compact and search 28px (in a top bar, the bar's 32px), text area with 8px block padding, and inline edit (no box at rest, the field focus ring when editing). The shared `Input`, `SelectTrigger`, settings, inspector and menu-search fields take it by default; a self-styled field opts in with `data-field` set to `field`, `compact`, `search`, `textarea` or `inline` (`none` opts out), and one that pins its own corner reads `--field-radius`. The recipe uses zero-specificity selectors, so a caller's own utility still wins; the chat composer and the browser address bar keep their own look. Every `Select` opens as the option menu (`ui/select.tsx` draws `OptionMenu`'s panel, rows and label, anchored under the field and sized to its entries, no scroll arrows), at any flag setting | Fields had 8 heights, 4 corners and 4 fills across 120 call sites, and dropdowns drew as raised buttons beside flat inputs of another height. |
| 2026-11-26 | In Developer Mode, a PR's review comments and failing CI draw in chat as one right-aligned 12px muted line per PR, on the side the user's own messages sit, with no box or border: "3 comments from [avatars] coderabbitai on #9120", "and ✕ 2 failing checks" when CI failed too. Up to three 16px avatars (people before bots, bots as rounded squares, as in the Reviews tab) sit 2px apart without overlap, with "+N" for the rest; one or two reviewers are named, more are counted. While the agent works the line ends in "after this turn", and comments that keep arriving update its counts in place; once sent, the same line keeps its place and ends in the newest time among its messages: a review comment's forge time, or for a CI failure, which carries no forge time, when AO delivered it. Clicking anywhere on the row opens every comment on one shared surface (avatar, reviewer, file, then the comment at 13px, hairline dividers between), then the failing checks. Changes requested and merge conflicts keep their left-aligned PR row. Outside Developer Mode, chat keeps the left-aligned PR row for all four, one per queued message | Queued review comments stacked one identical row per comment under the working row (each mid-turn comment is its own queued turn, so #9063's burst merge never saw them together). A quiet line that does not move on pickup was picked from four prototyped options; right-aligned after trying centered, since it reads as input waiting for the agent. Behind Developer Mode while it is tried. Avatars do not overlap because no ring colour matches the chat panel under every theme and Interface v2. |
| 2026-11-27 | Comments and mentions in a shared Cloud session: a message that tags people draws as the user's bubble shape (`CHAT_BUBBLE_SHAPE`: the chat's `rounded-lg`, and in the timeline the bubble's own text size, line height and Interface v2 padding through `.chat-bubble`) with only a dashed `foreground/25` edge and no fill, the same for everyone; a commented passage takes `--color-comment-highlight`, `--color-comment-highlight-strong` while its thread is open, and a quote's edge `--color-comment-quote-edge` (yellow, with light values deepened and checked against the canvas, see `tokens.css`); opening a mention and "Jump to message" share one flash, a background tint (`--color-accent-weak`) that fades back to the message's own surface over 1.6s (`[data-chat-flash]`, `lib/chat-flash.ts`), with a 1px accent outline instead under reduced motion; a team in an inline chip or the @ menu is `TeamTile` `xs` (16px, `rounded-xs`, the nano type step) | A tagged message must read as a message, not a card, and stay distinct from a queued one; comment tints need their own hue because the accent already means selection and focus; a ring or glow on permanent content is against the no-glow rule. |
| 2026-12-01 | Interface v2 dialogs share one frame (`styles.css`, end of the v2 block): a 14px corner, the menus' 5% edge, the menus' lift in translucent dark, one modal shadow, the blurred scrim, and the menus' 160ms 0.96-to-1 open. Text sits 20px from the edges (title 15px semibold, description 13px on a 20px line); the footer's buttons sit 12px in, all 32px with the control corner; Cancel is a flat 5% text tint with no edge that brightens to 12% under the pointer. Confirmations (`data-dialog-layout="confirm"`, 400px) drop the header and footer dividers. The ✕ is a 32px quiet icon button 12px in, drawn only when the dialog has no Cancel. Restart to update is a confirmation: its version and install-on-quit note are one line under the title, the release notes follow with no heading, and a build with no notes shows nothing there. Destructive buttons take the medium weight of primary, so a confirm that turns destructive does not change width | Dialogs drew five corners, three footer button sizes and both a ✕ and Cancel; the person asked for one pipeline that is compact, with less text and no all-caps labels. |
| 2026-12-02 | The keyboard shortcuts list (Cmd+/) is the Cmd+K surface: a search field that finds a shortcut by name, group or keys ("cmd shift b" and "⇧⌘B" match alike), grouped rows with every binding at the row's end as Cmd+K glyphs (macOS chords as one run, ⌘1–9; elsewhere Ctrl+Shift+B), Customize and the close ✕ ending the search bar, and the footer's key hints. Tooltips and search fields for an action with a shortcut show its keys the same way: muted at the end, following custom bindings | The old three-column sheet could not be searched and hid alternative bindings behind a +N pill. Shortcuts are found more often when they look the same wherever an action is named. |
| 2026-12-03 | Interface v2 is on by default in Developer mode: a missing `ao.newDesktopUi` preference counts as on, and only someone who switched it off in Settings > General keeps the current UI. Outside Developer mode nothing changes | Requested so everyone trying Developer mode sees the new look without finding the switch first. |
| 2026-12-04 | In-app nudges (`components/nudges`) are inline and never block: a Cloud chat's plan usage is a strip in the composer's notice slot (neutral at 75% with See usage, the review amber at 90% with Upgrade plan, destructive once the limit is reached, which says when agents resume and cannot be dismissed); the Usage page and Settings > Plans take one filled row with no outline (the settings-card recipe) for the next plan, whose card is then the Recommended one; New chat takes one muted line at the bottom for Try Cloud that never moves the composer; Home takes one filled row under the actions for a paid org whose cloud went quiet. One way out (the ✕), one nudge per screen, and the promotional ones step aside while a cloud suggestion shows | Nudges that interrupt, stack or move the composer would cost the trust the operational UI depends on; reusing the composer notice slot and the settings-card row keeps them in shapes the app already has. |
| 2026-12-05 | Bring-your-own compute follows the Coder flow: an account's own compute connections are choices in Settings > General > Cloud > Default cloud sandbox, beside the Orchestrator VM and Coder, labeled with the connection and its provider ("Team Daytona (Daytona)"); one that cannot run sessions yet is listed disabled. There is no compute picker in the New Task tray, no project compute row, no Create Project "Runs on" choice and no session compute badge. The Orchestrator VM is the name for AO's own cloud machines everywhere a person reads it (it was "Instant") | Decided by the human on 2026-12-05: where sessions run is chosen once per organization, as with Coder, so the New Task tray keeps its single project control. |
| 2026-12-04 | Home and Add Project source labels replace "Clone a repo" with "Import a repo" and "Clone to the cloud" with "New cloud project" | Cloning describes a git implementation detail rather than the user's intent to create or bring in a project; "New cloud project" also aligns Home with the cloud project dialog. |
| 2026-12-04 | After setup, new installs in the chat-first test land on a chat on Home in place of Add Project, drawn with the app's own chat: before anything is sent it is the New chat surface (`ChatWorkspace`), its heading the opening question, no welcome chips, and the chat box prefilled with "How can Orchestrator help me?". The first message starts the onboarding agent and the page becomes that session's real chat (`SessionChatSurface`). The chat has no action buttons of its own: the agent outlines the sidebar's add project (+) button with the `ao app highlight` ring and a one-line note, running the highlight before it writes its reply; the app writes no replies of its own; there is no Skip link. The Orchestrator mascot and name at the top of the sidebar (titlebar on macOS and Linux) open New session. `ao app highlight` draws a 2px accent ring 4px outside its target with a note on the popover surface beside it, pulsing on opacity only (none under reduced motion) | A second, hand-built chat surface read as a different product; the onboarding chat has to be the chat people will use. Pointing at the real add-project button, instead of copying it, teaches where it lives; Add Project then opens as for control, so both end in the same place (docs/onboarding.md) |
| 2026-12-05 | A file or folder name the chat cannot open (not in the workspace, shared by two files, cut short, or a folder) keeps the plain inline-code surface and text but now shows its Files-tree icon. Only a name that opens takes the accent wash. A bare name with a code-like extension (`console.log`, `res.json`, `node.js`) stays plain code unless it reads as a file name, and step rows chip the files and folders a step names on the same plain surface | Refines the 2026-11-24 row: the icon tells a file from code at a glance, while the wash still means only "this opens" |
| 2026-12-07 | Left sidebar v2, a preview behind Developer mode's "Left sidebar v2" switch (Settings > General, off by default; off, the app keeps the current left sidebar, and `components/SidebarV2.tsx` holds the new one). In it the Sessions and Projects sections merge into one Sessions list. Top to bottom: a brand row (mascot and name, Search at its right end; with the sidebar open, the titlebar's sidebar toggle sits above Search); an Orchestrators section; a Sessions section; one bottom row. Section labels are 14px medium in foreground, the session title size, on a 36px row, with their buttons at the right end; those buttons are the session row's action buttons (24px, 14px icon, 2px gap) in muted foreground. Orchestrators: "+" opens a menu led by New project, then, under a divider, the projects without a row; picking one opens its orchestrator (starting one when it has none) and adds a row; ⋯ opens to the sidebar's right, top-aligned with the ⋯ button, so the rows it changes stay in view, and holds Density (Compact, Detailed) and Sort by (Recent, Name), each a muted label over a segmented track as wide as a menu row (the row's corner; its segments sit 3px in and take that corner less 3px; unchosen segments muted, a hover or keyboard tint, the chosen one filled and filled a step further while focused), choosing keeps the menu open. A row is the project's avatar (22px, 28px Detailed, which sits 10px in from the row's left, top and bottom, the hover fill not reaching past the row) and name with the time of the orchestrator's last message at the right end, a blue spinner while it works or its status mark when it needs something; Detailed adds a second line saying what it is doing. Hovered, the row's ⋯ (Remove from list, which does not stop the orchestrator) takes the time's place, at the row's top right on the name's line, its corner the row's less its 4px inset like the session rows' actions; the whole row, ⋯ included, holds the row's hover fill. Resting on a row opens a hover card to its right, top-aligned, with the same timing and safe path as a session row's preview: the project's icon and name in small muted text, the orchestrator's title, a muted line with what it is doing, where it runs (This computer, or the cloud mark and Cloud) and its agent's logo and name, then a small Workers label over up to three running workers, newest first, each with its status mark, and "N more" when there are others ("No workers spawned yet." when none). The row stays lit while the pointer is on its card. With no rows, the list shows one row, "New orchestrator", laid out like an orchestrator row with a plain 16px plus in the avatar's slot (no tile), label in muted text and foreground on hover, for the current project among those that can take a row, which leaves out shared projects (the open session's, else the open project page's, else the last one used, else the first, so a shared open project passes to the next), which its tooltip and accessible name give ("New orchestrator · …", so the name keeps the visible label) and Detailed shows as a second line; clicking it starts that orchestrator and lists it. With no such project, the row does not show. Sessions: "+" opens a new chat straight away in the project last worked in (No project when there is none), whose picker changes it; ⋯ (opening to the sidebar's right like the Orchestrators ⋯) is words only: New folder, New project; Density and Group by (None, Projects, Folders) as segmented choices like the Orchestrators ⋯, which keep the menu open; Mark all as read, Archived sessions. A segment is a menu radio item, so arrow keys reach it and Enter picks it. None is the default and lists every session by last activity, pins first; Projects puts a No project group and then each project under a muted label that folds its group, led by the project's avatar at 16px (a dashed tile for No project), with the session count and a chevron on hover and the project's actions at the right end; an open group is followed by 10px of space before the next label, so groups read as separate blocks without loose gaps; Folders lists unfiled sessions and then the person's folders. Detailed is the default row: a 48px two-line card, the title over the session's PRs (the open one that most needs someone, by number, with the count when there are several: "#10787 CI failing · 3 PRs", "3 PRs merged") or, without PRs, the project's name, or the branch when the list groups by project; with none of those to show, the line is one plain line of the session's latest transcript text (the agent's latest reply, or the person's prompt before one, markdown removed, cut to the line), and a session with no text yet shows nothing there when grouped, its group's label already saying where it belongs; outside a project grouping the project's icon leads the line, and a projectless session with no PRs, branch or transcript text shows a dashed tile and "No project"; then where the session runs when that is not this computer (the cloud mark, or a remote machine's name beside a monitor icon), and the agent's logo at the right end. The title is cut 6px before whatever ends its line, however wide that is. The title line ends in the time of the last message with a muted grey dot while unread (a pinned row with nothing to say shows its pin there instead of both), or, while there is something to say, the activity in words in its mark's colour (blue working, amber needs input, red CI failing, conflicts or changes requested, green ready, muted review), with a pinned row's pin after the words; hovered, archive and the row menu take that place. Compact is one 32px line. The bottom row has the app menu at its left (the avatar when signed in, a person icon otherwise: account, Settings, Usage, Sign in or Sign out) and Automations, Artifacts, Threads when available, Pull requests, Devices and Projects at its right (the sidebar's narrowest width grows to fit every control on that row, so none is cut off); its icons carry no counts (Threads shows a blue dot while unread; Devices shows a green dot while a paired device is connected, and a paused Stay Awake badges it instead). Devices lists the paired phones and tablets with no heading, in a fixed order that refreshes do not shuffle (connected, or when each was last seen; choosing one opens Connect mobile in Settings), then Connect another device; Connect's icon and label sit at the left, and on macOS Stay Awake is a square coffee-cup toggle at the end of the same row (the active fill while on; why it paused or failed is in its tooltip); with nothing paired it is a rendered phone (an isometric close-up of a Deep Blue iPhone corner, rolled a little to show its side, on a dark grey backdrop a step under the menu's own, its home screen showing the clock and the app icon among a few built-in iOS apps, with film grain, `assets/devices-empty-iphone.webp`, edge to edge across the top of the menu, which clips its corners, with a border along its foot), a title and one muted line saying what a paired phone does, then one Connect a device row on the hover fill, with no label or list. The collapsed icon rail has the same Devices menu, with the same dot or badge, opening to its right. Connect shows the pairing code inside the menu as a white square edge to edge across its top like the empty state's render, with a border along its foot, with two short lines under it on how to scan it (open Orchestrator on the phone, tap Connect (or Scan pairing code on a phone already set up), point the camera at the code) laid out like the empty state's copy and in the same place above the bottom row (no separator), so the words do not move when it opens, then Back to devices, and re-reads the device list every 2 seconds while it is up, since the phone redeems the code with the daemon and nothing announces the scan; a new device swaps the code for "iPhone was added." before the list returns (a new device only shows a device joined, not that it scanned this code or finished: a phone can pair with the shared password meanwhile, and a phone can still cancel before saving the connection, so the menu says neither); the code waits for a status read made for that Connect, so it never carries an old address, and a device that pairs before the code is on screen is not taken for the scan; a device that looks like a re-key of one just revoked could also be another phone of that name scanning, so the menu claims neither and goes back to the list, as it does when two new devices arrive at once. With the phone connection off, as read again when Connect is chosen (Open in Settings is offered while it is read), Connect opens Connect mobile in Settings, where the person turns it on. No way into Settings from the menu turns the connection on: that makes a new password, which unpairs every device, and a phone can pair between any check in the menu and the page acting on it. The Bots section, when on, takes the same small label above Orchestrators. View choices and folders are kept in this app only | The two stacked sections with separate collapse states were hard to scan, four full-width nav rows took about 200px before the first session, and a row that only named a session said too little: people wanted to see at a glance which project a session belongs to, where it runs, which agent runs it and what it needs. |
| 2026-12-08 | One scale each for text strength (three), chrome type (11/12/13/14px), icons (12/14/16/18px) and control radius, written as hard rules above; retired names (`text-micro`, `size-icon-base`, `size-icon-xl`, half-step sizes, opacity-dimmed text) are gone. In dark, hover and press fills are 7% and 11% of the text colour. Every button and sidebar row shows a pressed fill while held (a section header that only expands does not), and a held control keeps its lit label when the pointer leaves it. A clicked sidebar session row takes the selected fill at once, before the route changes. A caret turns at once wherever its list opens without animation. In Interface v2 the session panel and inspector sit half the window inset apart, with no hover line in that gap. | Sizes, strengths and radii had drifted into dozens of near-duplicates, and controls answered a press inconsistently or a few frames late. |
| 2026-12-08 | The text strength, type size, icon size and radius rules are checked in CI by `design-system-guard.test.ts`, with no allowlist; the leftovers it found were moved onto the scales. Two named icon sizes join the four for jobs the scale does not cover: `size-icon-glyph` (10px, a mark inside a control or badge) and `size-icon-display` (24px, the icon heading an empty state or choice tile). The icons that were 20px are now 18px and the two that were 32px are now 24px. | Code merged around the first pass used retired and literal sizes, and nothing but review stood in the way. |
| 2026-12-09 | Modals are one system. `DialogContent` owns the frame (background, edge, corner, shadow, text colour) and every modal is built from it: project Settings, bot settings, Clone, the Add Project steps, the agent sheet, the remote folder picker, the restore and orchestrator-replacement prompts, the cloud New task dialog (`surface="glass"`) and the attachment viewer (`surface="bare"`) moved off raw Radix parts, and the dialogs that set `bg-popover`, `rounded-panel` or their own pane fills dropped them. The Add Project panels draw their own card only on a page; in the dialog the dialog is the card. Dialogs open from 0.98 (was 0.96 with menus, 0.95 with the flag off). Six dialogs lost the ✕ they showed beside a Cancel, three Cancels became secondary, Quit and the billing reset became confirmations, and the PR image gallery uses `Button` and `Pressable`. CI checks it in `design-system-guard.test.ts`. | Dialogs drew three backgrounds and several corners from three code paths (the shared component, raw Radix parts with their own classes, and onboarding panels), so a fix to one never reached the others. |
| 2026-12-09 | Desktop controls keep the standard arrow cursor (`cursor: default`), including when disabled; only real `a[href]` hyperlinks show `cursor: pointer`, and functional cursors (`text`, `grab`/`grabbing`, `col-resize`/`row-resize`, `crosshair`) stay where needed. Users who want hand cursors on controls can opt in via Settings → General → Appearance → Pointer cursor (`ao.pointerCursor`, off by default, scoped under `html[data-pointer-cursor="true"]` in `styles.css`). `design-system-guard.test.ts` forbids `cursor-pointer` and `cursor-not-allowed` in renderer and `product-ui` source. | Native desktop apps signal control interactivity with hover and press fills rather than flipping between arrow and hand across dense chrome; centralizing the opt-in toggle in `styles.css` keeps cursor behavior consistent across every surface without per-component overrides. |
| 2026-12-09 | The media viewer (chat images and videos) is one composed surface: it opens on the shared `dialog-overlay` scrim like every other modal, settles in from 0.98 to 1 (scale only), and shows the picture with its name and size centred under it. Its controls (Save, Save as artifact when the picture is an agent-posted session image, Close) are separate 28px buttons on the picture's top right corner, each with a tooltip, and the in-chat image's hover bar uses the same buttons. They are the `media` Button variant: a fill of 75% of `--solid-secondary` (falling back to `--secondary`), 100% on hover and on keyboard focus, with no border, blur or hover pill: in a translucent window `--secondary` and `--popover` are faint tints, so a fill from them draws nothing over a photo. Opening it focuses the viewer, not its first button, so no tooltip shows on arrival | The viewer drew the name over the picture, used its own black scrim, had a round close button at the window corner and no save, and the in-chat bar's blurred pill and bordered box did not read over dark photos. |
| 2026-12-10 | Interface v2, dark: every box that sits on top of the chat composer (background work and restore, bands, notices and nudges, queued messages, agent questions, the unsent message) is the mirror of the New Chat tray under it. It is set in from the composer's corners by the tray's inset (the composer radius plus 5px), takes the composer's fill and the tray's 8% text-tint edge, and has no edge or gap where it meets the composer, whose own hairline divides them; the composer keeps its rounded top corners. Several boxes stack as one column: each one's top edge divides it from the one above, and only the top one rounds its corners (the radius-lg corner plus 6px). Toned notices keep their destructive or review-amber tint over the same fill, with an edge in their tone. These boxes float over the transcript, so in a see-through window their fill is opaque (see 2026-12-12) | The background-work strip used the solid canvas, which is the frame's colour and darker than the panel, so it read as a black slab; the queue, question and unsent cards floated a gap above the composer with their own edges and fills, so the area above the composer had a different shape for every box. |
| 2026-12-10 | A session's PR rows (the session details card) take a right-click menu with only what people usually want, words only with menu letters, built from the PR summary the row already read: Open (O, the PR tab; left out for Cloud, whose click opens the provider) and Open on GitHub or GitLab (G); one row for the PR's next step, for a local or remote PR: Merge (M) when it is ready, with the method last picked in the PR tab (on a base with a merge queue this joins the queue), Bypass and merge when it is blocked on GitHub by checks or reviews (not conflicts, which bypassing cannot resolve) and GitHub says this account may bypass the branch's rules (`viewerCanMergeAsAdmin`, asked when the row shows and kept ten minutes, so the answer is in before the menu opens; an open menu keeps the rows it opened with even if the answer lands after; no letter, the blocking reason on hover, a destructive confirmation that opens on Cancel; the daemon skips its readiness guard and the queue), otherwise a greyed Merge with the reason (also on GitLab), Ready for review (R) on a draft, Reopen (R) when closed, and nothing for a merged, queued or stacked PR; then Copy link (C) and Copy branch name (B); and Close pull request, red with no letter, through the PR tab's close confirmation. Merge methods, the merge queue and draft conversion stay in the PR tab. The row stays lit while its menu is open | The rows only opened the PR. A first version carried the PR tab's whole merge box (methods, queue wording, a separate admin merge) and read as confusing; one row that always shows the next step is what people reach for, and bypassing is a deliberate choice, so it is offered only to accounts that can do it, never sits one key away and always asks. |
| 2026-12-10 | Interface v2 is the app's only interface. The Settings > General switch, the `ao.newDesktopUi` preference (cleared at startup) and every classic-UI branch in components are gone; `html[data-new-desktop-ui]` is always set before first paint, so its `styles.css` block applies everywhere. The classic rules that block overrides are still in `styles.css`; folding the block into the base rules is a separate cleanup. | It had been the default for everyone since 2026-12-04, and nightly usage on it held level with stable; one interface leaves one set of code paths to maintain and test. |
| 2026-12-10 | Modular sidebar (the compact Quick Details panel, the chat scrubber on the left edge, and closable modular tabs in the right sidebar) is on by default in Developer mode: a missing `ao.modularSidebar` preference counts as on, and only someone who switched it off in Settings > General keeps the classic right sidebar. Outside Developer mode nothing changes. | Developer mode is where the right sidebar redesign is previewed; on by default, everyone previewing gets it without finding the switch, as Interface v2 did before it shipped. |
| 2026-12-11 | Ruto ink-sketch drawings head seven empty states: the board, Automations, Artifacts, Canvas, Pull requests (All/Open), Files (no changes) and Archive. Each drawing is one inline SVG per surface, with greys mixed from `--foreground` and the surface colour. Filtered, failed and no-agent states keep their plain text. | A first empty page was a lone 24px icon and read as unfinished. One small drawing per surface gives the app a friendly first impression without adding colour or noise to the working UI. |
| 2026-12-11 | Every empty state uses `EmptyState`: drawing, 18px semibold title, one short muted line, small buttons with the main one primary. The copy was cut to a short title and one line saying where things show up. | Each surface had grown its own title size (13 to 20px), description length and button style, so the empty pages looked unrelated even with the same drawings. |
| 2026-12-12 | Interface v2, dark, see-through window: the composer, the New Chat tray under it and every box on top of it share one opaque fill, `--ao-composer-solid`: the composer's 5% text tint over the centre plate over the shell colour (`--sidebar`, or `--background` for a named theme), blended in sRGB. The composer is no longer a see-through tint there. In dark the composer also sits above the boxes on top of it, so its outline (8% while one is there, like the tray's) divides them as it does over the tray | The boxes on top float over the transcript and must be opaque, but a see-through tint takes its tone from the window material, which no opaque colour can follow, so any opaque copy sat next to the tinted composer as a different colour. Mixing the tint into `--sidebar` in OKLCH also stayed pure black on black-sidebar themes such as Vercel. |
| 2026-12-12 | A skill, Orchestrator feature, file, folder or session named in a sent message wears the chip it wore in the composer (`ComposerChip`): the same pill (`bg-interactive-active`, 20px, `text-control` medium), icon and label, skills in `text-logo-accent-text`. A file reads as its name with its path in the tooltip, a feature as its name, and a session as its title beside its agent's logo, the session chip a link that brightens under the pointer like a pull request chip. The same chips in the composer and in sent messages show a hover card where one exists: a session's status card, a skill's or feature's description as the `/` menu gives it, a markdown file's frontmatter. Replaces the 2026-11-24 rule for @-mentioned files in sent messages; files an agent names keep the Files-tree chip | A chip changed its look on send (coloured text, a mono path chip, an underlined link), so a message read differently once sent; the composer's chips were the clearer of the two. |
| 2026-12-12 | `npm run lint:design` runs Orchestrator's own Oxlint rules beside `@shadcn/lint`, every one an error: no hover or press motion, motion tokens only, no gradients, no ALL CAPS, no raw `<button>`, icons from `app-icons`, no borrowed class recipes, scoped `:has()`, and a reason on every suppression. Unfixed files sit on a named legacy list | Written rules were drifting: 48 raw buttons, literal durations and direct icon imports had crept in. A rule that only warns is not fixed, so each is an error, the way t3code runs its lint |
| 2026-12-13 | The classic button (primary, accent, destructive) has one flat face: Radix's top-to-bottom gradients are gone and so is the soft inner glow, so depth comes only from the edge rings and bevel lines, with the bright top bevel as one hard line. Pressed takes the hover fill. Dialog footer buttons take `--radius-control-nested` (8px) instead of `--radius-control` | The gradient read as dated and muddy on the red destructive button; the hard top line alone keeps the button raised. At the full control corner, footer buttons 12px inside a 14px dialog corner looked as round as the dialog itself |
| 2026-12-15 | Four more Ruto drawings: shaking out an upside-down folder for an empty folder in the file tree, pointing at a page for the file preview with nothing selected, asleep on a stack of cards for the empty notification list, and sweeping a clean floor for the Files tab with no changes (replacing the folder drawing there). Their lines became titles with no full stop: "This folder is empty", "Select a file to preview", "No notifications yet". The notification list is the one popover with a drawing. | These were the remaining first-run empty states people meet in a session, and each was a lone muted line or icon beside pages that already had a drawing. |
| 2026-12-15 | Four Ruto drawings in settings and the Computer use tab: holding up a plug with nothing to connect it to for the Connectors list, carrying the first server to an empty rack for an agent's "Your servers", lifting one key out of the row for Shortcuts with nothing customised, and raising a camera at a screen for the Computer use preview before its first screenshot. "No connectors yet" lost its full stop. Three more inside the session: an empty speech bubble for a pull request with no description, the archive drawing (asleep in a box) reused for the iOS simulator list, and a pot on the heat with no steam for a background task that has printed nothing. "No description" lost its full stop, and the iOS line became a title with its Xcode hint underneath. A search or filter that matches nothing in these lists keeps its plain line or icon. | These lists start empty for everyone, and each was a single muted line. The drawing acts out what is missing, as the fishing scene does for pull requests. |
