---
name: mobile-live-testing
description: Verify Orchestrator mobile changes on real Android and iOS devices, including native Release comparisons, attachment and preview regressions, profiling and portable evidence. Use for hands-on mobile QA and physical-device setup. Skip for ordinary unit tests and desktop previews.
---

# Mobile live testing

Start from the repository root. Read [mobile rules](../../../packages/mobile/AGENTS.md) and the relevant [build instructions](../../../packages/mobile/README.md). Use the user's requested devices and revision. A simulator result cannot close a physical-device gap.

## Establish access before compiling

Run `python3 test/mobile-live/doctor.py` on macOS, or add `--platform android` on Linux. Both text and `--json` output contain device identifiers. Keep them out of shared evidence. Exit status 0 means at least one requested phone responds and is unreserved. Check every requested phone individually. Missing optional tools only matter for steps that need them.

- Check USB authorization on Android. A wireless serial and USB serial may refer to one phone.
- On iPhone check Xcode pairing, Developer Mode and unlock state. The simulator list in the Device panel can omit physical iPhones. Use `xcrun devicectl list devices` for hardware. An idle tunnel alone says little about connectivity. Verify signing against the specific app and team. Run a small XCTest check early when taps are required. Xcode trust does not establish UI automation permission.
- Let the user handle passcodes, login and permission dialogs directly. Never request secrets in chat. Continue independent work during prompts.
- Check available storage where you build. Native archives and intermediate builds can consume several GiB each. Preserve existing worktrees, apps and user data.

Reserve the selected identifier for the **whole foreground scenario** including installation, interactions, recording and restoration. For example, export PLATFORM and ID from local discovery, then run this shell and exit it when finished.

```sh
python3 test/mobile-live/doctor.py --platform "$PLATFORM" --reserve "$ID" -- sh
```

Inside this shell, QA_DEVICE_ID is set and Android also has ANDROID_SERIAL. For automation, replace sh with a foreground script. Use explicit targets on every command. Reservations coordinate cooperating runs for this OS user. They cannot prevent direct device commands, Device panel leases or another human using the phone. Check for conflicts before starting. Never break someone else's lease.

## Select a build

Record the requested and resolved full commits, baseline, device model, OS, signing mode, build type, native modules, application identifier, flags and network conditions. Verify a moving PR head again before reporting. Keep the original PR unchanged during verification. Run code only in a trusted test context.

- For JS iteration use a compatible development client. Confirm the Metro endpoint and active bundle. Expo Go cannot exercise these modules.
- Rebuild native code after changing native sources, dependencies, plugins, patches, native configuration or entitlements. Use matched Release builds for timing. Ensure the installed app loaded the intended embedded JS and no stale OTA. Check the module registers and performs one real operation.
- Prefer isolated test IDs. Inspect existing installations before replacing a test build. Confirm the experiment state on each phone, including Orchestrator V2 when relevant. Verify the required entitlements before claiming Share or push coverage.
- If present, inspect the build helper under test/mobile-live/build and its README for isolated Release packaging. Otherwise follow the mobile README. Avoid adding test hooks to shippable code.

## Check the signed-in app on each phone

Open Settings in the installed test app and check account, connection and experiment state. Reuse the current login when available. If sign-in is required, leave that phone on the sign-in screen, name the test app and device for the user and pause installs there until they finish. Never copy credentials between builds.

Confirm the board populates from the expected machine or Cloud workspace. With permission, open an existing conversation, return to the board and reopen it. Check the relevant content actually renders. Opening a conversation can affect read status. Record only the observed outcome and gaps, keeping private content out of shared evidence. Recheck after restoring the regular test app.

## Design and run

Name the user-visible outcome, prior failure, matched baseline and decisive measurement. Start with one real signed-in smoke path plus a synthetic control. Use disposable content for writes, account changes, deletion and send tests. Keep side effects within the user's authorization. Use a local sink for send payloads unless actual test delivery is in scope. Label instrumented builds and synthetic boundaries.

Consult [scenario recipes](scenarios.md) for the affected surfaces. If available, use the fixtures and evidence helpers under test/mobile-live. Inspect their README and help before choosing flags. Keep generated data outside the checkout. A missing helper should not prevent a direct device check.

## Close out

Restore the normal test app and prior network settings, stop only your processes and remove only test files, helpers and forwards created by this run. Confirm launch, flags and clean git status. Release the reservation. Report outstanding changes if interrupted.

Lead with a recommendation and the evidence that would change it. For each case record pass, fail, partial, blocked or untested. Distinguish observations, hypotheses and gaps. Include exact builds, matched results, raw sample counts, reproduction steps and source references. A local callback proves submission at that boundary only.

When requested, create an offline HTML report with embedded, captioned, sanitized evidence. Decode each image and check a local browser render. Allowlist files for any archive, keep Cloud handoffs below 25 MB and verify the ZIP. Exclude account details, device IDs, tokens, provisioning profiles, private conversations and unrelated picker content. Register requested artifacts without publishing private media.

## Give reviewers visual proof

When publishing an authorized PR, place a short caption and the decisive evidence near the top of its description.

- For behavior changes, pair baseline and candidate screenshots for each changed state on the same device, theme, viewport and fixture. Include the trigger and outcome. Use a short side-by-side recording or GIF for motion. Label still sequences and playback speed, and measure latency from original timestamps.
- For tooling, show representative input and actual output. A diagram can explain the workflow. Include a failure and recovery when that is the point of the change.
- Identify the revisions, device, build and any synthetic or instrumented boundaries. Explain where to look and what remains unverified. Include accessible alt text or a text equivalent.
- Inspect every frame and log for private content. Attach sanitized media directly to the PR, keep raw captures out of Git and verify the published rendering and links. If uploads are unavailable, include a readable comparison inline and disclose the missing media.
