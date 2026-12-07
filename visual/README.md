# Final-head visual fork and rollback proof

Captured 7 December 2026 in one isolated real Electron instance, operated over CDP without taking focus. Media lives only on this orphan-rooted evidence branch, never on either PR branch.

## Exact revisions

- Desktop PR #9087: `ad0794ea25d077fd714972893f192839bfe46108`.
- Cloud PR #9090: `c75a24d471693689c70b2a91b00434adb00e3722` (regenerated client and lifecycle changes).
- Local-only integration used for every numbered PR capture (01–20): `57cb08d500860b530de772c19fdef3e013fa1e71`, containing both heads above. Scratch-only background-window guard changes show/focus calls; no fork/rollback UI or daemon behavior is altered by that guard.
- Main before captures (30–34): `fe3c3658e84b3c5951fe93f57379d01dfe054d3c`, the main commit merged into the tested heads. This is a pinned baseline, not a claim about a later moving main tip.
- Same disposable data, window and 1500×1080 renderer viewport for the Fork comparison. File tabs/panels are separate native views, not reconstructed overlays. Each screenshot below inherits the exact revision stated above.

## Step → image → result

| Step | Image (click to enlarge) | Result |
| --- | --- | --- |
| 1. Claude original: three file-editing turns | ![1. Claude original: three file-editing turns; capture commit 57cb08d500860b530de772c19fdef3e013fa1e71](06-claude-original-three-turns.png) | Alpha → Beta → Gamma; all edits uncommitted. |
| 2. Earlier-turn Fork control on hover | ![2. Earlier-turn Fork control on hover; capture commit 57cb08d500860b530de772c19fdef3e013fa1e71](01-claude-earlier-turn-fork-hover.png) | Native Fork icon and “Fork this session into a new one” tooltip on Alpha. |
| 2a. Fork icon close-up | ![2a. Fork icon close-up; capture commit 57cb08d500860b530de772c19fdef3e013fa1e71](02-claude-fork-control-closeup.png) | Native screenshot clip; no added overlay. |
| 3. Session Fork menu | ![3. Session Fork menu; capture commit 57cb08d500860b530de772c19fdef3e013fa1e71](03-claude-session-fork-menu.png) | Native Session actions → Fork session. Earlier-turn Fork itself acts immediately, with no separate options dialog. |
| 4. New Claude fork in sidebar and conversation | ![4. New Claude fork in sidebar and conversation; capture commit 57cb08d500860b530de772c19fdef3e013fa1e71](04-claude-fork-sidebar-conversation.png) | fork-lab-7 / Fork 3: only Alpha survives; Beta and Gamma are absent. |
| 5. Claude fork files | ![5. Claude fork files; capture commit 57cb08d500860b530de772c19fdef3e013fa1e71](05-claude-fork-native-files.png) | Native state.txt view = CLAUDE_ALPHA. Disk check: modified state.txt + untracked alpha.txt only. |
| 6. Original remains unchanged | ![6. Original remains unchanged; capture commit 57cb08d500860b530de772c19fdef3e013fa1e71](07-claude-original-unchanged-files.png) | Original state.txt = CLAUDE_GAMMA. Before/after files, Git HEAD and status are identical. |
| 7. Codex original: three visible editing turns | ![7. Codex original: three visible editing turns; capture commit 57cb08d500860b530de772c19fdef3e013fa1e71](08-codex-three-editing-turns.png) | Alpha → Delta → Epsilon. Earlier Beta/Gamma were removed during the preceding manual test. |
| 8. Codex earlier-turn Fork control | ![8. Codex earlier-turn Fork control; capture commit 57cb08d500860b530de772c19fdef3e013fa1e71](09-codex-earlier-turn-fork-hover.png) | Native Fork control at Alpha. |
| 9. Codex fork conversation | ![9. Codex fork conversation; capture commit 57cb08d500860b530de772c19fdef3e013fa1e71](10-codex-fork-conversation.png) | fork-lab-8 / Fork 3: Alpha only; source remains Epsilon with unchanged files. |
| 10. Codex fork files | ![10. Codex fork files; capture commit 57cb08d500860b530de772c19fdef3e013fa1e71](11-codex-fork-native-files.png) | Native diff: CODEX_ALPHA and untracked alpha.txt. Captured during cleanup after the test agent/daemon stopped; stopped-controller/fetch banners are cleanup state, not the fork result. |
| 11. Codex rollback preview/confirmation | ![11. Codex rollback preview/confirmation; capture commit 57cb08d500860b530de772c19fdef3e013fa1e71](12-codex-rollback-preview.png) | Rollback at Delta previews deleting delta.txt/epsilon.txt and reverting state.txt. |
| 12. Codex rollback conversation | ![12. Codex rollback conversation; capture commit 57cb08d500860b530de772c19fdef3e013fa1e71](13-codex-after-rollback-conversation.png) | POST 200, turnsDiscarded=2; only Alpha remains. |
| 13. Codex files after rollback | ![13. Codex files after rollback; capture commit 57cb08d500860b530de772c19fdef3e013fa1e71](14-codex-after-rollback-files.png) | CODEX_ALPHA and alpha.txt restored; Delta/Epsilon files absent. Independently checked on disk. |
| 14. Claude rollback refusal | ![14. Claude rollback refusal; capture commit 57cb08d500860b530de772c19fdef3e013fa1e71](15-claude-rollback-refusal.png) | 409 CHAT_ROLLBACK_UNSUPPORTED; original Gamma files unchanged. |
| 15. Main before: same earlier-turn Fork UI | ![15. Main before: same earlier-turn Fork UI; capture commit fe3c3658e84b3c5951fe93f57379d01dfe054d3c](31-main-earlier-turn-fork-hover.png) | Same icon/tooltip and source conversation on main baseline. |
| 16. Main before: same Fork menu | ![16. Main before: same Fork menu; capture commit fe3c3658e84b3c5951fe93f57379d01dfe054d3c](33-main-session-fork-menu.png) | Same native Session actions → Fork session. |
| 17. Main before: same Claude refusal | ![17. Main before: same Claude refusal; capture commit fe3c3658e84b3c5951fe93f57379d01dfe054d3c](34-main-claude-rollback-refusal.png) | Identical 409 code/message, so this limitation is pre-existing. |
| 18. Production Cloud chat in desktop | ![18. Production Cloud chat in desktop; capture commit 57cb08d500860b530de772c19fdef3e013fa1e71](20-cloud-desktop-fork-control-hidden.png) | Sonnet replied CLOUD_VISUAL_OK_283; hovered assistant has zero Fork controls. Cloud fork UI ships in a later PR. |

