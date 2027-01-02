# Mobile app guide

Expo iOS/Android app. The repo-wide rules in [../../AGENTS.md](../../AGENTS.md) also apply. Setup, device builds, pairing and releases are in [README.md](README.md).

Before changing, testing or recording the app, read and follow [the mobile development skill](../../.agents/skills/mobile-dev/SKILL.md). It covers devices, a demo daemon, before-and-after recordings, and when to stop and show the person.

## Checks

```bash
npm ci                 # postinstall applies patches/
npm run typecheck
npx vitest run lib/<file>.test.ts
npm test
```

CI runs the last two whole-package commands on Node 24.

## Rules

- The app is a thin client of the daemon. No provider, lifecycle or status logic here: the daemon owns it.
- Screens are in `app/` (expo-router), logic in `lib/`, local native modules in `modules/`, dependency patches in `patches/`. Code shared with the desktop app is in `../shared/`.
- Development builds only; Expo Go cannot load the native modules.
- Never run `npm install --force`, and keep the `react` and `react-native` pins in `metro.config.js`. Two copies of React stop the app at launch.
- A native change (a dependency with native code, `app.json`, `plugins/`, `patches/`) changes the runtime version, so it needs a new build and cannot ship over the air. Read "Over-the-air updates" in the README before touching `fingerprint.config.js` or `app.config.js`.
- An account token never goes to a paired daemon, and a daemon's password never goes to AO Cloud.
- Released apps talk to newer and older daemons. Treat a missing route or field as an older daemon, and see `MobileAPIVersion` in `backend/internal/httpd/controllers/identity.go` before a breaking change.
