const fs = require("node:fs");
const path = require("node:path");
const { withDangerousMod } = require("@expo/config-plugins");

// A push names its orchestrator's character as an Android drawable
// (backend/internal/push/dispatcher.go), and FCM draws it as the notification icon.
const source = path.join(__dirname, "..", "assets", "icons", "orchestrators");

function copyOrchestratorNotificationIcons(platformProjectRoot) {
	const target = path.join(platformProjectRoot, "app", "src", "main", "res", "drawable-xxxhdpi");
	fs.mkdirSync(target, { recursive: true });
	for (const filename of fs.readdirSync(source).filter((name) => name.endsWith(".png"))) {
		fs.copyFileSync(path.join(source, filename), path.join(target, filename));
	}
}

function withOrchestratorNotificationIcons(config) {
	return withDangerousMod(config, ["android", (config) => {
		copyOrchestratorNotificationIcons(config.modRequest.platformProjectRoot);
		return config;
	}]);
}

module.exports = withOrchestratorNotificationIcons;
module.exports.copyOrchestratorNotificationIcons = copyOrchestratorNotificationIcons;
