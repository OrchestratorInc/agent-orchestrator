# Example PR descriptions

These are rewrites. The source links after each example let you check the
facts. Choose the approach that best explains your own change.

## A one-line fix

**One obsolete style name in the bot demo is blocking every frontend PR.**
CI first flagged it on #13093, an unrelated PR. The demo
referenced an animation whose CSS had already been removed. Dropping
the name clears design lint without changing the message bubble.

I'd merge with high confidence. The name suggests an animation, but a search
found no CSS or test using it. Restoring motion would be a separate design
decision. Type checks and the test suite were left to CI. Tests kept: none.

[Source PR #13095](https://github.com/OrchestratorInc/agent-orchestrator/pull/13095)

## A measured speedup

**The memory window and `ao session top` now refresh faster with many chats open.**
In our Linux benchmark with 50 live chats, the wait fell from 1.3 seconds
to under a tenth of a second. The trade-off is that a stopped chat can now
stay visible for up to two seconds.

On macOS and Linux, each refresh used to start two processes per chat.
One process list already tells us which chats are running, so the change
removes those extra checks. Windows already avoided that cost.

| Linux, two runs per build | Before | After |
| --- | --- | --- |
| Median response time | 1.34–1.35 s | 84–88 ms |
| Chats listed | 50 | 50 |

I'd merge. Killing a host dropped its row on the next fresh reading.
No Mac or Windows timings. Five local suite failures also
fail on main. Tests kept: none.

[Source PR #12926](https://github.com/OrchestratorInc/agent-orchestrator/pull/12926)

## A product decision inside a small fix

**The Windows installer switches from winget to npm for OpenCode.**
The app recorded 63 attempts to install OpenCode through winget on Windows
in 14 days. All failed, affecting 40 people. Winget had dropped the package.

Removing the two-line override reuses the existing npm plan. Windows users
will need npm installed first.

I'm sure the old plan is broken. I'd wait on the replacement. Are we willing
to require Windows users to install npm first? I'd also want one real Windows
install that confirms the app finds OpenCode afterward. Tests kept: none.

[Source PR #13012](https://github.com/OrchestratorInc/agent-orchestrator/pull/13012)

## A UI change that reaches 15 files

**You can now quote a message and send it to a running agent without
waiting for its turn to finish.** Previously, plain messages could reach
the agent mid-turn but quoted replies had to wait. Older hosts, Cloud
chats and agents without this capability still queue replies.

**I'd wait for a delivery check.** I'm confident the hint is correct, less
sure the quote always arrives. An older host could silently drop it, so
the app checks for support before sending a reply mid-turn.

| Before · Enter to queue | After · Enter to send |
| --- | --- |
| ![The hint above Send says Enter to queue](https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/77bad567955879e1fb37f9c667591cef947e0237/before.png) | ![The hint above Send says Enter to send](https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/77bad567955879e1fb37f9c667591cef947e0237/after.png) |

**Why 15 files?** The quote has to reach the running agent and still appear
in chat. Tests account for 103 of 269 changed lines (38%) and generated
API files for eight. Start in `ChatComposer.tsx`.

The preview simulated a capable host on both builds. It couldn't send a
message, so the delivered reply still needs a capture. No local test run.
The retained tests check that quotes survive delivery, fallback and retries
without sending twice.

[Source PR #12990](https://github.com/OrchestratorInc/agent-orchestrator/pull/12990)
