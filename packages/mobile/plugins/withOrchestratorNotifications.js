const fs = require("node:fs");
const path = require("node:path");
const plist = require("@expo/plist").default;
const { withDangerousMod, withEntitlementsPlist, withInfoPlist, withXcodeProject } = require("@expo/config-plugins");

// iOS puts a sender's face on a push only from a notification service extension.
// Android's half is modules/orchestrator-notifications, which needs no plugin.
const TARGET = "OrchestratorNotifications";
const COMMUNICATION = "com.apple.developer.usernotifications.communication";
const MESSAGE_INTENT = "INSendMessageIntent";
const source = path.join(__dirname, "orchestrator-notifications", "NotificationService.swift");
const faces = path.join(__dirname, "..", "assets", "notification-faces", "drawable-nodpi");

const extensionInfo = {
	CFBundleDevelopmentRegion: "$(DEVELOPMENT_LANGUAGE)",
	CFBundleDisplayName: "$(PRODUCT_NAME)",
	CFBundleExecutable: "$(EXECUTABLE_NAME)",
	CFBundleIdentifier: "$(PRODUCT_BUNDLE_IDENTIFIER)",
	CFBundleInfoDictionaryVersion: "6.0",
	CFBundleName: "$(PRODUCT_NAME)",
	CFBundlePackageType: "XPC!",
	CFBundleShortVersionString: "$(MARKETING_VERSION)",
	CFBundleVersion: "$(CURRENT_PROJECT_VERSION)",
	NSExtension: {
		NSExtensionPointIdentifier: "com.apple.usernotifications.service",
		NSExtensionPrincipalClass: "$(PRODUCT_MODULE_NAME).NotificationService",
	},
};

function writeExtensionFiles(platformProjectRoot) {
	const target = path.join(platformProjectRoot, TARGET);
	fs.rmSync(target, { recursive: true, force: true });
	fs.mkdirSync(target, { recursive: true });
	fs.copyFileSync(source, path.join(target, "NotificationService.swift"));
	fs.cpSync(faces, path.join(target, "faces"), { recursive: true });
	fs.writeFileSync(path.join(target, "Info.plist"), plist.build(extensionInfo));
}

function addExtensionTarget(project, bundleIdentifier) {
	// addTarget records the app's dependency on the extension only where these sections exist.
	project.hash.project.objects.PBXTargetDependency ??= {};
	project.hash.project.objects.PBXContainerItemProxy ??= {};
	const target = project.addTarget(TARGET, "app_extension", TARGET, bundleIdentifier);
	project.addBuildPhase(["NotificationService.swift"], "PBXSourcesBuildPhase", "Sources", target.uuid);
	project.addBuildPhase([], "PBXFrameworksBuildPhase", "Frameworks", target.uuid);
	project.addBuildPhase(["faces"], "PBXResourcesBuildPhase", "Resources", target.uuid);
	const group = project.addPbxGroup(["NotificationService.swift", "faces"], TARGET, TARGET);
	project.addToPbxGroup(group.uuid, project.getFirstProject().firstProject.mainGroup);
	const folder = Object.values(project.pbxFileReferenceSection()).find((file) => file.path === "faces" || file.path === '"faces"');
	folder.lastKnownFileType = "folder";
	return target.pbxNativeTarget;
}

function syncExtensionTarget(project, { bundleIdentifier, buildNumber, version, deploymentTarget }) {
	const existing = project.pbxTargetByName(TARGET) ?? project.pbxTargetByName(`"${TARGET}"`);
	const target = existing ?? addExtensionTarget(project, bundleIdentifier);
	const configurations = project.pbxXCBuildConfigurationSection();
	const list = project.pbxXCConfigurationList()[target.buildConfigurationList];
	for (const { value } of list.buildConfigurations) {
		Object.assign(configurations[value].buildSettings, {
			CODE_SIGN_STYLE: "Automatic",
			CURRENT_PROJECT_VERSION: `"${buildNumber}"`,
			GENERATE_INFOPLIST_FILE: "NO",
			INFOPLIST_FILE: `"${TARGET}/Info.plist"`,
			IPHONEOS_DEPLOYMENT_TARGET: deploymentTarget,
			MARKETING_VERSION: `"${version}"`,
			PRODUCT_BUNDLE_IDENTIFIER: `"${bundleIdentifier}"`,
			SWIFT_VERSION: "5.0",
			TARGETED_DEVICE_FAMILY: '"1,2"',
		});
	}
}

function withExtensionCredentials(config, bundleIdentifier) {
	const ios = config.extra?.eas?.build?.experimental?.ios;
	const others = (ios?.appExtensions ?? []).filter((extension) => extension.targetName !== TARGET);
	return {
		...config,
		extra: {
			...config.extra,
			eas: {
				...config.extra?.eas,
				build: {
					...config.extra?.eas?.build,
					experimental: {
						...config.extra?.eas?.build?.experimental,
						ios: { ...ios, appExtensions: [...others, { targetName: TARGET, bundleIdentifier, entitlements: {} }] },
					},
				},
			},
		},
	};
}

function withOrchestratorNotifications(config) {
	const bundleIdentifier = `${config.ios.bundleIdentifier}.notifications`;
	let next = withExtensionCredentials(config, bundleIdentifier);
	next = withEntitlementsPlist(next, (mod) => {
		mod.modResults[COMMUNICATION] = true;
		return mod;
	});
	next = withInfoPlist(next, (mod) => {
		const types = mod.modResults.NSUserActivityTypes ?? [];
		mod.modResults.NSUserActivityTypes = types.includes(MESSAGE_INTENT) ? types : [...types, MESSAGE_INTENT];
		return mod;
	});
	next = withDangerousMod(next, ["ios", (mod) => {
		writeExtensionFiles(mod.modRequest.platformProjectRoot);
		return mod;
	}]);
	return withXcodeProject(next, (mod) => {
		syncExtensionTarget(mod.modResults, {
			bundleIdentifier,
			buildNumber: mod.ios?.buildNumber ?? "1",
			version: mod.version ?? "1.0",
			deploymentTarget: mod.modResults.getBuildProperty("IPHONEOS_DEPLOYMENT_TARGET", "Release") ?? "17.0",
		});
		return mod;
	});
}

module.exports = withOrchestratorNotifications;
