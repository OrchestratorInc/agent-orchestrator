const fs = require("node:fs");
const path = require("node:path");
const { AndroidConfig, withAndroidManifest, withDangerousMod } = require("@expo/config-plugins");

const META_DATA = "android.app.shortcuts";
const RESOURCE = "ao_shortcuts";
const ICON_BACKGROUND = "#0a0b0d";
const ICON_TINT = "#ffffff";
const PLAIN_ICON_TINT = "#0a0b0d";

function shortcutsXml(shortcuts, scheme, packageName) {
	return `<?xml version="1.0" encoding="utf-8"?>
<shortcuts xmlns:android="http://schemas.android.com/apk/res/android">
${shortcuts.map(({ id, path: route }) => `  <shortcut
    android:shortcutId="${id}"
    android:enabled="true"
    android:icon="@drawable/ao_shortcut_${id}"
    android:shortcutShortLabel="@string/ao_shortcut_${id}">
    <intent
      android:action="android.intent.action.VIEW"
      android:data="${scheme}:///${route}"
      android:targetClass="${packageName}.MainActivity"
      android:targetPackage="${packageName}" />
  </shortcut>`).join("\n")}
</shortcuts>
`;
}

function stringsXml(shortcuts) {
	return `<?xml version="1.0" encoding="utf-8"?>
<resources>
${shortcuts.map(({ id, label }) => `  <string name="ao_shortcut_${id}">${label}</string>`).join("\n")}
</resources>
`;
}

function iconXml(id) {
	return `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
  <background android:drawable="@color/ao_shortcut_background" />
  <foreground android:drawable="@drawable/ao_shortcut_${id}_glyph" />
</adaptive-icon>
`;
}

function glyphXml(pathData, tint) {
	return `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
  android:width="108dp" android:height="108dp" android:viewportWidth="54" android:viewportHeight="54">
  <group android:translateX="15" android:translateY="15">
    <path android:fillColor="${tint}" android:pathData="${pathData}" />
  </group>
</vector>
`;
}

function shortcutFiles(shortcuts, scheme, packageName) {
	return {
		[`xml/${RESOURCE}.xml`]: shortcutsXml(shortcuts, scheme, packageName),
		[`values/${RESOURCE}.xml`]: stringsXml(shortcuts),
		[`values/${RESOURCE}_colors.xml`]: `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n  <color name="ao_shortcut_background">${ICON_BACKGROUND}</color>\n</resources>\n`,
		...Object.fromEntries(shortcuts.flatMap(({ id, icon }) => [
			// Adaptive icons need Android 8.
			[`drawable-v26/ao_shortcut_${id}.xml`, iconXml(id)],
			[`drawable/ao_shortcut_${id}.xml`, glyphXml(icon, PLAIN_ICON_TINT)],
			[`drawable/ao_shortcut_${id}_glyph.xml`, glyphXml(icon, ICON_TINT)],
		])),
	};
}

/** The actions a long press on the app's icon offers, each opening one of its links. */
function withAndroidLauncherShortcuts(config, { shortcuts }) {
	const scheme = [config.scheme].flat()[0];
	const packageName = config.android?.package;
	if (!scheme || !packageName) throw new Error("withAndroidLauncherShortcuts: the app needs a scheme and an Android package");
	const withFiles = withDangerousMod(config, ["android", (mod) => {
		const res = path.join(mod.modRequest.platformProjectRoot, "app", "src", "main", "res");
		for (const [file, contents] of Object.entries(shortcutFiles(shortcuts, scheme, packageName))) {
			fs.mkdirSync(path.dirname(path.join(res, file)), { recursive: true });
			fs.writeFileSync(path.join(res, file), contents);
		}
		return mod;
	}]);
	return withAndroidManifest(withFiles, (mod) => {
		const activity = AndroidConfig.Manifest.getMainActivityOrThrow(mod.modResults);
		activity["meta-data"] = [
			...(activity["meta-data"] ?? []).filter((item) => item.$["android:name"] !== META_DATA),
			{ $: { "android:name": META_DATA, "android:resource": `@xml/${RESOURCE}` } },
		];
		return mod;
	});
}

module.exports = withAndroidLauncherShortcuts;
