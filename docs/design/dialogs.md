# Dialogs

The basics are in [DESIGN.md](../../DESIGN.md#modal-composition): one `DialogContent`, one title, and Cancel or a ✕, never both.

## The frame

`DialogContent` (`components/ui/dialog.tsx`) owns the frame: `bg-popover`, edge, corner, shadow and text color. Its classes come after yours, so you can't restyle it. In Interface v2 that means a 14px corner, a 5% edge and one shadow, with the menus' lift in translucent dark.

- `settingsDialogContentClass`, `settingsDialogHeaderClass`, `settingsDialogBodyClass` and `settingsDialogFooterClass` set size and spacing only.
- `surface="glass"` is for the Cloud New task dialog. `surface="bare"` is for the full-window attachment viewer, which has no frame, the same scrim and its own opening animation.
- No header band, nested cards or gradients. No explanation, unless it changes the decision.
- A dialog without Cancel keeps the ✕: Settings, viewers, or a step that hides its footer button.

**Opening:** in Interface v2 a dialog grows from 0.98 to 1 over `normal`, opaque all the way. With v2 off it fades in from 0.98 over `fast` (`modal-in`).

**Confirmations** use `ConfirmDialog` or `data-dialog-layout="confirm"`, with header, body and footer and no dividers. In Interface v2 they are 400px wide, or 700px with `data-dialog-size="wide"` for something to read, such as release notes. With v2 off the caller sets the width: 420px for `ConfirmDialog`, 440px for `DirtyFileCloseDialog`.

**The checks read the source, not the screen.** They see a Cancel only when its label is written inside the Button, in the same file as the dialog. They treat a ✕ inside a `{…}` expression as shown only on a step without a Cancel.

## Glass

Only four surfaces may use `overlay-glass`, to keep the task behind them in view: Cmd+K, the board's archive, the keyboard shortcuts list (Cmd+/), and the Cloud New task dialog. Use the shared background and blur tokens and keep the text readable. Use a solid surface in translucent windows, or when the person asked for less transparency.

## Errors

Put an error next to the field or action that failed. Use a full-width alert only when the whole form is blocked, and only while it is.

## Settings

One modal: a quiet list of pages on the left and the page on the right.

- Pages are icon-and-text rows with a restrained selected surface, not pills.
- A page has one sentence-case title and grouped fields, with no introduction.
- Each group is one filled card without an outline. Hairlines separate its rows, which have 10px vertical padding.
- The page title and section headings share the rows' 16px text inset. In orchestrator and project settings, the title, headings and helper text outside a card start at the card's edge instead.
- In project settings, the save action stays in the rail or footer. It doesn't float beside each field.

### Words

- Name pages by what people do there. **Agents** is for installing and setting up agents, and **Accounts** is for signing in. Never use "Harness" or "Subscriptions" as a page name.
- Write a search placeholder as plain words, such as "Search agents". Don't say the same thing in a label, a placeholder and helper text.
- If a text button fits, use it instead of an icon.

### Agent rows

- Installing is one ghost button, **Install · <method>**, with a borderless chevron menu for other methods.
- Once installed, the row shows muted **Installed** text, not a button. Hide the installation details. No check icon, retry or details link.
- The second line may say "Installed via Homebrew", "Installed via npm" or "Installed via Official" when that is certain. Never show a hash or cache ID as a version.
- Installation details open below the row's main controls, with an animation, lined up with the agent's icon. The control that opens them stays below them.

## Add Project

One decision at a time.

- With Cloud on, the first step is two tiles, **On this computer** and the cloud tile, each with one line on where agents run. The local sources come only after On this computer.
- The cloud tile's words are a test that differs by install: "Cloud" with where it runs, or "Orchestrator Cloud" with what it does for you and a price in an outline `Badge` (the free hour, or Starter; never Pro).
- The sources are a 2×2 grid of the same tiles, like the Home grid: Import a repo, Open a local folder, Open a workspace, Start a standalone agent.
- A tile has no border. It has a faint `interactive-hover` fill, and `interactive-active` on hover with no transition. It holds a bare muted icon lined up with the title, and one short line on why you'd pick it.
- Steps cross-fade in place while the panel springs to its new height. Nothing slides sideways.
- Signing in to Cloud and creating the project happen in this same flow.

## Clone Repository

- Back, the title and close show where it sits in Add Project.
- The URL is mono. The owner or provider may appear as a small visual cue.
- The destination is one full-width row with its button at the end.
- Validate when the person tries to continue, and show errors directly below the field, not in a large alert card.
