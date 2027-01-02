# Known traps

**Devices**
- Open simulators and emulators only through `ao device open`. One started another way is invisible in the Device tab and may belong to someone else.
- An emulator's serial can change after it sleeps, and another session's emulator can take the old one. Run `ao device open` again and use the `Device id:` it prints.
- Look up positions with a fresh `snapshot -i` right before each tap. Rows move when a list updates.
- After `fill`, check the field's value. Text typed without focus can trigger debug shortcuts. The lab password is a throwaway that `lab.sh pair` prints, but keep it out of recordings and pull requests.

**Builds**
- Never run `npm install --force`.
- Metro defaults to 8081, and another session's app can load your code or you theirs. Start it with your own `--port`, and pass that port to every `ao device launch` with `--dev-server`.
- If a rebase changed `packages/mobile/patches`, run `npm ci` there, even when the lockfile is the same. Old patches stay in `node_modules` and end up in your builds and tests.
- Start Metro with `--clear` after installing dependencies.
- "Reached nothing" while pairing on iOS: the app was built with `CODE_SIGNING_ALLOWED=NO`, so it can't use the keychain. Sign with `CODE_SIGN_IDENTITY=-`.
- A release build can replace its own JavaScript with a published update. `swap-build.sh` turns updates off; an Android `.apk` you hand it with `native android PATH` keeps its own setting, so check that your change is on screen.
- Native builds take several GB. Check free disk space first, and build iOS and Android one after the other.

**Recording**
- Simulator and Android recordings have uneven frame rates. `record.sh` evens them out; do that before cutting by time.
- `simctl` can stop writing frames during long animations. Install `axe` for steadier iOS recordings.
- An animation that never ends stops Android snapshots from returning. Use screenshots while it runs.
- iPhone Duo needs `--display=1` with `simctl io`.
- Simulators draw Liquid Glass flat and have no haptics or camera. Say so, or use a phone.
