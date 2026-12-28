# Testing on a connected phone

For people without a simulator or emulator, and for gestures, haptics, camera or speed that need real hardware.

Give the person only the steps for their phone, then wait for them to say it's connected.

## What this computer still needs

A phone replaces the simulator or emulator, not the tools that build the app. Say what is missing and about how big it is, and install it only after the person says yes.

| Phone | Needs here | Size |
| --- | --- | --- |
| Android | The Android SDK and a JDK | About 3 GB, and the first build adds about 4 GB of Gradle cache. An emulator would add a few GB more. |
| iPhone | A Mac with Xcode, signed in with the person's Apple ID (a free one works) | Xcode is the large download either way, so a simulator is often less work than an iPhone. |

With only `adb` installed, `ao device status` already lists a connected Android phone.

## Get the phone ready

**Android**
1. Settings > About phone: tap Build number seven times.
2. Settings > System > Developer options: turn on USB debugging.
3. Connect the cable and accept the prompt on the phone.

`adb devices` must list it as `device`. `unauthorized` means the prompt is still waiting.

No cable: the person can press **Pair over Wi-Fi** in the Device tab and scan its code from Developer options > Wireless debugging.

**iPhone** (needs a Mac with Xcode)
1. Connect the cable and tap Trust This Computer.
2. Settings > Privacy & Security > Developer Mode: turn it on. The phone restarts.
3. Unlock it and confirm Developer Mode.

`xcrun devicectl list devices` must list it as `connected` or `available`.

## Who drives it

Run `ao device status` again.

- **The phone is listed:** ask the person to pick it in this session's Device tab. Then run `ao device open --platform android` and test it like an emulator. `PHONE_NOT_PICKED` means they haven't picked it yet. A listed iPhone works the same way.
- **It isn't listed:** you build and install, they test. Give a numbered checklist of five to ten steps, each with what they should see.

## Install a separate test app

The person may already have Orchestrator installed, so the test app needs its own id.

- **iPhone:** set the bundle id to `<their id>.mobile.test` and the display name to `AO Test`, pick their team under Signing, and remove the push and app group entitlements a free team can't sign. Make these changes in the generated `ios/` folder, which is gitignored. Then run `npx expo run:ios --device "<phone name>" --configuration Release`. For "before", do this on the merge base first and record it; the second build is much quicker.
- **Android:** `swap-build.sh` already makes a separate app, "AO Test". Use it for before and after as on an emulator, and install with `ao device install`, or `adb -s <serial> install -r`.

An iPhone needs no paid Apple developer account. A free Apple ID added under Xcode > Settings > Accounts signs the test app for 7 days, and on first launch the person trusts it under Settings > General > VPN & Device Management. Features that need the removed entitlements, such as push notifications and sharing into the app, can't be tested on that phone: test them on a simulator, which needs no signing, or ask for a seat on the team's Apple developer account.

Pair it with the lab using the "Phone, same Wi-Fi" address from `lab.sh pair`. On iPhone, allow Local Network when asked. If the app is already signed in to Orchestrator Cloud, their real machines appear: sign out in the test app before recording.

For large text, dark mode or Reduce Motion on their phone, ask the person to change the setting and to change it back.

## Record it

Ask the person to turn on Do Not Disturb first: calls and messages end up in recordings.

- **Android:** `record.sh start android <serial> <file>` works on phones.
- **iPhone:** the person records with Screen Recording in Control Center and sends the video, for example with AirDrop.

Watch the whole recording for names, notifications and other apps before anyone else sees it. Delete it if something private is in it, tell the person, and record again.

## Afterwards

Ask before uninstalling the test app: they may want to keep trying it.
