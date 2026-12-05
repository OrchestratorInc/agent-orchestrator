// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
	detectCiEnvironment,
	detectInstallSource,
	launchCiVerdict,
	installDay,
	normalizeInstallSource,
	safeOsVersion,
	type InstallProbe,
} from "./install-environment";

const probe = (over: Partial<InstallProbe>): InstallProbe => ({
	platform: "darwin",
	isPackaged: true,
	execPath: "/Applications/Agent Orchestrator.app/Contents/MacOS/agent-orchestrator",
	env: {},
	exists: () => false,
	...over,
});

describe("detectInstallSource", () => {
	it("reports dev for an unpackaged build", () => {
		expect(detectInstallSource(probe({ isPackaged: false }))).toBe("dev");
	});
	it("tells a Homebrew cask from a dmg install", () => {
		expect(detectInstallSource(probe({}))).toBe("dmg");
		expect(detectInstallSource(probe({ exists: (f) => f === "/opt/homebrew/Caskroom/agent-orchestrator" }))).toBe("brew-cask");
		expect(detectInstallSource(probe({ exists: (f) => f === "/usr/local/Caskroom/agent-orchestrator" }))).toBe("brew-cask");
		// The receipt only counts for the bundle the cask installed: a copy
		// running from ~/.ao or Downloads on the same machine is not the cask's.
		const cask = (f: string) => f === "/opt/homebrew/Caskroom/agent-orchestrator";
		expect(detectInstallSource(probe({ exists: cask, execPath: "/Users/x/.ao/staging/Agent Orchestrator.app/Contents/MacOS/agent-orchestrator" }))).toBe("dmg");
		expect(detectInstallSource(probe({ exists: cask, execPath: "/Users/x/Downloads/Agent Orchestrator.app/Contents/MacOS/agent-orchestrator" }))).toBe("dmg");
		expect(detectInstallSource(probe({ exists: cask, execPath: "/Applications/Tools/Agent Orchestrator.app/Contents/MacOS/agent-orchestrator" }))).toBe("dmg");
		// A cask installed with --appdir=~/Applications still counts.
		expect(detectInstallSource(probe({ exists: cask, execPath: "/Users/x/Applications/Agent Orchestrator.app/Contents/MacOS/agent-orchestrator" }))).toBe("brew-cask");
	});
	it("reports exe on Windows", () => {
		expect(detectInstallSource(probe({ platform: "win32", execPath: "C:\\Users\\x\\AppData\\Local\\Programs\\ao\\agent-orchestrator.exe" }))).toBe("exe");
	});
	it("tells AppImage, deb and rpm apart on Linux", () => {
		const linux = { platform: "linux" as const, execPath: "/usr/lib/agent-orchestrator/agent-orchestrator" };
		expect(detectInstallSource(probe({ ...linux, env: { APPIMAGE: "/home/x/AO.AppImage" } }))).toBe("appimage");
		expect(detectInstallSource(probe({ ...linux, exists: (f) => f === "/var/lib/dpkg/info/agent-orchestrator.list" }))).toBe("deb");
		expect(detectInstallSource(probe(linux))).toBe("rpm");
		expect(detectInstallSource(probe({ platform: "linux", execPath: "/home/x/ao/agent-orchestrator" }))).toBeNull();
	});
});

describe("normalizeInstallSource", () => {
	it("keeps known values and never forwards free text", () => {
		expect(normalizeInstallSource("npm-bootstrap")).toBe("npm-bootstrap");
		expect(normalizeInstallSource("unknown")).toBe("unknown");
		expect(normalizeInstallSource(undefined)).toBe("unknown");
		expect(normalizeInstallSource("/Users/me/Downloads")).toBe("other");
	});
});

describe("detectCiEnvironment", () => {
	const none = () => false;
	it("classifies CI and containers independently", () => {
		expect(detectCiEnvironment({}, none)).toEqual({ isCi: false, isContainer: false });
		expect(detectCiEnvironment({ CI: "true" }, none)).toEqual({ isCi: true, isContainer: false });
		expect(detectCiEnvironment({ CI: "false" }, none)).toEqual({ isCi: false, isContainer: false });
		expect(detectCiEnvironment({ GITHUB_ACTIONS: "true" }, none)).toEqual({ isCi: true, isContainer: false });
		expect(detectCiEnvironment({}, (f) => f === "/.dockerenv")).toEqual({ isCi: false, isContainer: true });
		expect(detectCiEnvironment({ KUBERNETES_SERVICE_HOST: "10.0.0.1" }, none)).toEqual({ isCi: false, isContainer: true });
		expect(detectCiEnvironment({ CI: "true" }, (f) => f === "/.dockerenv")).toEqual({ isCi: true, isContainer: true });
	});
});

describe("installDay / safeOsVersion", () => {
	it("coarsens the install time to a UTC day", () => {
		expect(installDay("2026-10-20T23:59:59.123Z")).toBe("2026-10-20");
		expect(installDay("garbage")).toBeUndefined();
		expect(installDay(undefined)).toBeUndefined();
	});
	it("admits only version-shaped OS versions", () => {
		expect(safeOsVersion("15.1.2")).toBe("15.1.2");
		expect(safeOsVersion("my mac")).toBeUndefined();
	});
});

describe("launchCiVerdict", () => {
	const none = () => false;
	it("lets an explicit AO_TELEMETRY_CI win both ways", () => {
		expect(launchCiVerdict({ AO_TELEMETRY_CI: "on" }, none)).toBe(true);
		expect(launchCiVerdict({ AO_TELEMETRY_CI: "off", GITHUB_ACTIONS: "true" }, none)).toBe(false);
	});
	it("falls back to the CI variables when unset or malformed", () => {
		expect(launchCiVerdict({ GITHUB_ACTIONS: "true" }, none)).toBe(true);
		expect(launchCiVerdict({ AO_TELEMETRY_CI: "maybe" }, none)).toBe(false);
		expect(launchCiVerdict({}, none)).toBe(false);
	});
});
