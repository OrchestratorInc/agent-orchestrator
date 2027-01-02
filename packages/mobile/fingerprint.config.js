// google-services.json is gitignored and differs between a contributor's machine
// (placeholder), CI (absent) and EAS Build (real). Fingerprint hashes its contents by
// default, which would give Android a runtime version no `eas update` could target.
// It doesn't affect the native ABI, so leave it out.
//
// masked-view's own android/build.gradle rewrites its manifest in place at gradle
// configuration time (it adds or strips `package=` to suit the AGP version), so the
// same checkout hashes differently before and after an Android build — on both
// platforms. The file carries nothing else, so leave it out too.
//
// eas.json is a fingerprint input (reason: easBuild), but the machine that publishes
// updates keeps local-only submit credentials in it (App Store Connect key path and
// ids), held out of git with `git update-index --skip-worktree`. EAS Build sees the
// committed file and the publishing machine sees the local one, so the two hash
// differently and no update would ever match a build. Nothing in it affects the
// native ABI — `channel` is compiled into the binary but controls routing, and
// changing it needs a rebuild regardless — so leave it out.
//
// .gitignore is a fingerprint input too (reason: bareGitIgnore), and the temp-commit
// dance that gets google-services.json past EAS's VCS client deletes a line from it.
// That made every build carry a runtime no normal working tree could reproduce
// (84c9dff7 built vs 53ad3ec1 published), so no update would ever have matched.
// Replacing the dance with an EAS file environment variable removes the need for
// this entry; until then, leave it out.
//
// app.config.js loads the telemetry check only on production EAS builds, and SDK 58
// hashes every file the config loads, so EAS and the publishing machine disagreed.
//
// The patches in `jsOnlyPatches` change only JS, so builds with and without them can
// share a runtime. Each is left out only while that holds: a patch that touches native
// code is hashed again and moves the runtime. Never throw here: Expo swallows a config
// error and drops every rule in this file.
//
// `extra.importantUpdate` in app.json changes with every important update
// (scripts/publish-important-update.cjs). It reaches phones in the update's manifest and
// never touches native code, but left in the hash it would give that very update a
// runtime no installed app has. It is taken out of the config before hashing.
//
// The rule behind all of these: never let a fingerprint input differ between machines
// or between the build state and the publish state.
//
// package.json `scripts` are a fingerprint input too (packageJson:scripts), so a
// dev-tooling edit moves the runtime: #7047 changed only `typecheck` (tsc -> tsgo),
// and from then on nothing published from main could reach the 2.1.0 store builds.
// Scripts never end up in the binary. postinstall's patches are hashed on their own
// (the `patches` source), and native dependencies are hashed through their
// autolinked module directories. So skip the whole section. Setting sourceSkips replaces the
// default (PackageJsonAndroidAndIosScriptsIfNotContainRun), which this covers.
const fs = require("fs");
const path = require("path");

const jsOnlyPatches = [
	"patches/expo-router+58.1.0.patch",
	"patches/react-native-worklets+0.13.0.patch",
	"patches/@react-native+virtualized-lists+0.88.2+002+android-drag.patch",
	"patches/react-native+0.88.2.patch",
	"patches/react-native-webview+14.0.1+002+hidden-bars.patch",
];

function changesOnlyJs(file) {
	try {
		const headers = fs.readFileSync(path.join(__dirname, file), "utf8").split("\n").filter((line) => line.startsWith("diff --git "));
		const jsOnly = /^diff --git a\/\S+\.(ts|tsx|js) b\/\S+\.(ts|tsx|js)$/;
		return headers.length > 0 && headers.every((line) => jsOnly.test(line));
	} catch {
		return false;
	}
}

function withoutImportantUpdate(contents) {
	try {
		const config = JSON.parse(contents.toString());
		if (config.extra?.importantUpdate === undefined) return contents;
		delete config.extra.importantUpdate;
		return JSON.stringify(config);
	} catch {
		return contents;
	}
}

/** @type {import('@expo/fingerprint').Config} */
module.exports = {
	ignorePaths: [
		"google-services.json",
		"node_modules/@react-native-masked-view/masked-view/android/src/main/AndroidManifest.xml",
		"eas.json",
		".gitignore",
		"scripts/check-production-telemetry.cjs",
		...jsOnlyPatches.filter(changesOnlyJs),
	],
	sourceSkips: ["PackageJsonScriptsAll"],
	fileHookTransform: (source, chunk) =>
		source.type === "contents" && source.id === "expoConfig" && chunk ? withoutImportantUpdate(chunk) : chunk,
};
