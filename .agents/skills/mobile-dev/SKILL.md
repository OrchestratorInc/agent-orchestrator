---
name: mobile-dev
description: Builds, tests and records changes to the Expo iOS/Android phone app, then shows the person before any pull request. Use from the start of any task that changes, fixes, investigates or debugs what someone sees or feels on a phone, such as screens, wording, labels, notifications, gestures, crashes or slowness. Covers edits under packages/mobile, shared packages or daemon routes the phone uses, and running the app on a simulator, emulator or connected phone.
compatibility: Scripts need bash on macOS or Linux, with git, Node 24, Go, curl, perl and ffmpeg. iOS needs a Mac with Xcode; Android needs the Android SDK and a JDK. Device steps use Orchestrator's ao device; without it, see references/without-orchestrator.md.
---

# Mobile development

If a person could see or feel the difference: build it locally, prove it on iOS and Android with demo data, show them, and open the pull request only after they say yes.

Scripts are in this folder. Run them with `bash`, from anywhere in the checkout; each prints its usage with `help`. Set `S="$(git rev-parse --show-toplevel)/.agents/skills/mobile-dev/scripts"`, and `R` to the git remote for `OrchestratorInc/agent-orchestrator` (find it with `git remote -v`).

## First: can anyone see or feel it?

- **Yes, or not sure:** follow the whole flow below. This includes timing, scrolling, haptics, errors and wording.
- **No**, such as a refactor with the same output or a test: skip devices, captures and the stop. Prove the output is the same with tests, then open the pull request with `No user-visible change`.
- **No, but it could break something at runtime**, such as startup, networking, storage or a dependency: run the affected flows on both platforms, without captures or the stop.

## The flow

1. **Agree on the change.** For a bug, reproduce it and find the root cause first. For UI, read `DESIGN.md`, `packages/mobile/lib/tokens.ts` and nearby screens; each platform should feel native. If the request conflicts with `DESIGN.md` or an existing rule in the code, tell the person before building.
2. **Pick devices** (next section).
3. **Start the demo lab:** `bash "$S"/lab.sh start`, then add chats with `lab.sh chat`. After installing a build, pair it with `lab.sh connect ios|android <agent-device command>`.
4. **Capture "before"** from the merge base.
5. **Build the change and test it.** Go through the feature, then the cases that fit from [edge-cases.md](references/edge-cases.md). Run `npm run typecheck` and `npm test` in `packages/mobile`.
6. **Capture "after"** with the same chat, screen and theme.
7. **Stop and show it.** See "The stop" below.
8. **Open the pull request** after the yes.
9. **Clean up:** `lab.sh stop`, and `ao device close --shutdown` for each platform.

## Pick devices

Run `ao device status`. Test one iOS and one Android device, taking the first that exists in each column:

| | iOS | Android |
| --- | --- | --- |
| 1 | Simulator: `ao device open --platform ios --own --model "iPhone 17 Pro"` | Emulator: `ao device open --platform android --own` |
| 2 | A connected phone that `ao device status` lists | Same |
| 3 | A connected phone that isn't listed: the person tests by hand | Same |

- A platform shows `unavailable`, so nothing is installed for it: read [connected-phones.md](references/connected-phones.md) and offer the person their own phone first, with its steps. A phone replaces the simulator or emulator, not the build tools: Android still needs the Android SDK and a JDK, an iPhone still needs Xcode. Offer a simulator or emulator as the other choice, say what each choice downloads, and install nothing until they answer.
- `DEVICES_DISABLED`: first ask the person to open this session's **Device tab** and press **Set up tools**. They can then watch and tap the same device you use.
- No `ao` command: follow [without-orchestrator.md](references/without-orchestrator.md).
- Nothing for one platform: carry on with the other and write "Not tested on <platform>" in the pull request. iOS builds need a Mac.
- Nothing for either: keep working on the code and tests, tell the person you can't show them the change, and wait. Open a pull request without captures only if they choose that after being told.
- While you wait for a device, carry on with the code. Reproduce the bug and capture "before" once one is ready.
- A person's own phone is theirs: install, open or record on it only after they say so for this task.