## Files and conversation checks

- Claude source `fork-lab-1`: `state.txt=CLAUDE_GAMMA`, alpha/beta/gamma untracked. Child `fork-lab-7`: `state.txt=CLAUDE_ALPHA`, alpha untracked, no beta/gamma. [Before](claude-original-before.json), [after](claude-original-after.json), [child](claude-fork-files.json). Source before/after are byte-identical, including Git HEAD/status.
- Codex source `fork-lab-3`: `state.txt=CODEX_EPSILON`, alpha/delta/epsilon untracked. Child `fork-lab-8`: `CODEX_ALPHA`, alpha untracked, no delta/epsilon. [Before](codex-original-before-fork.json), [after fork](codex-original-after-fork.json), [child](codex-fork-files.json). Source before/after are byte-identical.
- Codex rollback: [200 response](codex-rollback-response.json), [disk state](codex-after-rollback-files.json). Conversation and files return to Alpha, before Delta; two exchanges are discarded. Snapshot/fork transfers used uncommitted/untracked changes; nothing was committed or pushed in the fixture.
- Claude rollback: [PR response](claude-rollback-response.json) and [main response](main-claude-rollback-response.json) both 409 `CHAT_ROLLBACK_UNSUPPORTED`, same message. [Files after refusal](claude-after-rollback-refusal-files.json) unchanged. This is a tested limitation, not a successful Claude rollback.

## Cloud contract-only check

**Cloud fork UI ships in a later PR.** The production Sonnet session started (201), connected and answered `CLOUD_VISUAL_OK_283`; session GET with `X-AO-Client-Features: session-fork,session-rollback` returned 200 with a connected/running worker and no startup error. Desktop assistant hover had zero Fork controls. Using its real completed turn:

| Request | Result |
| --- | --- |
| GET fork-options | 404 |
| POST forks | 404 |
| GET turns/{completedTurn}/rollback | 404 |
| POST turns/{completedTurn}/rollback | 404 |

[Actual probe responses and cleanup](cloud-probes-and-cleanup.json). Session archived: DELETE 202, desiredState=deleted, isTerminated=true. No Cloud fork/rollback end-to-end claim, deployment, feature flag change or credential connection. Only the trivial reply was requested.

## Bounds and cleanup

This is focused manual verification, not an exhaustive UI fuzz run or a proof of all Git histories/providers. The earlier evidence directory at this branch root retains the discarded-turn refusal and the first round of targeted test results. Current source unit tests separately cover bundle alias/ref replacement and Git environment isolation. Main comparison here covers the same Fork controls and the Claude rollback refusal; it does not rerun every operation on every main revision.

All test agents, the isolated daemon, Electron and Forge were stopped; daemon port 3583 and CDP port 9283 were verified free. AO app data remained under ~/.ao/dev/run-ao-283-lab. No screenshots, local data or credentials were committed to PR branches.
