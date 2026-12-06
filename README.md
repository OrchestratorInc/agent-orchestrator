# Manual fork and rollback evidence — PRs #9087 / #9090

Captured 6 December 2026 (Asia/Calcutta). macOS, Claude Code 2.1.311, Codex CLI 0.160.1.

One isolated Electron instance was built from #9087 `bbc2c2a8c6`, with #9090 `b834dbc0c7` merged locally (integration commit `8a3883410d`). Daemon port 3583, CDP 9283; disposable data under `~/.ao/dev/run-ao-283-lab`. Only the scratch checkout's window show/focus calls were guarded to prevent taking the user's focus. No fork/rollback logic was modified for testing. The integration and focus guard are not published on either PR.

Screenshots show the real Electron renderer. Blue-bordered panels are explicitly labeled CDP evidence overlays displaying independently read Git/file state or actual authenticated API responses, not product UI. No secrets or unrelated workspace contents are included.

## Local results

| Check | Result | Evidence |
| --- | --- | --- |
| Claude: three uncommitted file-editing turns | Alpha, Beta, Gamma completed | [Before fork](claude-02-three-turns.png) |
| Claude: fork the first turn | Only Alpha conversation and files; untracked alpha.txt retained; original Gamma files, Git HEAD and dirty status unchanged | [Conversation](claude-03-earlier-fork.png), [disk checks](claude-04-fork-files.png), [raw state](claude-fork-files.json) |
| Claude: roll back the second turn | Preview correctly lists beta.txt/gamma.txt removal and state.txt reversion; execution refuses CHAT_ROLLBACK_UNSUPPORTED, leaving source unchanged | [Preview](claude-05-rollback-preview.png), [refusal](claude-06-rollback-refused.png) |
| Main comparison for Claude refusal | Main `a619fee560` built separately and its daemon resumed the same throwaway native Claude session: same CHAT_ROLLBACK_UNSUPPORTED code and message | [Main response](main-claude-rollback-refusal.json) |
| Codex: three uncommitted file-editing turns | Alpha, Beta, Gamma completed | [Before rollback](codex-03-three-turns.png) |
| Codex: roll back the second turn | Two exchanges discarded; files restored to Alpha; beta.txt and gamma.txt removed | [Preview](codex-05-rollback-preview.png), [result](codex-06-rollback-result.png) |
| Codex: fork an earlier turn | After a later Delta editing turn, forked original Alpha. Child has only Alpha history/files and uncommitted alpha.txt; source retains Delta, same HEAD and dirty state | [Conversation](codex-07-earlier-fork-verified.png), [disk checks](codex-08-fork-files.png), [raw state](codex-fork-files.json) |
| Codex: repeat rollback of a discarded turn | CHAT_PROVIDER_REFUSED: turn is not in provider history | [Response](codex-discarded-turn-refusal.json) |

An additional attempt to fork an older imported turn in a latest-turn Codex fork was refused with FORK_TURN_FILES_MISSING. That extra fork-of-fork case is not included in the passing earlier-turn test above and was not runtime-compared with main. The first automated Codex Fork click selected the latest turn before older controls loaded; the successful earlier-turn test explicitly checked the settled controls and actual POST turnId.

## Production Cloud results

A disposable Claude Cloud standalone session was created with HTTP 201, connected to its worker, and completed `AO_CLOUD_CLIENT_OK_283`. The saved, validated Claude account was used; Codex creation first returned agent_provider_required because no Codex Cloud credential was configured.

- [Real completed Cloud chat](cloud-01-live-reply.png)
- [API evidence with live reply](cloud-02-api-probes.png)
- [Actual Cloud client requests](cloud-client-requests.json): the checkout's CloudClient source was transpiled in memory and used the app's authenticated main-process proxy; getSession/listSessions returned 200 with `X-AO-Client-Features: session-fork,session-rollback`.
- [Actual feature-off responses](cloud-route-responses.json): GET fork-options, POST forks, GET rollback preview and POST rollback all returned 404. Rollback used the real completed turn ID. The offering omitted session-fork/session-rollback.

Cloud fork/rollback is not served and was not tested end to end. No staging deployment or feature flag was changed. The test Cloud session was archived with HTTP 202 (`isTerminated: true`, desiredState deleted).

## Verification bounds and cleanup

Local build, vet and public-boundary checks passed. Targeted fork/snapshot/service/provider tests passed except the macOS embedded-repository snapshot test, reproduced on unchanged main. The focused lifecycle Vitest file passed 24/24 using existing dependencies and a temporary Node-only config. Full selected CI lanes and ci-ok passed on both PR heads; full suites were not run locally under the agreed resource limit. No new tests were kept in this follow-up. No additional formal model or UI fuzz run was performed for this package extraction/contract merge; evidence covers the listed scenarios only.

All five local test agents exited. Electron, its daemon and the temporary main baseline daemon stopped; daemon/CDP ports were verified closed before releasing the slot. No Docker was used. Media lives only on this orphan evidence branch, not either implementation branch.
