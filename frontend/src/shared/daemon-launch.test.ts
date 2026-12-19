// @vitest-environment node
import { describe, expect, it } from "vitest";
import { bundledDaemonIdentityError, bundledDaemonMissingMessage, resolveDaemonLaunch } from "./daemon-launch";

describe("resolveDaemonLaunch", () => {
	it("uses AO_DAEMON_COMMAND when configured", () => {
		expect(
			resolveDaemonLaunch({ AO_DAEMON_COMMAND: "/tmp/ao daemon" }, false, "/resources", "/app", "/home/user", "darwin"),
		).toEqual({
			command: "/tmp/ao daemon",
			args: [],
			cwd: "/app",
			shell: true,
			source: "configured",
		});
	});

	// A packaged app's appPath is app.asar, a file: spawning there fails ENOTDIR.
	it("runs AO_DAEMON_COMMAND from the home directory in a packaged macOS app", () => {
		expect(
			resolveDaemonLaunch(
				{ AO_DAEMON_COMMAND: "/tmp/ao daemon" },
				true,
				"/Applications/Agent Orchestrator.app/Contents/Resources",
				"/Applications/Agent Orchestrator.app/Contents/Resources/app.asar",
				"/Users/alice",
				"darwin",
			),
		).toEqual({
			command: "/tmp/ao daemon",
			args: [],
			cwd: "/Users/alice",
			shell: true,
			source: "configured",
		});
	});

	it("runs AO_DAEMON_COMMAND from the home directory in a packaged Windows app", () => {
		expect(
			resolveDaemonLaunch(
				{ AO_DAEMON_COMMAND: "C:\\tools\\ao.exe daemon" },
				true,
				"C:\\Program Files\\AO\\resources",
				"C:\\Program Files\\AO\\resources\\app.asar",
				"C:\\Users\\alice",
				"win32",
			),
		).toEqual({
			command: "C:\\tools\\ao.exe daemon",
			args: [],
			cwd: "C:\\Users\\alice",
			shell: true,
			source: "configured",
		});
	});

	it("uses the prebuilt daemon binary in non-Windows dev", () => {
		expect(resolveDaemonLaunch({}, false, "/resources", "/repo/frontend", "/home/user", "darwin")).toEqual({
			command: "/repo/frontend/daemon/ao",
			args: ["daemon"],
			cwd: "/repo/frontend",
			shell: false,
			source: "dev",
		});
	});

	it("uses the prebuilt daemon exe in Windows dev", () => {
		expect(resolveDaemonLaunch({}, false, "/resources", "C:\\repo\\frontend", "C:\\Users\\alice", "win32")).toEqual({
			command: "C:\\repo\\frontend/daemon/ao.exe",
			args: ["daemon"],
			cwd: "C:\\repo\\frontend",
			shell: false,
			source: "dev",
		});
	});

	it("uses the versioned daemon exe in Windows dev when build-daemon wrote one", () => {
		expect(
			resolveDaemonLaunch(
				{ AO_DEV_DAEMON_BINARY: "C:\\repo\\frontend\\daemon\\dev-123\\ao.exe" },
				false,
				"/resources",
				"C:\\repo\\frontend",
				"C:\\Users\\alice",
				"win32",
			),
		).toEqual({
			command: "C:\\repo\\frontend\\daemon\\dev-123\\ao.exe",
			args: ["daemon"],
			cwd: "C:\\repo\\frontend",
			shell: false,
			source: "dev",
		});
	});

	it("uses the bundled daemon binary for packaged macOS/Linux builds", () => {
		expect(
			resolveDaemonLaunch(
				{},
				true,
				"/Applications/Agent Orchestrator.app/Contents/Resources",
				"/app",
				"/Users/alice",
				"darwin",
			),
		).toEqual({
			command: "/Applications/Agent Orchestrator.app/Contents/Resources/daemon/ao",
			args: ["daemon"],
			cwd: "/Users/alice/.ao",
			shell: false,
			source: "bundled",
		});
	});

	it("uses the bundled daemon exe for packaged Windows builds", () => {
		expect(
			resolveDaemonLaunch(
				{},
				true,
				"C:\\Program Files\\AO\\resources",
				"C:\\Program Files\\AO\\resources\\app.asar",
				"C:\\Users\\alice",
				"win32",
			),
		).toEqual({
			command: "C:\\Program Files\\AO\\resources/daemon/ao.exe",
			args: ["daemon"],
			cwd: "C:\\Users\\alice/.ao",
			shell: false,
			source: "bundled",
		});
	});
});

describe("bundledDaemonIdentityError", () => {
	const samePath = (a: string, b: string): boolean => a === b;
	const appImage = "/home/user/Apps/agent-orchestrator.AppImage";
	// The bundled command under AppImage: a random FUSE mount, different per launch.
	const launchCommand = "/tmp/.mount_agent-mDQfUL/resources/daemon/ao";

	it("accepts the same install across two AppImage mounts (relaunch-to-update)", () => {
		const probe = {
			executablePath: "/tmp/.mount_agent-1Qs4N6/resources/daemon/ao",
			appImagePath: appImage,
		};
		expect(bundledDaemonIdentityError(probe, launchCommand, appImage, samePath)).toBeNull();
	});

	it("rejects a daemon from a different AppImage install", () => {
		const other = "/home/user/Apps/agent-orchestrator-nightly.AppImage";
		const probe = { executablePath: "/tmp/.mount_agent-1Qs4N6/resources/daemon/ao", appImagePath: other };
		expect(bundledDaemonIdentityError(probe, launchCommand, appImage, samePath)).toBe(
			`Another Orchestrator daemon is already running from ${other}; expected ${appImage}. Stop the other daemon before using this app.`,
		);
	});

	it("fails closed under AppImage when the daemon does not report its install identity", () => {
		const probe = { executablePath: "/tmp/.mount_agent-1Qs4N6/resources/daemon/ao" };
		expect(bundledDaemonIdentityError(probe, launchCommand, appImage, samePath)).toBe(
			"An older Orchestrator daemon is already running, but it does not report its install identity. Stop it and restart this app.",
		);
	});

	it("compares executable paths outside AppImage", () => {
		const command = "/opt/Agent Orchestrator/resources/daemon/ao";
		expect(bundledDaemonIdentityError({ executablePath: command }, command, undefined, samePath)).toBeNull();
		expect(bundledDaemonIdentityError({ executablePath: "/other/ao" }, command, undefined, samePath)).toBe(
			`Another Orchestrator daemon is already running from /other/ao; expected ${command}. Stop the other daemon before using this app.`,
		);
	});

	it("fails closed outside AppImage when the daemon does not report its binary path", () => {
		expect(bundledDaemonIdentityError({}, "/opt/ao/resources/daemon/ao", undefined, samePath)).toBe(
			"An older Orchestrator daemon is already running, but it does not report its binary path. Stop it and restart this app.",
		);
	});
});

describe("bundledDaemonMissingMessage", () => {
	it("tells an installed app to reinstall, not to rebuild", () => {
		const message = bundledDaemonMissingMessage("/Applications/Orchestrator.app/Contents/Resources/daemon/ao", "darwin");
		expect(message).toContain("Reinstall Orchestrator");
		expect(message).not.toMatch(/rebuild|npm/i);
		expect(message).not.toContain("antivirus");
	});

	it("names the quarantined executable on Windows", () => {
		expect(bundledDaemonMissingMessage("C:\\Program Files\\Orchestrator\\resources\\daemon\\ao.exe", "win32")).toContain("antivirus software quarantined ao.exe");
	});
});
