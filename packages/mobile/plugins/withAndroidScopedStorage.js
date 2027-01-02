const { withAndroidManifest } = require("@expo/config-plugins");

// expo-media-library's own plugin sets requestLegacyExternalStorage on the
// Android app whatever its options say, though the module isn't linked there
// (see package.json) and nothing reads shared storage. Dropping it keeps
// Android 10 on scoped storage. Listed before expo-media-library in app.json:
// the plugin listed first changes the manifest last.

/** The manifest without the legacy storage flag. */
function dropLegacyStorage(manifest) {
	for (const application of manifest.manifest.application ?? []) delete application.$["android:requestLegacyExternalStorage"];
	return manifest;
}

function withAndroidScopedStorage(config) {
	return withAndroidManifest(config, (mod) => {
		mod.modResults = dropLegacyStorage(mod.modResults);
		return mod;
	});
}

module.exports = withAndroidScopedStorage;
module.exports.dropLegacyStorage = dropLegacyStorage;
