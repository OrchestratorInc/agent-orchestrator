# ao scan

Look for work a project needs. A scan only reads: it changes nothing on GitHub or
in a checkout. Only for Orchestrator V2.

**Is any package vulnerable or out of date for security? Run `ao scan deps`.** It
replaces `npm audit`, `pnpm audit`, `yarn audit`, `pip-audit`, `govulncheck` and the
like, which your shell refuses in Cloud. Do not answer from an old CI log.

## Syntax

```text
ao scan prs  [--record] [--orchestrator <id>] [--json]
ao scan ci   [--record] [--orchestrator <id>] [--json]
ao scan deps [--record] [--orchestrator <id>] [--json]
```

It prints the findings, the worst first. With `--record` they also go to the
project's inbox ([finding.md](finding.md)), and recorded ones that the scan no
longer sees are closed. Without it nothing is kept, and the list does not say what
the user already turned down. Start with it, not with `gh`, when you look a
repository over.

## Can you trust the list?

- `This list is NOT complete` comes with what was not read, such as a repository
  the account cannot see. Say that to the user; never call such a result all
  clear. A pull request whose checks could not be read is never called ready to
  merge.
- An error means nothing was scanned. Signed out of GitHub: ask the user to run
  `gh auth login`. Over GitHub's limit: the error says when it works again.
- `Left out` names what a scan is not for, such as an archived repository.
- `Read` says how much of a busy repository the list is about. Say it with the
  numbers: "in the 200 newest runs", not "always".

## `ao scan prs`

The user's own open pull requests in the project's GitHub repositories. Each one
is one finding with all its reasons:

| Kind | Severity | When |
|---|---|---|
| `pr.ready_to_merge` | high | Approved, checks green, nothing blocks the merge, not merged |
| `pr.comments_unanswered` | high, medium when only bots wait | Open review comments on current code whose last word is not the user's |
| `pr.checks_failing` | medium | The latest run of a check failed |
| `pr.conflict` | medium | It cannot be merged without resolving a conflict |
| `pr.inactive` | low | Nothing happened for 14 days |
| `branch.merged` | low | One per repository: branches still on GitHub whose pull request was merged, with nothing new on them |

A draft is always low and never ready to merge. One in a merge queue is left out.
Up to 500 of the user's open pull requests are read, and branches of the 300
most recently updated merged ones.

When the report starts with `No GitHub account is linked`, AO can only read as its
GitHub App. It then lists everyone's open pull requests in the project's
repositories, with the same limits, and each finding says who opened it. Pull
requests of other bots are only counted. Those by `AO's GitHub App` come from the
project's own AO sessions. Ask the user whether another one is theirs before you
offer work on it, and tell them once how to link their account.

Merging, closing and deleting branches stay the user's decision: offer it, and act
only on a yes.

## `ao scan ci`

What the project's GitHub Actions runs cost it. Per repository it reads the runs
of the last 30 days, at most the newest 200 of pull requests, 100 of pushes and 100
of merge queues, and reports at most 5 findings: those that hold up the most pull
requests and take the most minutes.

| Kind | Severity | When |
|---|---|---|
| `ci.flaky` | medium | A job failed and passed on the same commit, on at least 2 commits. The link is the newest such failure |
| `ci.broken` | medium | A job failed every time, in at least 5 pull requests or commits of the default branch |
| `ci.slow` | low | Most pull requests wait for this job, for 10 minutes or more in all, and a faster one would save at least 5 |
| `ci.double_runs` | low | A push and its pull request run the same workflow |
| `ci.outdated_runs` | low | Runs go on after a newer commit in their pull request |
| `ci.cancelled_runs` | low | Minutes that went to cancelled runs |

The last three are one finding per workflow, and each needs an hour and a tenth of
the workflow's time. The variants of a matrix are one job, and so one finding.
More than 3 jobs of a workflow that fail together have one cause, and are one
finding about the workflow.

- A run that a newer commit replaced says nothing about a check, and its minutes are
  the price of pushing often, not a fault.
- `last on` is when a flaky check last showed it. Long ago, with many passes since, it may be
  fixed already: look before you offer a worker.
- Read the log behind the link before you call a check flaky to the user: one that
  looks at something besides the code, such as a pull request's title or an
  outside service, can pass on a rerun for that reason.
- Run minutes are how long jobs ran. They are not what GitHub bills, which depends
  on the plan and the machine. Never turn them into money.
- A repository checked by another system is left out, with the name of that system.
- Rerunning, changing or removing a check is the user's decision: offer it.

## `ao scan deps`

Dependencies with known vulnerabilities, in the project's GitHub repositories.
One package is one finding per repository, however many files and advisories:

| Kind | Severity | When |
|---|---|---|
| `dependency.malware` | critical | The package itself is malicious |
| `dependency.critical` | critical | It has a critical vulnerability, or one that is likely to be exploited |
| `dependency.high` | high | The worst one is high |
| `dependency.less_urgent` | medium, low | One per repository: the packages with nothing worse, and what they need to go to |

- "Likely to be exploited" is an EPSS of 50% or more: more likely than not within
  30 days.
- The order is: malware, likely to be exploited, severity, run time before
  development, a fix exists, direct before brought in by another package.
- `Next` has the smallest version without any of the known vulnerabilities, for
  each version in use. It says so when no fix exists yet.
- The scan never knows whether the vulnerable code is called. Do not tell the user
  that a vulnerability does not matter because of that.

### Where it looks

For each repository it uses the first of these that GitHub gives:

1. The open Dependabot alerts, up to 1000. Alerts that a person or a rule dismissed on
   GitHub stay out.
2. GitHub's own list of the packages on the default branch, compared with GitHub's
   public advisories. The finding cannot say in which file a package is.
3. The lock files on the default branch, compared with the same advisories: npm, pnpm,
   Yarn, Go, `requirements*.txt` with exact versions, Poetry, uv, Pipenv, Cargo, Bundler
   and Composer. At most 20 per repository, the nearest to the root first.

2 and 3 also find what was dismissed on GitHub. When a finding says that it is not known
whether a package is for development only, find that out in the repository before you
call it urgent. The alerts are the best source: an administrator can switch them on for
free, under Advanced Security in the repository's settings.

`0 findings` counts only for what was checked. What to do about the usual gaps:

- `cannot read files of these kinds`, or not the files of a repository at all: offer the
  link to switch the dependency graph on.
- `have no lock file` or `name no exact versions`: offer a worker that adds a lock file.
- A list or file is too large, or too many files: only the alerts can cover all of it.
- `One scan can check only` some of the packages: the alerts cover all of them at once.
- `This scan checked only` some, because of a limit of GitHub or the time: scan again
  after the time it names.
- `Not clear whether` a vulnerable version is used: no exact version is given, as for a
  GitHub Action used by its commit. Look it up in the repository.
- Not on GitHub: offer a worker that runs the audit of the package manager, such as
  `npm audit`, `pip-audit` or `govulncheck`, and reports only what is urgent.

### Fixing

Propose one worker for one finding, or one for all the less urgent ones. Have it run
the tests, since a new major version can break things. Have it check that the registry
does not mark the new version as withdrawn or deprecated, and take the next one up if
it does: the advisories do not say so. When Dependabot has already opened a pull
request, start from that. Tell the user about malware at once.
