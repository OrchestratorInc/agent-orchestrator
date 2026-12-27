---
name: pre-pr-check
description: Find the mistakes reviewers keep reporting before they see the PR. Use when planning a change that touches several files, before marking any PR ready for review, and before pushing fixes for review comments.
---

# Pre-PR check

Half of the review comments on a month of large PRs came from five mistakes:
a failure treated as "empty", a second path that was missed, a late reply, an
incomplete cache key, and a restart half way through. The normal path worked.
So don't re-check the normal path here. Try to break the change.

Pick the part you need:

- **Planning:** step 1, before writing code.
- **Before "ready for review":** steps 1 to 5, while the PR is a draft.
- **After review comments:** "Answering a review" at the end.

## 1. Map every path

Read the whole diff: `git fetch origin main && git diff origin/main...HEAD`.
If `main` already changed the same code, rebase and re-plan first.

For each field, setting, state or function whose behavior changes, search for
every reader and writer. List them. Then go through the paths below. Give a
location for each one that applies, and cover the rest in one line:

create · resume · restore · switch agent · switch account · side chat · steer
or queued message · unattended start · default from Settings or project · CLI ·
desktop · mobile · local and cloud · data saved by an older version · login
replaced in place · old and new server versions running together

## 2. Break it

Answer these for each changed read, write, request and background job.

1. **Failure.** What happens when it fails, times out, is still loading, or
   returns a shape you don't expect? Loading, failed, empty and has-data must be
   different results. Keep the last good value and allow a retry. A missing
   number is not zero, and an unread list is not an empty list. A partial answer
   must not erase what it doesn't mention, but a complete, empty answer must
   clear the old data. Never delete the old value before the new one is accepted.
2. **Late reply.** After every `await`, callback or unlock, what if the user has
   switched session, project, account or host, closed the view, or started a
   newer request? In SQL, what if two first writes arrive together?
   `FOR UPDATE` cannot lock a row that does not exist: lock the parent row or use
   a unique index.
3. **Key.** Does each cache key, fingerprint and dedupe key hold every input of
   the answer? Cloud data needs the control-plane URL and the user.
4. **Restart.** What if the process stops between two steps? Is work lost,
   repeated or stuck? Use one transaction, or save the intent first.
5. **Limits.** Where are the timeout, the size limit, the page limit and the
   clean-up? Does "all pages" report when it stopped early? Does cancelling
   really stop it?

## 3. Check what this diff touches

| It touches | Check |
| --- | --- |
| Permissions, credentials, sharing | Access is checked again when the work runs, not only when it was requested. A restriction the agent can't enforce is refused, not ignored. A changed address needs the key again. Paths match exactly |
| API or contract | Merge order is contract, server, client. Missing, `null` and conflicting fields are defined. An older client and an older server still work. A feature is offered only when the whole path works |
| An outside CLI or service | You ran the real one: first turn, second turn, resume, stop, signed out. Record its version |
| Paths, processes, environment | Windows works. An empty variable differs from an unset one. Tests use `t.TempDir()`, build JSON with a marshaller, and clear variables they read |
| Tests | Each new test fails without the fix, and passes alone |
| Text, help, docs | They describe the final behavior, in every language file |

## 4. Fix the kind, not the line

For each problem you find, search the rest of the diff for the same mistake and
fix them together. Then read the new diff again: fixes add their own mistakes.
If a second round finds more of the same kind, the design is the problem. Stop
patching and rethink that part.

If you can start a subagent, give a fresh one the diff and this file and ask it
to break the change. Don't tell it what you already checked.

## 5. Check the PR itself

- One change only. Move unrelated fixes to their own PR.
- It builds together with any open PR it depends on or that changes the same code.
- No leftover code comments, and no helper used only once.
- The description matches the final diff.

## Report

List each problem that is still broken first, most serious first, with its
location and what triggers it. Then add this table. Never write "done" or "looks
good" without a location.

| Check | Result | Where |
| --- | --- | --- |
| Failure: settings read | Fixed: kept the last saved value | `path/file.go:120` |
| Late reply: save | **Broken:** an older save can overwrite a newer one | `path/store.go:48` |
| Mobile | Does not apply: no mobile screen reads this field | searched `fieldName` |
| Resume | **Not checked:** needs a signed-in CLI | |

Mark something as a problem only if you can name the input or the order of
events that breaks it. If anything is broken or not checked, say so first and
keep the PR a draft unless the user accepts the gap. Follow the repository's own
rules on which tests to run.

## Answering a review

1. Read all open comments first and group them by the mistakes in step 2.
2. Fix each group everywhere in the diff, in one push.
3. Run step 2 on the fixes.
4. Reply to every comment with the commit, or with why nothing changed. Don't
   resolve one without a reply.
