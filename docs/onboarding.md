# Chat-first onboarding

After first-run setup (Welcome, Sign in, Your tools, the defaults page), a new
desktop install lands on one of two things:

- `chat`: a short chat on Home, drawn with the app's own chat. Before
  anything is sent it is the New chat surface: the opening question as its
  heading and the normal chat box prefilled with "How can Orchestrator help
  me?" (`introChat.prefill`). There are no answer chips, no Skip link and no
  buttons of its own. The first message starts the
  onboarding agent and the page becomes that session's real chat; the agent
  outlines the sidebar's add project (+) button with `ao app highlight` when
  it suggests starting.
- `control`: Home with the Add Project dialog open (the old landing).

The chat has no Skip: it ends when a project is added. It shows once per
install: quitting mid-chat lands the next launch on Home with Add Project.
Reloading the renderer in the same window resumes the chat.
Replays (Developer Mode), installs that already have a project, and Skip
setup are not in the test.

## Changing the split

The split is one constant, `CHAT_FIRST_ONBOARDING_PERCENT` in
`frontend/src/renderer/lib/onboarding-experiment.ts`:

```ts
export const CHAT_FIRST_ONBOARDING_PERCENT = 50;
```

Installs whose `experiment_cohort` (0 to 99, fixed per install, stored in
`~/.ao/data/telemetry_experiment_cohort`) is below it get `chat`; the rest get
`control`. **50 today: a 50/50 test** (cohorts 0 to 49 chat, 50 to 99 control). Set
`100` to send every new install to the chat; nothing else changes.
At 100 an install with no cohort (telemetry never started) also gets the
chat; below 100 it gets control.

The PostHog flag `onboarding-chat-first` is an off switch: when it loads as
off, everyone gets control (`assigned_by: kill_switch`). A missing flag, or
flags not loaded yet, leaves it to the cohort.

Analytics are recorded the same way at any split, so data stays
comparable when the split changes: `ao.onboarding.experiment_exposed` (once per
install, with `variant` and `assigned_by`), `onboarding_variant` on every
onboarding event and on `ao.projects.added`. Full list: `docs/telemetry.md`, "Chat-first
onboarding test".

## How the chat answers

- **The first message** (the prefilled question or anything typed) starts a
  standalone chat session on the default agent picked during setup, with
  `requestedOutput: "onboarding"`. Follow-ups go to the same session, which
  stays in the sidebar like any standalone chat. The app writes no
  replies of its own. After a retryable startup failure, the question goes
  back into the chat box with an error toast. For `CHAT_AUTH_REQUIRED`,
  the toast directs the user to sign in under Agents in Settings. For
  `SESSION_MODE_UNSUPPORTED`, `CHAT_DRIVER_UNAVAILABLE`, or
  `CHAT_DRIVER_INCOMPATIBLE`, the chat records an abandoned step and
  immediately opens Add Project. All failures emit `ao.onboarding.chat_reply_failed`.

## What the agent reads

The agent's instructions are
`backend/internal/session_manager/onboarding_guide.md`: how to answer, what
Orchestrator is, its words, features, supported agents, common questions,
what not to say, how to add a first project, and the `ao app highlight`
targets. It is embedded in the daemon (`onboarding_prompt.go`) and, for a
standalone worker spawned with `requestedOutput: "onboarding"`, replaces the
standalone worker role in the system prompt (`buildSystemPrompt` in
`session_manager/manager.go`). The value is stored on the session, so a
restore or agent switch rebuilds the same prompt. The daemon refuses
`onboarding` for project or orchestrator spawns.

To change what the agent says, edit the Markdown and rebuild the daemon.
`onboarding_prompt_test.go` checks the guide reaches the prompt.

The agent may run only `ao project add`, `git clone` into `~/code`, and
`ao app highlight`. It runs `ao project add` and `git clone` only after the
person confirms the folder. A project it adds
ends the chat, and the app starts that project's orchestrator and opens it.

## `ao app highlight`

`ao app highlight <target> [--note "..."]` outlines a named part of the app
for 10 seconds or until clicked, and prints `shown` or `not_visible`. The
active onboarding chat session can use it. Targets are `data-ao-target` attributes in the renderer:
`add-project`, `new-session`, `new-chat`, `board`, `settings-agents`, `mobile-pair`,
`cloud-sign-in`. The path is CLI, `POST /api/v1/browser/commands` (action
`app-highlight`, validated in `service/browser`), the desktop's browser
runtime, then `main/browser-host/app-highlight.ts`, which calls the window
entry point registered by `renderer/lib/app-highlight.ts`. Adding a target
means adding it to the three lists (`shared/app-highlight.ts`, the daemon,
the CLI), marking the element, and updating the guide and
`skillassets/using-ao/commands/app.md`.

## Files

| What | Where |
| --- | --- |
| Split, assignment, stored variant and problem | `frontend/src/renderer/lib/onboarding-experiment.ts` |
| Landing after setup, `entry` | `frontend/src/renderer/components/onboarding/FirstTaskFunnel.tsx` |
| The chat | `frontend/src/renderer/components/onboarding/IntroChat.tsx`, `lib/intro-chat.ts` |
| Event allowlist | `frontend/src/renderer/lib/onboarding-telemetry-schema.ts` |
| Agent guide | `backend/internal/session_manager/onboarding_guide.md` |
