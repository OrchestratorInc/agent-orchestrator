# ao scan

Look for work a project needs. A scan only reads: it changes nothing on GitHub or
in a checkout. Only for Orchestrator V2.

## Syntax

```text
ao scan prs  [--record] [--orchestrator <id>] [--json]
ao scan deps [--record] [--orchestrator <id>] [--json]
```

It prints the findings, the worst first. With `--record` they also go to the
project's inbox ([finding.md](finding.md)), and recorded ones that the scan no
longer sees are closed. Without it nothing is kept.

## Can you trust the list?

- `This list is NOT complete` comes with what was not read, such as a repository
  the account cannot see. Say that to the user; never call such a result all
  clear. A pull request whose checks could not be read is never called ready to
  merge.
- An error means nothing was scanned. Signed out of GitHub: ask the user to run
  `gh auth login`. Over GitHub's limit: the error says when it works again.
- `Left out` names repositories a scan is not for: archived, or not on GitHub.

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

Merging, closing and deleting branches stay the user's decision: offer it, and act
only on a yes.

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

It reads the open Dependabot alerts, up to 1000 per repository. Alerts that a person
or a rule dismissed on GitHub stay out. When the alerts are off, or the GitHub
account may not see them, it compares GitHub's list of the packages on the default
branch with GitHub's public advisories. That finds the same vulnerabilities, and also
the dismissed ones, but the finding cannot say in which file a package is or whether
it is for development only. Find that out in the repository before you call one
urgent. An administrator can switch the alerts on for free, under Advanced Security in
the repository's settings.

`0 findings` counts only for what was checked. What to do about the usual gaps:

- No list of the packages either: offer the link to switch the dependency graph on.
- The list of packages is too large: only the alerts can cover that repository.
- `One scan could check only` some of the packages: each scan reaches others, so
  scheduled ones cover more over time. The alerts cover all of them at once.
- `Not clear whether` a vulnerable version is used: the list gives no version, as for
  a GitHub Action used by its commit. Look it up in the repository.
- Not on GitHub: offer a worker that runs the audit of the package manager, such as
  `npm audit`, `pip-audit` or `govulncheck`, and reports only what is urgent.

### Fixing

Propose one worker for one finding, or one for all the less urgent ones. Have it run
the tests, since a new major version can break things. When Dependabot has already
opened a pull request, start from that. Tell the user about malware at once.
