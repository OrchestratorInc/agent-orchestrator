# ao review

Manage Orchestrator's native code reviewer for a worker's PR.

Orchestrator's reviewer is an isolated reviewer agent for implementation PRs owned by a
worker. To review that worker's PR, use `ao review trigger`. Inside a worker,
the review commands default to the calling session (`AO_SESSION_ID`), so
`ao review trigger` reviews your own implementation PR. An orchestrator passes
the implementation worker's session id.

For a requested review of someone else's PR, spawn a normal worker for that
PR with `ao spawn --claim-pr <pr-ref> --no-takeover --review`.
Route authorized follow-ups to the same worker. A request to run the app leaves PR automation unchanged.
A review claim is a normal claim made with the session's automatic CI,
merge-conflict and review-comment fixing and native auto-review turned off first, so Orchestrator
never sends it the PR's CI failures, merge conflicts, or review comments, and
never starts its native reviewer on it. The PR is not the user's: the worker
submits the requested provider review and comments directly and changes nothing
else unless the user asks. To take the PR over later, the worker runs
`ao session claim-pr <pr-ref> --review=false`. Do not run `ao review trigger`,
create an ownership-only placeholder, or require an implementation owner just
to review the PR.

Your instructions say who must agree before you start a review. When the user
agreed to one, pass its PR with `--pr` and their agent with `--agent`, and any
model or effort they named. Without `--pr` every eligible PR on the session is
reviewed, and without `--agent` the defaults under `ao review trigger` pick one.

To ask the user about a review in a chat, call the `ask_user` tool with
`reviewPr` set to the PR's URL. The card lets them pick the agent and model and
starts that review as their own. It is shown only when the user reviewed more
than half of the PRs their workers opened on this computer in the last 14 days,
by hand or with Auto review; reviews an agent started don't count. It isn't shown
once they turned the question off or have every PR reviewed. When it isn't
shown, the tool says the user was not asked. PRs you ask about while the card is
open join it, so ask about each one as it is ready. Add `reviewAsked` when they
already asked for the review but not by which agent.

Orchestrator's review is internal. An Orchestrator approval is not a GitHub approval: it does not
satisfy required or independent-account reviews or branch protection, and it
does not authorize merging.

## Syntax

```
ao review <subcommand> [args] [flags]
```

The review loop can be inspected, submitted, cancelled, or triggered again.

Automatic review pauses while a PR is a draft. After Orchestrator observes that it is
ready, its head becomes eligible on a later sweep once the worker meets the idle
gate. Explicit review triggers can still review drafts.

## Subcommands

---

### ao review ls

List review runs for a worker session (default: the calling session). Alias: `list`.

**Syntax:**
```
ao review ls [worker-session-id] [flags]
```

**Flags:**

| Flag | Meaning | Default / Required |
|---|---|---|
| `--json` | Output reviews as JSON | - |
| `--unsubmitted` | Also show the full last message of each Chat review that ended without submitting | - |

`--json` prints `{reviewerHandleId, reviews[]}`. Each review has `prUrl`,
`prNumber`, `status` and `latestRun` (`status`, `verdict` (`approved` or
`changes_requested`, or empty while the run is still going or when it
failed, was cancelled or was superseded), `body`, `failureReason`).

When a Chat reviewer's turn ends without `ao review submit`, the run is `failed`
with `failureReason` `turn_ended_without_submit`, and `body` holds at most a
short one-line hint. `--unsubmitted` reads the reviewer's full last message for
every such run on the session, including earlier runs on a commit that was
reviewed again. Only a Chat turn that ended the run is read: a run restarted on a
Terminal UI reviewer that then stops shows nothing. With `--json` they are in `unsubmittedMessages[]` (`runId`,
`prUrl`, `targetSha`, `harness`, `createdAt`, `message`). A run whose reviewer
wrote nothing is not listed, and Terminal UI reviewers have none. A message is
not a review result: it carries no verdict, so do not treat it as an approval or
as submitted findings.

**Examples:**

```bash
ao review ls mer-3
```

```bash
# Read what a reviewer wrote in a review it never submitted
ao review ls mer-3 --unsubmitted
```

---

### ao review submit

Record a reviewer's result for a worker's PR. For Claude Code and Codex reviewers,
Orchestrator then posts the review and its inline comments to the PR, so the
reviewer needs no GitHub write access. The command fails if GitHub refuses the
review; fix the inline comments and run it again. Other reviewers post the review
themselves first and pass its id with `--review-id`.

**Syntax:**
```
ao review submit [worker-session-id] [flags]
```

**Flags:**

| Flag | Meaning | Default / Required |
|---|---|---|
| `--body string` | Review body: a path to a Markdown file, or `-` to read from stdin | - |
| `--body-json string` | Review body as one JSON string (a path, or `-` for stdin), so a shell-restricted reviewer can write any character as a JSON escape. Cannot be combined with `--body` | - |
| `--comment-body stringArray` | Text of one inline comment; give `--comment-path`, `--comment-line` and `--comment-body` once per comment | - |
| `--comment-line stringArray` | Line in the PR's version of the file for the matching `--comment-path`, or `LEFT:<n>` for a deleted line | - |
| `--comment-path stringArray` | File of one inline comment | - |
| `--review-id string` | Id of a GitHub PR review the reviewer already posted itself; Orchestrator then does not post one | - |
| `--reviews string` | JSON review results array or object: a path, or `-` to read from stdin. Each review may carry `comments` (`path`, `line`, `side`, `body`) | - |
| `--run string` | Review run id | Required |
| `--session string` | Worker session id (or pass it as the positional argument) | - |
| `--verdict string` | Review verdict: `approved` or `changes_requested` | Required |

