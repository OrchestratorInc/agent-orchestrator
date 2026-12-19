# Chat-first onboarding

After first-run setup (Your tools, then Sign in), a new desktop install lands
on a short chat on Home, drawn with the app's own chat. Before anything is
sent it is the New chat surface: the opening question as its heading and the
normal chat box prefilled with "How can Orchestrator help me?"
(`introChat.prefill`). There are no answer chips and no Skip link; one "Add a
project" pill above the heading opens Add Project (counted as `entry: chat`)
until the first message is sent. The first message starts the onboarding agent and the page becomes
that session's real chat; the agent outlines the sidebar's add project (+)
button with `ao app highlight` when it suggests starting.

The chat has no Skip: it ends when a project is added. It shows once per
install (`ao.introChatOffered` in local storage; installs that landed during
the earlier A/B test, marked by `ao.onboardingExperiment`, are not offered it
again): a later landing, or quitting mid-chat, lands on Home with Add Project.
Reloading the renderer in the same window resumes the chat.
Replays (Developer Mode) and installs that already have a project get Add
Project; Skip setup lands on Home alone.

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
| Landing after setup, `entry` | `frontend/src/renderer/components/onboarding/FirstTaskFunnel.tsx` |
| The chat | `frontend/src/renderer/components/onboarding/IntroChat.tsx`, `lib/intro-chat.ts` |
| Event allowlist | `frontend/src/renderer/lib/onboarding-telemetry-schema.ts` |
| Agent guide | `backend/internal/session_manager/onboarding_guide.md` |
