# ao device

Open an iOS Simulator or Android Emulator for this AO session, put the app you
built on it, and drive it. The user watches and taps the same device in the
desktop Device tab and in the AO phone app.

Device support is opt-in. If `ao device open` answers `DEVICES_DISABLED`,
ask the user to turn it on in the Device tab or to run `ao device setup`; do
not run setup yourself unless the user asked for device support.

## Loop

1. Open a device. Without flags AO picks the platform from the project and
   this machine, and explains its pick:

   ```bash
   ao device open
   ao device open --platform android
   ao device open --device "iPhone 17 Pro"
   ao device open --own
   ao device open --model "iPhone Duo"
   ```

   Reopening returns this session's existing device. Other sessions' devices
   are never handed out. You can open a connected Android phone only
   after the user picked it for this session: ask them to pick it in the Device
   tab, then run `ao device open --platform android`. When none is free, AO makes one. See "A device of
   your own" for `--own` and `--model`. To test on both platforms, open the other one too;
   see "Two devices" below.

2. In an Expo project, look for a saved build before building. Skip this, build
   your own and install it with `--private` in two cases, because the
   fingerprint that finds a saved build does not see them:

   - You edited a generated `ios` or `android` folder, or a package in
     `node_modules`, by hand.
   - The project has Android flavors or several iOS schemes.

   Otherwise run it in the app's folder (the one whose `package.json` has
   `expo`):

   ```bash
   ao device install
   ```

   It installs the debug app another session of this project built from the same
   native code, so you only start the dev server (step 3). `NO_SAVED_BUILD`
   means there is none yet: build as below. Run it before building even when you
   expect nothing: a build is saved for other sessions only when the native code
   was the same before and after it.

   Build with the project's own tools and fix build errors yourself, aimed at
   this session's device (the `Device id:` line `ao device open` printed, or
   `lease.device.id` with `--json`): for example
   `xcodebuild -destination id=<udid>`, or `./gradlew assembleDebug`. Other
   sessions' devices may be running too, and Android tools without a device
   install on every one of them: `./gradlew installDebug` does, so build the APK
   and install it with `ao device install`, or set `ANDROID_SERIAL=<serial>` for
   the Gradle run. Then install what you built:

   ```bash
   ao device install ios/build/Build/Products/Debug-iphonesimulator/App.app
   ```

   That also saves a debug app for the project's other sessions, or says why it
   was not saved. `npx expo run:ios --device <udid>` and `npx react-native
   run-android --deviceId <serial>` install by themselves and save nothing, so
   run `ao device install <path>` on their build too. In the two
   cases above, add `--private`, or other sessions would get your build.

3. Start the app. A debug app loads its JavaScript from a dev server, and each
   session needs its own port. Pick a free one, start the server on it for this
   computer only, wait until it is ready, and pass the port on every launch:

   ```bash
   npx expo start --localhost --port 8090
   ao device launch com.example.app --dev-server 8090
   ```

   Without `--dev-server` the app may load another session's code, or none. It
   works for any React Native debug app and forwards the port on Android, so no
   `adb reverse` is needed. Do not pass the agent-device command its own
   `--metro-port` as well: it clears the address when it closes. Orchestrator
   clears the address when the device is released. The server is yours: stop it
   when you are done testing.

   An app that uses `expo-dev-client` opens its own list of servers instead.
   Launch it as above, then open
   `<scheme>://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8090` with
   the agent-device command's `open`, or pick the server on its screen.

4. Drive and verify with the agent-device command that `ao device open`
   printed. It is already bound to this session's device, so concurrent
   sessions never collide: run it with a subcommand and nothing else. Use the
   exact path it printed; a login shell may not have it on `PATH`.

   ```bash
   <agent-device> open com.example.app
   <agent-device> snapshot -i
   <agent-device> click @e3
   <agent-device> fill @e5 "hello"
   <agent-device> screenshot /tmp/device.png
   ```

   `snapshot` and taps need an agent-device session on the running app, so run
   `open <app-id>` first; it attaches to an app `ao device launch` already
   started. Refs go stale after every tap: take a fresh `snapshot -i` before
   the next one.

   Prefer snapshot refs over coordinates. Run `<agent-device> help workflow`
   for waits, recovery and platform limits. Do every tap, text entry, alert
   and screenshot through it so the user can watch. `xcrun simctl` and `adb`
   stay fine for builds, installs and logs.

   A foldable simulator (iPhone Duo) folds and opens with
   `<agent-device> fold closed` and `<agent-device> fold open`; the Device tab
   follows. Take a fresh `snapshot -i` after either.

