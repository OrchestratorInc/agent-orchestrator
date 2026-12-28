const { withMainActivity } = require("@expo/config-plugins");

// The Orchestrator sign-in comes back to ao-app://callback from a Custom Tab
// (lib/account.ts). When Android reclaimed the app while the browser was open,
// the callback reaches a recreated MainActivity through onNewIntent before
// React Native is running, and React Native drops a new intent that arrives
// before its context exists. Its initial URL still reads the activity's first
// intent (the launcher's), so the sign-in never learned it had come back.
// Keeping the newest intent as the activity's own is what Android documents
// for a singleTask activity, and makes Linking.getInitialURL() return the URL
// that actually brought the app up.

const MARKER = "// ao: keep the newest intent (withAndroidKeepNewIntent)";
const OVERRIDE = `  ${MARKER}
  override fun onNewIntent(intent: android.content.Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
  }
`;

/** MainActivity.kt with the onNewIntent override added once, at the top of the class. */
function addKeepNewIntent(contents) {
	if (contents.includes(MARKER)) return contents;
	const classOpen = /class MainActivity\s*:\s*ReactActivity\(\)\s*\{\n/;
	if (!classOpen.test(contents)) throw new Error("withAndroidKeepNewIntent: MainActivity class not found");
	if (/override fun onNewIntent\(/.test(contents)) throw new Error("withAndroidKeepNewIntent: MainActivity already overrides onNewIntent");
	return contents.replace(classOpen, (open) => `${open}${OVERRIDE}\n`);
}

function withAndroidKeepNewIntent(config) {
	return withMainActivity(config, (mod) => {
		if (mod.modResults.language !== "kt") throw new Error("withAndroidKeepNewIntent: expected a Kotlin MainActivity");
		mod.modResults.contents = addKeepNewIntent(mod.modResults.contents);
		return mod;
	});
}

module.exports = withAndroidKeepNewIntent;
module.exports.addKeepNewIntent = addKeepNewIntent;
