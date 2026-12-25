# ao scan

Look for work a project needs. A scan only reads: it changes nothing on GitHub or
in a checkout. Only for Orchestrator V2.

## Syntax

```text
ao scan prs [--record] [--orchestrator <id>] [--json]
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

When the report starts with `No GitHub account is linked`, AO can only read as its
GitHub App. It then lists everyone's open pull requests in the project's
repositories, with the same limits, and each finding says who opened it. Pull
requests of other bots are only counted. Those by `AO's GitHub App` come from the
project's own AO sessions. Ask the user whether another one is theirs before you
offer work on it, and tell them once how to link their account.

Merging, closing and deleting branches stay the user's decision: offer it, and act
only on a yes.
