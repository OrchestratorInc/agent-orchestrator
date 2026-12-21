const { withMainActivity } = require("@expo/config-plugins");
const withSharing = require("expo-sharing/plugin/build/withShareExtension").default;

// Android reopens a task from Recents with the intent that started it, so a
// share that started the app would be read again as a new share.
const MARKER = "// ao: a share reopened from Recents is not a new share (withShareIntoTask)";
const REPLAYED_SHARE = `    ${MARKER}
    if ((intent.flags and android.content.Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0 &&
      (intent.action == android.content.Intent.ACTION_SEND || intent.action == android.content.Intent.ACTION_SEND_MULTIPLE)) {
      setIntent(android.content.Intent(android.content.Intent.ACTION_MAIN).addCategory(android.content.Intent.CATEGORY_LAUNCHER).setPackage(packageName))
    }
`;

/** MainActivity.kt no longer matches what this plugin patches; the code says which part. */
class ShareIntoTaskError extends Error {
	constructor(code, message) {
		super(`withShareIntoTask: ${message}`);
		this.name = "ShareIntoTaskError";
		this.code = code;
	}
}

/** MainActivity.kt with replayed shares dropped once, at the top of onCreate. */
function dropReplayedShare(contents) {
	if (contents.includes(MARKER)) return contents;
	const onCreate = /override fun onCreate\(savedInstanceState: Bundle\?\)\s*\{\n/;
	if (!onCreate.test(contents)) throw new ShareIntoTaskError("SHARE_INTO_TASK_NO_ONCREATE", "MainActivity.onCreate not found");
	return contents.replace(onCreate, (open) => `${open}${REPLAYED_SHARE}`);
}

// expo-sharing passes `scheme` on as one string, and this app has two: it gets the first.
function withShareIntoTask(config, props) {
	const { scheme } = config;
	const shared = withSharing({ ...config, scheme: Array.isArray(scheme) ? scheme[0] : scheme }, props);
	const patched = withMainActivity(shared, (mod) => {
		if (mod.modResults.language !== "kt") throw new ShareIntoTaskError("SHARE_INTO_TASK_NOT_KOTLIN", "expected a Kotlin MainActivity");
		mod.modResults.contents = dropReplayedShare(mod.modResults.contents);
		return mod;
	});
	return { ...patched, scheme };
}

module.exports = withShareIntoTask;
module.exports.dropReplayedShare = dropReplayedShare;