Tell the person once that they can follow along in the Device tab.

## While editing

Use a debug app with your own dev server, so changes show up in seconds. From `packages/mobile`:

```bash
ao device install --platform ios                                # reuses the debug app another session built
npx expo start --localhost --port 8090                          # a free port of your own, left running
ao device launch aoagents.ao --platform ios --dev-server 8090   # Android: aoagents.dev
```

`NO_SAVED_BUILD` means nobody has built this native code yet. Run `bash "$S"/swap-build.sh debug ios` (or `android`; 3 to 12 min) right after that answer, then `ao device install` with the path it prints, which saves it for the project's other sessions. To pair it on Android, put `AO_MOBILE_APP=aoagents.dev` before `lab.sh connect`.

## Proof for each kind of change

| Change | Before and after, on both platforms |
| --- | --- |
| Look or text | Screenshots |
| Flow, gesture, animation, keyboard, timing | Video |

```bash
bash "$S"/swap-build.sh native ios                                # once per native version, 3 to 12 min
bash "$S"/swap-build.sh js ios "$(git merge-base HEAD $R/main)" /tmp/before.app
bash "$S"/swap-build.sh js ios . /tmp/after.app
ao device install /tmp/before.app --platform ios
bash "$S"/lab.sh connect ios <agent-device command>
bash "$S"/record.sh start ios <device id> /tmp/before-ios.mp4
bash "$S"/lab.sh open <agent-device command> "Plan the week"      # then tap through the flow
bash "$S"/record.sh stop /tmp/before-ios.mp4
bash "$S"/pr-media.sh pair /tmp/before-ios.mp4 /tmp/after-ios.mp4 /tmp/ios.mp4
```

Android is the same with `android` and `.apk`. Record these release builds, not the debug app, which stutters. Installing "after" over "before" keeps the pairing. If the native code changed, build each side natively: `swap-build.sh help` has the steps.

On Android the swap leaves images and fonts out. If the change adds or replaces one, run `native android` on each commit instead, with `AO_MOBILE_BUILDS` set to a new folder for each so no saved build is reused.

Watch every recording yourself before showing it. Look at frames, not only the final screen. For something small or quick, cut and zoom each side to the same moment with `pr-media.sh clip` before pairing them, and show a slowed copy with `pr-media.sh slow`.

## The stop

When the captures are ready, post them in the chat (`ao media <file>`, or the file paths) and end your turn with:

- **What to look at:** one line for each video or screenshot.
- **Tested:** the flows and edge cases, by platform.
- **Not tested:** what you skipped, and why.
- **Try it yourself:** the device is ready in the Device tab. Offer to put it on their phone, with a short checklist.
- **The question:** "Does this look right, or should anything change?"

Local commits are fine. Nothing is pushed, uploaded or opened, drafts included, until they answer about these captures. A request such as "take it all the way to a PR" sets the goal; it isn't an answer about a look they haven't seen yet. If they ask for a change, make it, capture it again and stop again.

If nobody is there to answer, such as an automation or a scheduled run, the stop still holds: report that you are blocked, attach the captures, and leave the branch local.

## The pull request

Follow `.agents/skills/pr-description/SKILL.md`, and also include:

- Before / After rows for iOS and Android. Upload with `pr-media.sh publish --approved <name> <files>`: images and GIFs go in the table, with a link to the full video below it.
- The devices and OS versions used, and what wasn't tested.
- Whether it can ship over the air. If `npx expo-updates runtimeversion:resolve --platform ios` (and `android`) differs from the merge base, it needs a store build.

Merging, over-the-air updates and store releases are separate decisions for the person.

## Demo data only

This repository is public. Record only the lab: no real project names, chats, account names, faces or notifications. Never pair a test build with the Orchestrator you are running in, whatever the README's pairing steps say.

While the lab runs, anyone on the same network who has its password can reach it, and it uses the person's signed-in agent. Tell them once, and run `lab.sh stop` as soon as the work is done.

When something behaves oddly, check [traps.md](references/traps.md) before debugging.
