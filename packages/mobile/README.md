# Agent Orchestrator — Mobile

Expo (expo-router) mobile supervisor for Agent Orchestrator. Two native tabs, Workers and
Projects, with Pull Requests, Settings, and Notifications in their headers and a **New task**
button in the tab bar, plus a Chat-first spawn flow, a native conversation surface, the existing live terminal, and a
preview browser. Chat sessions expose durable history,
streaming activity, approvals, provider controls, attachments, voice input, and a plain
worktree-shell escape hatch. It is a **thin client**: it talks to the Orchestrator daemon running on your
computer through the endpoints advertised by the desktop pairing offer. It never runs agents itself.

> **Development builds only — Expo Go is not supported.** The app depends on native modules,
> so it must be compiled onto the device (`npx expo run:ios|run:android`). Expo Go can't load
> it; don't file bugs from it.

- [How the phone reaches your machine](#how-the-phone-reaches-your-machine)
- [Orchestrator Cloud](#orchestrator-cloud)
- [Prerequisites](#prerequisites)
- [Install](#install)
- [Step 1 — Turn on Connect Mobile on the desktop](#step-1--turn-on-connect-mobile-on-the-desktop)
- [Step 2 — Build and install the dev build](#step-2--build-and-install-the-dev-build)
- [Step 3 — Pair the phone](#step-3--pair-the-phone)
- [Everyday dev loop](#everyday-dev-loop)
- [Troubleshooting](#troubleshooting)
- [Project layout](#project-layout)
- [Verify](#verify)

## How the phone reaches your machine

The daemon's primary listener is loopback-only (`127.0.0.1:3001`) and unauthenticated, so a
phone cannot reach it. To let a phone in, the desktop app opens a **second, opt-in LAN
listener** (default port **3011**) bound to `0.0.0.0`, protected by a rotating bearer
password, serving only the app API. It exists only while **Connect Mobile** is switched on
in the desktop app; switching it off closes the socket.

```
phone ──HTTP/WS── 0.0.0.0:3011   (LAN listener, bearer password, opt-in)
                       │
                 same daemon process
                       │
desktop/CLI ───── 127.0.0.1:3001 (loopback, no auth, unchanged)
```

LAN transport is **plaintext HTTP by design** and is for trusted home networks. A raw
Tailscale `100.x` endpoint is plaintext unless its pairing record has `secure: true`; iOS
blocks cleartext requests to `100.64.0.0/10`, so raw Tailscale is not an iOS path. While
secure pairing is active, the offer lists the Tailscale Serve HTTPS name first, marked
`secure: true`; it has not been verified on a real device. Use a managed HTTPS endpoint whose pairing
record is marked `secure: true` for remote access. Background: [`docs/adr/0001-lan-listener-for-mobile.md`](../../docs/adr/0001-lan-listener-for-mobile.md).

## Orchestrator Cloud

Orchestrator Cloud runs agents in hosted sandboxes, with no computer involved. Signed in, it is one more
environment beside the paired machines, labelled "Cloud" with a cloud icon wherever a machine shows its name:

- **Workers** lists cloud workers on the same board, filterable by the Cloud machine chip. Rows open
  the cloud session; pin, rename, archive, restore and resume go to Orchestrator Cloud.
- **Projects** lists cloud projects beside each machine's; their page shows the orchestrator and
  workers like any project's. **New cloud project** (the **+** at the end of the Projects title on iOS, the floating button on
  Android, or the New task project menu) opens a form, a sheet on iOS and a page under the top app bar
  on Android, as manual connect is: a repository the Orchestrator GitHub App can reach, or none.
- **New task**: Cloud is a "Run on" choice after the connected machines. Its projects, connected agents,
  models and effort levels fill the controls, and the approval mode and effort picked are passed to the
  new session. Attachments are not supported for new cloud tasks yet; add files in the session's chat.
- **Settings** lists Orchestrator Cloud in the Machines section while signed in. Its page holds the
  organization, the coding agents and GitHub access.

The phone talks to the control plane directly (`EXPO_PUBLIC_AO_CLOUD_API_BASE_URL`, default
`https://api.aoagents.dev`, routes under `/api/cloud/v1`) with the Orchestrator account token from the existing
sign-in (`lib/account.ts`). That token is never sent to a paired daemon, and a daemon's password is
never sent to Orchestrator Cloud.

| Flow | What the phone does |
| --- | --- |
| Sign in | The account's own sign-in, which also syncs the account's machines: Settings → Account, Sign in on an empty board, or onboarding's Sign in (an account with Cloud goes straight to the board, with no machine needed). The workspace is chosen as the desktop chooses it; a first sign-in creates one. |
| Coding agents | Settings → Orchestrator Cloud. Claude Code: sign in on claude.com and paste back the code, or paste a `claude setup-token` / API key. Codex: ChatGPT device-code sign-in (enter the code on auth.openai.com), an API key, or `auth.json`. Cursor and OpenCode: API keys. Grok: a Grok Build API key, offered only where the control plane lists `grok` in `/me` `chatHarnesses`. AGY: Google sign-in in the browser; as on the desktop, the control plane finishes it (`POST /me/providers/agy/google-sign-in`) with agy's client secret, which only it holds, so builds need none. The agents are the desktop's list (`packages/shared/cloud/agents.ts`): one the desktop adds is listed here, and a credential saved from the desktop serves the phone too. The control plane validates each credential before storing it; nothing is kept on the phone. |
| Sessions | The local chat's own screen parts: glass header, timeline, floating composer (model, effort, approvals, Plan mode for Claude Code, photos and files uploaded with the message where the organization's plan takes attachments), the request card, banners and the "⋯" actions sheet (shell, agent terminal, project, pin, the PR on GitHub, archive or restore). Events stream from the session's event stream, with the chat-events poll behind it. Agent and Shell terminals are the local terminal's parts over single-use terminal tickets on `wss://…/terminal` (protocol 2). Opening a paused session wakes it; reading it keeps it awake. |
| Notifications | One Notifications screen lists machine and Cloud notifications together; Cloud rows carry the cloud icon and open their session. Clearing a Cloud row hides it on the phone and marks it read (the control plane has no delete). Cloud workers waiting on you count toward the Workers badge. When the control plane supports push devices, the phone registers its Expo token with `PUT /me/push-devices/{installId}`; an older control plane answers 404 and the app keeps to the list. Push follows the phone's own settings (Settings › Notifications in the app, and the system's notification settings), not a desktop's: the desktop's Settings › Notifications switches, kinds and machines are that computer's alone, by design. The phone's Settings › Notifications has a switch per paired machine and for Orchestrator Cloud, and one per kind a machine sends, with the desktop's kind ids (`packages/shared/notifications/kinds.ts`). The phone sends each machine its part with every push registration (`notifications` on `POST /api/v1/push/devices`), and the machine leaves out what is muted. Muting Orchestrator Cloud removes the phone's Cloud push device; its kinds aren't muted one by one, because Cloud's push sender is the control plane's. Only the account's mention switches, kept by the control plane, apply to the phone too. |

The code lives in `lib/cloud/` (client, state, row mapping, board actions, chat projection, event
stream, attachments, terminal, sign-ins, notification feed), `app/cloud/` (new project, shell) and
`app/settings/cloud/` (the Orchestrator Cloud page and each coding agent's page).

## Forgetting a machine

Forgetting a machine removes its local pairing without waiting for network requests.
For identified machines, the phone first persists a remote-unpair cleanup job in
SecureStore. The daemon removes the phone's push registration when that job succeeds;
failed jobs are retried on launch, foregrounding, and every 30 seconds while the app is
active, even after the last machine is removed. Each retry checks the daemon's identity
before sending the saved credential. Credentials retained solely for cleanup are erased
after success, or when an old job is superseded by a deliberate re-pair.

An unreachable daemon can still send OS notifications until the phone reaches it and
remote cleanup succeeds. Already-sent notifications cannot be recalled. An old pairing
without a recorded host identity can only be forgotten locally: its remote registration
must be removed from the desktop, rather than sending credentials to an unverified address.

## Prerequisites

| For             | You need                                                                              |
| --------------- | ------------------------------------------------------------------------------------- |
| Everything      | Node 20+, and Orchestrator running on your machine (desktop app, or the daemon from source)     |
| Phone ↔ machine | Same Wi-Fi network for LAN, or a reachable HTTPS endpoint for remote access         |
| iOS build       | macOS, Xcode 16+ (27.1+ for iPhone Duo), an Apple ID (a free one gives a 7-day signing profile), a USB cable |
| Android build   | Android Studio (SDK + platform-tools for `adb`), a USB cable                          |

## Install

This package is **not** part of an npm workspace — install from inside it:

```bash
cd packages/mobile
npm install       # .npmrc sets legacy-peer-deps; postinstall runs patch-package
```

Two rules worth knowing before you fight an install:

- **Do not run `npm install --force` here.** It hoists SDK-incompatible transitive Expo deps
  and the app crashes on launch. Plain `npm install` in this directory is correct.
- `metro.config.js` pins `react` and `react-native` to this package's copies. Don't remove
  that — two React instances kill the app at startup with _"main has not been registered"_.

## Step 1 — Turn on Connect Mobile on the desktop

Nothing on the phone works until the desktop opens the LAN bridge. Do this first.

**1. Start the desktop app.** Either launch the packaged Orchestrator app, or run it from source
(it starts its own daemon):

```bash
cd frontend && npm run dev      # Electron supervisor + daemon
```

**2. Open the pairing page:** in the desktop app, **Settings → Mobile**.

**3. Choose **Generate**.** The bridge binds immediately and the panel reveals the pairing
details:

- a v2 **QR code** with `hostId`, name, platform, every endpoint's `kind`, `host`, `port`,
  and `secure`, plus the bearer `token` in the link fragment. The QR or copied link is a
  secret;
- the current address and port, for example `192.168.1.84:3011`;
- a one-time **pairing code** for one device, and the **connection password** (both copyable);
- **Revoke all devices**, which rotates the secret and invalidates every old token.

Leave the page open — you scan that QR in step 3. Toggling **off** tears the bridge down,
so the phone goes offline until you turn it back on.

**Headless (daemon only, no Electron UI)?** Start the daemon and drive the same routes over
loopback:

```bash
cd backend && go run .

curl -X POST http://127.0.0.1:3001/api/v1/mobile/enable
curl -s      http://127.0.0.1:3001/api/v1/mobile/status    # includes current endpoint records
curl -X POST http://127.0.0.1:3001/api/v1/mobile/disable
```

Type the `host`/`port`/`password` from `status` into the app's Settings by hand (step 3).

## Step 2 — Build and install the dev build

You compile the app onto the device once; after that, JS changes hot-reload from Metro and
you only rebuild when native config changes. `ios/` and `android/` are **generated and
gitignored** — the run commands prebuild them for you.

### On a cabled device (the main path)

**iOS, over the cable:**

1. Plug the iPhone in and tap **Trust This Computer**.
2. On the phone: **Settings → Privacy & Security → Developer Mode → On** (the phone reboots).
3. Build and install:

   ```bash
   npx expo run:ios --device      # pick your iPhone from the list
   ```

   If Xcode rejects the bundle identifier or team, open `ios/Orchestrator.xcworkspace`, select the
   **Orchestrator** target → **Signing & Capabilities**, choose your personal team and let Xcode manage
   signing, then re-run the command.

4. On first launch iOS asks for **Local Network** access. Allow it, or the app cannot reach
   the daemon on your LAN.

**Android, over the cable:**

1. On the phone, enable **Developer options** (tap Build number 7×), then **USB debugging**.
2. Plug in, accept the RSA fingerprint prompt, and confirm the device is visible:

   ```bash
   adb devices      # must list your device as "device", not "unauthorized"
   ```

3. Build and install:

   ```bash
   npx expo run:android --device
   ```

4. Let the phone reach Metro through the cable:

   ```bash
   adb reverse tcp:8081 tcp:8081
   ```

   Optional if the phone is on the same Wi-Fi, but it makes JS reloads immune to flaky Wi-Fi.
   It does **not** cover the daemon connection — that still goes over Wi-Fi (or Tailscale) to
   `host:3011`.

Cleartext HTTP to the bridge works on Android everywhere via `usesCleartextTraffic` in
`app.json`. On iOS, `NSAllowsLocalNetworking` in the prebuilt `Info.plist` only permits
cleartext to link-local, `.local`, and RFC 1918 (LAN) addresses. Tailscale's
`100.64.0.0/10` range is RFC 6598, so iOS blocks plaintext to it. The desktop source
contains an automatic secure-pairing attempt, but fresh configurations report no
secure-pairing availability while the mode is off, and current v2 endpoint records do not
establish a working Tailscale TLS route. Raw Tailscale is therefore not an iOS path. The
Android build permits cleartext bridge traffic, but this path was not tested on a physical
device. Use `secure: true` only for a genuinely HTTPS endpoint, and do not infer a physical
iOS or Android result from source inspection.

> **On `expo-dev-client`:** this package doesn't depend on it today, so the debug build
> connects straight to Metro and has no in-app launcher or URL switcher. If you want the
> launcher UI (scan a Metro QR from inside the app, switch bundler URLs), run
> `npx expo install expo-dev-client`, rebuild with `npx expo run:*`, and serve with
> `npx expo start --dev-client`.

### On a simulator / emulator

Same build commands without `--device`. The daemon host differs — a simulator isn't "on your
Wi-Fi" the way a phone is:

```bash
npx expo run:ios         # iOS Simulator    → daemon host 127.0.0.1
npx expo run:android     # Android emulator → daemon host 10.0.2.2
```

Port is `3011` either way. The pairing QR advertises all current endpoint records. If the
simulator or emulator cannot use one of them, type its host by hand in step 3.

## Step 3 — Pair the phone

> **Testing a change or recording it?** Pair with a demo daemon instead of the Orchestrator you
> work in, so real projects and chats don't end up in a public pull request:
> `bash "$(git rev-parse --show-toplevel)/.agents/skills/mobile-dev/scripts/lab.sh" start`. Then use
> manual entry below with the host, port and password it prints, not the desktop's QR code or
> password. See [the mobile development skill](../../.agents/skills/mobile-dev/SKILL.md).

During onboarding, tap **Pair a machine**, or tap **Scan pairing code** from an unpaired
screen, and grant camera access when asked. The pairing screen opens the scanner and offers
manual entry. The v2 offer carries the desktop identity, endpoint records, and bearer token.
The phone verifies the identity, races the endpoints, stores the winning desktop, and
reconnects without typing.

Manual entry, if you prefer (or for simulators / Tailscale):

| Field             | Value                                                                                |
| ----------------- | ------------------------------------------------------------------------------------ |
| **Host**          | Your machine's LAN IP (`ipconfig getifaddr en0` on macOS), or a reachable endpoint host |
| **API Port**      | `3011`, the Connect Mobile bridge, not the loopback `3001`                              |
| **Password**      | The 8-character connection password from the desktop panel                              |
| **Terminal Port** | Legacy and ignored. REST and `/mux` use the API port                                    |
| **Use TLS**       | Off for LAN. On only for a genuinely HTTPS endpoint marked `secure: true`               |

Tap **Connect**. A new manual connection tries the public identity endpoint first, but
ordinary probe errors do not stop it from sending the password to test the connection.
An incompatible contract version does stop it. Enter only a host you trust. The app
saves the connection after authentication succeeds. The password lives in the device
keystore, iOS Keychain or Android Keystore, never in AsyncStorage. A phone can keep
multiple desktops, and one desktop can authorize multiple phones. Rotating the desktop
password invalidates every old token.

## Everyday dev loop

With the dev build installed on the device, JS changes need no rebuild — just start Metro
and launch the app from the home screen:

```bash
npm start        # Metro; save a file and the phone hot-reloads
```

Rebuild with `npx expo run:ios|run:android` only when **native** config changes: `app.json`
plugins or permissions, native dependencies, `expo-build-properties`. After dependency
surgery, regenerate the native projects from scratch with `npx expo prebuild --clean`.

## Over-the-air updates

Preview and production builds pull JS-only changes from
[EAS Update](https://docs.expo.dev/eas-update/introduction/), so a fix that touches no
native code reaches phones without a store release. A cold start checks in the
background and applies on the next launch, and coming back to the app checks again once
the last check is ten minutes old. A downloaded update applies quietly: on the next cold
start, or when the user comes back to the board after 15+ minutes away (not from a link
or a notification). An update published as important also shows the "Update ready" screen,
once. **Settings → About → App updates** checks on demand,
restarts into a pending update and shows what is running. Dev builds
(`npx expo run:*`) never take updates — they load from Metro.

- **Runtime version** is a
  [fingerprint](https://docs.expo.dev/eas-update/runtime-versions/#fingerprint-runtime-version-policy)
  of the native inputs (dependencies, config plugins, patches; see `fingerprint.config.js`).
  Any native change produces a new runtime, so an update can never land on a build that
  lacks the native code it needs. `npx expo-updates runtimeversion:resolve --platform ios`
  prints the current value.
- **Channels** follow the `eas.json` build profiles: `preview` and `production`.
- **Publishing** is a deliberate local step, like builds. There is no CI publish, so
  no Expo token lives in the repo:

  ```bash
  eas update --channel preview --environment preview -m "fix: ..."
  npm run update:production -- -m "fix: ..." --rollout-percentage 10
  npm run update:production:important -- -m "fix: ..." --rollout-percentage 10
  ```

  Use `update:production:important` only for updates worth interrupting people for. It
  raises `extra.importantUpdate` in `app.json`; commit that change afterwards, so later
  updates carry the number on. The app shows the screen when a downloaded update's number
  is above its own, so a phone that missed the important update still sees the screen when
  it gets the ordinary one after it. Republishing an older update never shows it.

  `--environment` selects the EAS environment variables and is required from SDK 55.
  Set `EXPO_PUBLIC_POSTHOG_KEY` and `EXPO_PUBLIC_AO_OFFICIAL_BUILD=true` in the
  production EAS environment as plaintext variables. Keep both out of preview.
  Use the production npm command so that both values are checked in EAS
  before publishing. A direct `eas update` bypasses this check.
  Start production at a partial rollout and widen it from the EAS dashboard once it looks healthy.
  Publish from the machine that builds, so the fingerprint is computed with the same
  inputs. `eas update:list --branch production` shows what is live (note `--branch`,
  not `--channel`), `eas update:insights` shows adoption, and
  `eas update:roll-back-to-embedded` reverts.

### Build or update?

Don't judge by eye — a diff that touches only `.ts`/`.tsx` can still need a build if it
also touches `app.json`, a plugin, or a dependency. Ask the tool:

```bash
eas fingerprint:compare
```

Matches the live build's fingerprint → ship an update. Doesn't match → it needs a build,
however JS-only the diff looks. `google-services.json`, `eas.json`, `.gitignore` and the
masked-view Android manifest are excluded from the hash (see `fingerprint.config.js`);
everything else that feeds the native build is in it, including `.easignore` — editing
even its comments moves the runtime version.

### Rules that keep this working

- **Never let a fingerprint input differ between machines, or between the build state
  and the publish state.** Every OTA failure this project has hit was one of these, and
  they are all silent: the publish succeeds, the dashboard says live, and no device ever
  matches. Four have been found and closed; assume there is a fifth.
- **Updates published before a build are invisible to that build.** `useEmbeddedUpdate`
  serves the embedded bundle when it is newer than anything on the branch. So after every
  production build, re-publish any JS fixes that still matter — or cut the build from a
  commit that already contains them. Otherwise users on the fresh binary quietly regress
  while the dashboard still shows those updates as live.
- **`roll-back-to-embedded` is per-runtime.** It prompts for one runtime version, and
  runtimes are per-platform. In an incident you must run it **twice**, once for iOS and
  once for Android. Rolling back one platform turns the dashboard green while half your
  users stay broken.
- **Don't change dependencies between a build and the updates published against it.**
  `npx expo install --check` moves the fingerprint. Run it before a build, never after.
  `expo-doctor` reporting patch drift a week after shipping is normal and is not a reason
  to rebuild.
- **Start Metro with `--clear` after any `npm ci` or dependency change**, or you get
  "Unable to resolve module X" for a package that is demonstrably installed.
- **`eas.json` is `skip-worktree`** on the publishing machine so local App Store Connect
  submit credentials stay out of the public repo. EAS Build reads the committed file, so
  any local edit to it — a new profile, a channel change — never reaches a build until
  the bit is cleared and the change is committed.
- **`google-services.json` reaches EAS Build as the `GOOGLE_SERVICES_JSON` file
  environment variable**, not by being committed. Never go back to a temp commit: that
  required deleting the file's line from `.gitignore`, which is itself a fingerprint
  input, and it put a public-repo leak one `git push` away.

### Verified, and not

Checked on device against real builds (Android `307dee3c…`, iOS `66d18d1d…`): build and
publishing-machine fingerprints matching, the Settings check-and-restart path, cold start
applying on the second launch, and rollback to embedded over populated storage without a
crash.

**The resume path.** Native checks only on a cold start, and Android keeps the process
alive between uses far longer than iOS, so every return to the app also checks once the
last check (native or ours) is 10 minutes old, however short the absence. After Not now
the update applies quietly like any other, with no second offer. The rules in
`lib/updates.ts` and the `AppState` wiring in `UpdatesManager` are unit tested; the resume
check, the important screen and the quiet restart were verified on the iOS simulator and
the Android emulator against a local update server. Returning by tapping a notification is
unit tested only.

## Store updates

OTA covers JS only. A native change mints a new fingerprint runtime, so a build
in the field stops being offered updates the moment a newer binary ships — silently.
This is the other half: when a newer **native binary** is live on a store, the app
says so once per launch and takes the user there. **Settings → About → App Store /
Play Store** checks on demand.

- **Android** uses [Play In-App Updates](https://developer.android.com/guide/playcore/in-app-updates)
  via `expo-in-app-updates`. Play compares the installed `versionCode` itself, so the
  app never reads or configures a version. Only works for builds installed from Play;
  sideloaded and dev builds fail the check silently.
- **iOS** queries the iTunes Search API by bundle id in plain JS. The response carries
  the App Store id, so nothing has to be configured. It is inert until the app is
  actually on the App Store.
- `expo-in-app-updates` is therefore **excluded from Apple autolinking**
  (`package.json` → `expo.autolinking.apple.exclude`) — it is Android-only code here.
  Keep it that way: linking the unused pod puts the package into the iOS fingerprint,
  which would change the iOS runtime version on every dependency bump and force a
  native release for changes that are pure JS. `lib/inAppUpdates.ts` binds the native
  module with `requireOptionalNativeModule`, which answers `null` on iOS instead of
  throwing the way a plain import would.
- **Two tiers.** The nudge is a dismissible sheet, shown at most once a day and three
  times per store version (a swipe counts as a dismissal). The insistent tier is Play's
  own fullscreen updater — note it is still cancellable: `startUpdateFlowForResult`
  resolves as soon as the dialog opens, and cancelling leaves the app running. It is
  entered only when Play asks for it — publish the release with `inAppUpdatePriority`
  4 or 5 in `Edits.tracks.releases` through the Play Developer API. Priority can only
  be set while rolling a release out and **can never be changed afterwards**. Raise it
  only once the new build is *live* on the store, not merely approved. iOS has no
  equivalent channel and Apple discourages blocking, so iOS is nudge-only.
- **Version floor.** Two EAS environment variables let a release be declared
  without shipping app code: `EXPO_PUBLIC_AO_MIN_APP_VERSION` (below it, the
  update stops being optional) and `EXPO_PUBLIC_AO_LATEST_APP_VERSION` (below it,
  the usual once-a-day nudge). Both unset means the floor is inert, which is how
  it ships. Move one and publish:

  ```bash
  eas env:create --environment production --name EXPO_PUBLIC_AO_MIN_APP_VERSION --value 1.3.0 --visibility plaintext
  npm run update:production -- -m "raise the floor to 1.3.0" --rollout-percentage 10
  ```

  Four things to know before you do:
  - **`min` can only escalate an update the store already confirmed exists.** It
    can raise a confirmed update from dismissible to blocking; it can never invent
    one. So a mistyped floor cannot strand anyone, and iOS stays nudge-only until
    the App Store listing exists — then starts blocking on its own, no code change.
  - **Visibility must be `plaintext`.** Secret variables are not readable outside
    EAS servers, so they do not resolve during `eas update` and the floor silently
    falls back to inert.
  - **One publish per runtime you want to reach.** Values are inlined into the JS
    bundle. A `version` stamp changes the fingerprint, so after one, `main` only
    reaches the new runtime — publish from the older release's tag to reach that
    cohort. The EAS values are read at publish time, so no code edit on that tag.
  - **It only distinguishes versions you actually stamp.** `eas.json`
    `autoIncrement` moves the build number, not `version`.
- **Flexible updates are never started, deliberately.** `expo-in-app-updates` calls
  `completeUpdate()` as soon as a flexible download finishes, which restarts the app
  unannounced; Google's own contract is that a flexible update restarts only when the
  user chooses to. A surprise restart is wrong for a remote control over long-running
  agents, so the dismissible sheet is the soft tier and opting in goes straight to the
  immediate flow.
- Everything fails open: an unreachable store, an unpublished bundle id or a non-Play
  install all read as "no update" rather than an error.

## Troubleshooting

| Symptom                                           | Fix                                                                                                                                                          |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Crash at launch, _"main has not been registered"_ | Two React copies. Keep `metro.config.js` intact, reinstall with plain `npm install` (never `--force`), then `npx expo prebuild --clean`.                     |
| **Connect** fails, everything times out            | Connect Mobile is off on the desktop, wrong port (`3011`, not `3001`), phone on a different network, or the macOS firewall is blocking incoming connections. |
| 401 / invalid password                            | The password was regenerated on the desktop. Re-scan the QR.                                                                                                 |
| Locked out after repeated failures                | The bridge locks out a source after 5 wrong passwords. Wait it out, or toggle Connect Mobile off and on.                                                     |
| `adb devices` shows `unauthorized`                | Re-accept the USB debugging prompt on the phone.                                                                                                             |
| iOS app installs, then closes immediately         | Untrusted developer profile: **Settings → General → VPN & Device Management → trust your Apple ID**.                                                         |
| App runs but can't reach the daemon (iOS)         | The Local Network prompt was denied: **Settings → Privacy & Security → Local Network → Orchestrator** → on.                                                            |
| Phone can't reach Metro                           | `adb reverse tcp:8081 tcp:8081` (Android), or `npx expo start --tunnel` (either platform).                                                                   |
| An update never arrives                           | Its runtime version differs from the build's — a native change since that build. Compare `runtimeversion:resolve` with the runtime shown in a bug-report body. |
| Terminal renders blank                            | The xterm WebView is patched via `patch-package`; confirm `postinstall` ran (`npx patch-package`).                                                           |

## iPhone Duo

The same iOS binary serves iPhone, iPad and iPhone Duo. `stackScreenOptions` keeps pages clear of
the vertical bar. Rotation and the fold's crease are native, so they need a binary built with the
iOS 27.1 SDK; an update cannot add them to an older build. EAS builds SDK 58
on its `sdk-58` image, which has Xcode 27.1, so `eas.json` names no image. On Xcode 27.0 and
earlier the hinge code compiles out and the app behaves as on any iPhone.

- `modules/layout-metrics` reports each observed view's size, size class, side safe area, fold
  crease (`UIView` reserved regions) and whether the window is on a hinged device. Its app delegate
  subscriber lets only a hinged window turn to landscape: other iPhones stay in portrait and iPad
  keeps its `~ipad` list. Leave `app.json`'s orientation alone: the Expo config feeds Android's
  runtime version too.
- `lib/LayoutMetricsProvider.tsx` derives the device type (`phone`, `duo-folded`, `duo-unfolded`,
  `pad`). On a Duo, each stack's `screenLayout` (`DuoScreen`) keeps its page on the wider side of a
  crease that runs down the screen, measured where the page is. Size a page's content with
  `useContentWidth()`, not the window's width.
  Ordinary iPhones and iPads keep their pages exactly as before.

## Project layout

```
app/                 expo-router routes
  (tabs)/            NativeTabs; one group per tab, each a stack for its native header:
                     (workers)/index, (projects)/projects, (prs)/prs
  session/[id].tsx   persisted-mode router (native Chat or Terminal UI)
  shell/[handleId]   session-scoped worktree shell over the existing mux
  preview/[id]       unified live browser and generated app preview
  spawn.tsx          spawn flow
  pair.tsx           pairing-QR scanner
lib/
  api.ts             REST client for the daemon API
  chat/              paged/SSE conversation client and native Chat UI
  session/           existing TUI/xterm surface and terminal controls
  mux.ts             /mux WebSocket terminal transport
  config.ts          server config — password in SecureStore, the rest in AsyncStorage
  pairingCode.ts     pairing-QR payload parser
  pairFlow.ts        applies a scanned code — race endpoints, verify, store the host
  store.tsx          app state + connection polling
  theme.ts, ui.tsx   design primitives
modules/             local Expo modules; layout-metrics is the iPhone Duo's (see above)
scripts/             ao-phone-proxy.js — superseded by Connect Mobile, kept for reference; current daemons refuse it
```

## Verify

```bash
npm run typecheck    # tsgo --noEmit
npm test             # pure state/API/parser regression suite
npx expo export --platform ios
npx expo export --platform android
```
