# Desktop releases

Releases are not made from this repository. A private one, `OrchestratorInc/ao-releases`, builds, signs and publishes them. We call it the conductor.

This repository provides the source and unsigned builds. It has no signing keys.

## Hard rule: exactly one publisher

Only the conductor publishes, on every channel.

- Don't create release tags, run `npm run publish`, start a publishing workflow, or edit a release that exists.
- If the conductor is down or a release is half finished, stop. Recover it with the conductor's own runbook.
- Never publish from a second place to get around a problem. Two publishers can ship different files under one version.

## How a release is made

The conductor:

1. picks a commit here and records its full SHA and the version;
2. runs `.github/workflows/build-artifacts.yml` here with exactly those;
3. downloads the unsigned files and `digests.json`, and checks each file against its digest;
4. signs, notarizes and packages them, and makes the update feeds;
5. uploads everything as a draft;
6. downloads the draft and checks it again;
7. publishes it all at once;
8. updates Homebrew, if the channel needs it.

It stops if any digest, signature, notarization, feed or file is not what it expected. A failed run is resumed or replaced from the conductor.

## What this repository builds

`build-artifacts.yml` takes a commit and a version, and can be started by hand. It builds the five desktop targets and the Linux arm64 host package (`ao-host-linux-arm64.tar.gz`, from `linux-arm64-host.yml`). It uploads them unsigned, with their SHA-256 digests. It can only read the repository, has no signing secrets, and never touches releases.

- **Windows signing:** the installer maker (`frontend/makers/maker-nsis.ts`) signs only when it finds signing credentials, so builds here stay unsigned.
- **Windows on Arm:** Electron, the daemon and the Node tools are native. `agent-browser` has no native version (0.45.0 ships only `win32-x64`), so the installer includes the x64 one, which Windows 11 runs under emulation. Test browser automation on real hardware before calling it supported.
- `frontend/package.json` may get a version stamp during a build. Changing the version here doesn't start a release.

## Channels

| Channel | What it is | What it updates |
| --- | --- | --- |
| Stable | A deliberate release, after every check passes | The stable feeds and Homebrew |
| Nightly | Scheduled builds, marked as prereleases | Only the nightly feeds |
| Preview | A build of one candidate or change, on its own channel | Nothing else |

The conductor decides versions, channel names, how long builds are kept, and what gets promoted.

## macOS files

- **Every stable release has a DMG and a ZIP.** The DMG is for installing the first time. The ZIP and `latest-mac.yml` have to stay available forever, because the updater can't install from a DMG. Nightly and preview builds have no DMG.
- **The DMG is named `Orchestrator-darwin-<arch>.dmg`** since OrchestratorInc/ao-releases#50. The conductor rejects the old `agent-orchestrator-darwin-<arch>.dmg`.
- **Updates always download the full ZIP.** Partial updates are turned off. [The v2 design](mac-differential-v2.md) exists but isn't active. Never publish a `.zip.blockmap` file or put `blockMapSize` in a macOS feed: old versions of the app would find it and try to use it.

### Check a macOS file

```bash
frontend/scripts/verify-mac-artifact.sh <artifact>
```

It checks the signature, Gatekeeper and notarization. Always use it. Plain `unzip` breaks the signature and looks like a real failure. This is for diagnosis, and the conductor's own checks decide what ships.

## After a stable release

`release-latest-guard.yml` fails if a file linked from `README.md`, `translations/` or the manual's download menu is missing. It doesn't check the Grok setup skill, orchestrator.inc or other pages of the manual.

## Related

- [Local logs](local-logs.md): find out why an update or the app failed on someone's computer.
- [Repair installer for macOS](mac-repair-installer.md): for Macs that can't update. Not available to users yet.
- [Partial macOS updates, v2](mac-differential-v2.md): the exact contract for a feature that isn't turned on.