Omit `--body-json` for an approval without a body. If you pass an empty or
whitespace-only path to `--body-json`, the command exits with code 2 before
submitting any review.

If the local daemon is restarting when a result is submitted, Orchestrator retains the
parsed result in memory and retries the same idempotent request for up to 30
seconds. The command waits for the GitHub post. If it says the post may or may not have gone through, do not submit again. Validation errors return immediately. If the daemon remains unavailable,
the command reports failure and can be repeated safely; daemon idempotency
handles the case where an earlier connection dropped after committing the result.

**Examples:**

```bash
# Submit an approved review for session mer-3
ao review submit mer-3 --run review-run-1 --verdict approved
```

```bash
# Submit a changes-requested review with a body from stdin
echo "Please fix the null check on line 42." | ao review submit --session mer-3 --run review-run-1 --verdict changes_requested --body -
```

```bash
# Submit a changes-requested review with one inline comment
echo "Requesting changes." | ao review submit --session mer-3 --run review-run-1 --verdict changes_requested --body - \
  --comment-path src/calc.py --comment-line 10 --comment-body '[P2] median() returns the upper middle for even-length input.'
```

---

### ao review cancel

Cancel every running review for a worker's PR (default: the calling session). Alias: `stop`.

**Syntax:**
```
ao review cancel [worker-session-id] [flags]
```

**Flags:**

| Flag | Meaning | Default / Required |
|---|---|---|
| `--session string` | Worker session id (or pass it positionally) | - |

**Example:**

```bash
ao review cancel mer-3
```

---

### ao review trigger

Start Orchestrator's reviewer on a worker's open PR heads (default: the calling session).
Aliases: `execute`, `restart`. Reviewer panes cannot run it.

**Syntax:**
```
ao review trigger [worker-session-id] [flags]
```

**Flags:**

| Flag | Meaning | Default / Required |
|---|---|---|
| `--session string` | Worker session id (or pass it positionally) | The calling Orchestrator-managed session |
| `--pr string` | Review only this session's implementation PR URL, attaching it to the session first if Orchestrator does not track it yet (never from another active session). Do not pass an external review target | Every eligible PR on the session |
| `--agent string` | Reviewer agent for this pass only (alias `--harness`); the temporary reviewer retires when its pass ends | Session reviewer, then project reviewer, then the project's default worker agent |
| `--model string` | Reviewer model for this pass only, as listed by `ao agent models <agent>` | As above |
| `--effort string` | Reviewer reasoning effort for this pass only | As above |
| `--instructions string` | What this pass should focus on, or `-` to read it from stdin (at most 4000 characters) | A full review |
| `--rerun` | Review a head that already has a review again, or add a reviewer with a different agent alongside one that is still running | - |
| `--no-inject` | Leave the session's review auto-inject setting unchanged | Auto-inject is turned on |

Orchestrator fetches the session's PRs fresh from the provider before deciding what is
due, so the pass covers the commit really on the PR. Right after opening a PR,
pass `--pr <url>`.

A named agent, model or effort is used exactly, or the command fails before
anything starts. `ao agent models <agent>` lists the choices: the same list
`ao spawn` and the app's model picker use. The output names what the pass runs
on: the PR, commit, agent, model, effort and focus. A reviewer that is still
working on another PR with a different model is not interrupted: the command
exits 1 with `REVIEW_ALREADY_RUNNING`.

`--instructions` is guidance for this pass only. The reviewer answers each area
in its review summary with a clear conclusion, or says it could not verify it
and why. It does not change the reviewer's rules, how it decides the verdict, or
any later review. A focused request never reuses a review that was not given the
focus; pass `--rerun` for a commit that already has a review.

A head that is already being reviewed, or already has a review, is not reviewed
again: the command exits 1 with `REVIEW_ALREADY_RUNNING` or
`REVIEW_HEAD_ALREADY_REVIEWED` and says what to do. Push new commits, or pass
`--rerun`. The trigger re-reads the PR from the provider first; if you
just pushed and it still says already reviewed, wait a few seconds and retry. The same reviewer agent never runs twice on one head at the same time.

By default the command turns on the worker session's review auto-inject. The
reviewer posts an inline GitHub comment for each change it requires, and AO
forwards those comments to the worker like any other review comments. For reviews requested by a worker or orchestrator, Orchestrator sends the final verdict to the requesting session when review feedback delivery is enabled. Trigger failures appear in the command result. Human-triggered and scheduled reviews are available in the UI and through `ao review ls`. For a posted GitHub review, the notice waits up to three minutes for Orchestrator to observe the review. It includes the review link and observed inline-comment count, or says the count is unknown if the wait expires. Inline findings go to the worker that owns the PR. When Orchestrator's own post to GitHub failed or its result is unknown, the notice says so and carries the inline comments and review text instead.

**Examples:**

```bash
# Inside a worker: request the review of this session's PR that the user asked for
ao review trigger --pr https://github.com/acme/app/pull/7 --agent codex
```

```bash
# Orchestrator: review a worker's PR with a specific reviewer
ao review trigger mer-3 --agent codex --model gpt-5.5
```

```bash
# Orchestrator: review one of a worker's PRs, only for one concern
ao review trigger mer-3 --pr https://github.com/acme/app/pull/7 \
  --agent codex --model gpt-6.3-astra \
  --instructions "Only the recovery and permission logic, and restart behavior"
```

```bash
# Add a second opinion on the same commit while the first reviewer runs
ao review trigger --agent claude-code --rerun
```