5. Release the device when you are done. `--shutdown` also powers it off:

   ```bash
   ao device close
   ```

   Without `--shutdown` the device stays on for another session to take.
   A session that ends releases its device automatically within half a
   minute, and a simulator or emulator AO started is powered off then unless
   another session has taken it. One that was already running stays on.

A device AO started that nobody uses for 15 minutes (less when the machine
is low on memory) is shut down to free memory, and so may one unused for 10
minutes when another session needs the room. `ao device open`, `install` and
`launch`, and every run of the agent-device command, count as use
(`ao device status` does not). A build, test run,
install or log stream naming the device id (`xcodebuild -destination
id=<udid>`, `simctl`, `adb -s <serial>`, `expo run:ios --device <udid>`)
keeps it awake while it runs; Metro on its own, or an app left running on the
device, does not. Neither does a Gradle run that finds the device only
through `ANDROID_SERIAL`, which names it nowhere AO can see: run
`ao device open` just before it, or install with `ao device install`. Before a long manual session, run `ao device open` again to
count as use. This session keeps its device while it sleeps: `ao device open`,
`install` and `launch`, and the agent-device command, all start it again
first, which takes up to a minute. Take captures with
`<agent-device> screenshot` as in step 3, also when the device is asleep. An
emulator may come back under a new serial: use the `Device id:` the latest
`ao device open` printed.

## A device of your own

Use `--own` when the work needs a clean device or one nobody else touches, and
`--model` when it needs a certain model. AO makes it the first time and returns
the same one after that. A model this machine cannot make answers with the
models it can.

Never make a simulator or emulator yourself (`xcrun simctl create`, `simctl
clone`, `avdmanager create avd`). AO does not know about those, so nothing ever
deletes them, and each one grows to several GB.

AO deletes a device it made 3 days after its session ends. Until then a
reopened session gets it back with its apps and data. After that it gets a new
one, and `ao device open` says to install the app again. Do not delete one
yourself, and do not rename it: a renamed device counts as the user's, and AO
never deletes it.

`DEVICE_DISK_LOW` means the machine's disk is nearly full: tell the user how
much space it asks for. `DEVICE_RUNTIME_MISSING` means no iOS version or
Android image is installed: pass on what the message says to install. Do not
download one unless the user agrees, as they are many GB.

## Two devices

A session holds at most one device per platform. `ao device open --platform
ios` and `ao device open --platform android` give it one of each; opening
another device of a platform it already holds replaces that one.

While it holds both, name the device on every command: `install`, `launch`
and `close` take `--platform ios|android`, and without it they answer
`DEVICE_PLATFORM_REQUIRED`. Each device has its own agent-device command,
printed by its `ao device open --platform`; run the one for the device you
mean. Each device sleeps on its own when unused, and opening the second on a
full machine may put this session's idle first one to sleep. `ao device close
--platform android` releases only that one.

## Other commands

- `ao device status` lists platform availability, simulators, emulators and
  which session holds each device.
- `ao device setup` turns device support on: it installs the pinned device
  tools under the AO data directory and starts the device hub.
- Every command accepts `--json`.

If `ao device open` answers `NO_DEVICE_ROOM`, the devices running now fill
the machine's room for them, or the machine is critically low on memory: wait
a minute and run it again (another device may go idle, or the pressure ease),
and tell the user which sessions hold them if it keeps failing. If it answers
`NO_DEVICE_AVAILABLE` or `NO_FREE_DEVICE`, report its message to the user: it
says what is missing (Xcode, the Android SDK, a free device) and what they
can do.
