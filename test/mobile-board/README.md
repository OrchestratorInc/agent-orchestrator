# Offline Android board

Build a private x86_64 Release APK with the real Workers and Projects tabs and a fixed synthetic board. Use it to compare row rendering, scrolling and tab returns. The test replaces the app store provider in a temporary export, so it cannot validate polling, live updates, account changes or delivery. Machine and Cloud labels describe simulated data. There is no paired endpoint or signed-in account. Store actions are disconnected, the APK has no Internet permission and Expo updates are disabled. Stay on the two tabs and avoid opening external links.

Use a disposable Linux environment with a fresh home, no credentials, Node 24, JDK 17, Android SDK command-line tools under `cmdline-tools/latest`, and the SDK licenses for these packages. Set `ANDROID_HOME` and `JAVA_HOME`. Build **only trusted commits**. The build downloads and runs their dependencies.

From the repository root, try the example below. Alternatively pass a JSON array of synthetic `HostedSession` rows, using host IDs `lab-local` and `orchestrator-cloud`. Give each host one consistent, non-empty name. Every host and project combination gets a V2 identity. The ID `owner-<projectId>` is reserved for its orchestrator on that host. This fixture always has one paired machine, so include at least one `lab-local` worker. Local-only input omits Cloud. Cloud-only input is rejected. Run `node --test test/mobile-board/rows.test.mjs` to check the input contract without an SDK. Row order uses the app's normal grouping and timestamps.

```bash
sdkmanager 'platforms;android-37.0' 'build-tools;37.0.0' 'build-tools;36.0.0' 'ndk;27.1.12297006' 'cmake;3.22.1'
rows=$(mktemp)
node --input-type=module > "$rows" <<'JS'
const rows = Array.from({length: 320}, (_, n) => {
  const id = "W" + String(n).padStart(4, "0");
  const t = new Date(Date.UTC(2026, 0, 1, 0, -n)).toISOString();
  return {
    id, hostId: n % 2 ? "lab-local" : "orchestrator-cloud",
    hostName: n % 2 ? "Long machine label for QA" : "Cloud",
    projectId: "P" + n % 12, mode: "chat", status: "working", displayName: id,
    branch: id, issueId: null, issueTitle: null, userPrompt: null, summary: null,
    createdAt: t, lastInteractionAt: t, lastActivityAt: t, updatedAt: t
  };
});
console.log(JSON.stringify(rows));
JS
bash test/mobile-board/build.sh "$(git rev-parse HEAD)" "$rows"
```

The script exports the committed packages, checks the fixture types and the Workers and Projects machine identities, prebuilds Android and checks the signed APK. It never installs or launches anything. Use the printed verified APK only on your own fresh emulator. Keep the same temporary home and test key for both arms. The test key uses Android's conventional debug credentials and expires after 30 days. Compare the installed digest against the output, verify the faces and row labels, and run identical APK controls before changing commits. Software emulation can show functional issues but cannot establish device performance. Remove the disposable home and printed export directories after use. Never distribute these builds.
