import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MachOParseError } from "./makers/macho-archs";
import MakerNSIS from "./makers/maker-nsis";
import appPackage from "./package.json";

// postMake's dmg/zip branches only need to prove they call the right
// maker-dmg functions with the right gates; the functions' own behavior
// (sealDmg's credential matrix, verifyMacArtifact's script invocation) is
// covered by makers/maker-dmg.test.ts. Mocking the whole module keeps this
// suite from spawning codesign/xcrun/bash indirectly through the real chain.
// vi.mock's factory is hoisted above the rest of the file (including plain
// const declarations), so the mock fns themselves must go through vi.hoisted.
const { sealDmg, verifyDmg, verifyMacArtifact, isSigningConfigured, checkMacDmgLayout } = vi.hoisted(() => ({
	checkMacDmgLayout: vi.fn<(path: string) => Promise<void>>(async () => undefined),
	sealDmg: vi.fn<(path: string) => Promise<boolean>>(),
	verifyDmg: vi.fn<(path: string) => Promise<void>>(async () => undefined),
	verifyMacArtifact: vi.fn<(path: string) => Promise<void>>(async () => undefined),
	isSigningConfigured: vi.fn<() => boolean>(),
}));
vi.mock("./makers/maker-dmg", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./makers/maker-dmg")>();
	return { ...actual, sealDmg, verifyDmg, verifyMacArtifact, isSigningConfigured };
});
// The layout check mounts the dmg with hdiutil; its behavior is covered by
// scripts/build-mac-dmg.test.mjs and the mac-dmg-layout CI job.
vi.mock("./scripts/build-mac-dmg.mjs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./scripts/build-mac-dmg.mjs")>();
	return { ...actual, checkMacDmgLayout };
});

import config, { extraResourcesForPlatform, labelMacBundle, macSignOptionsForFile, WINDOWS_DISPLAY_NAME } from "./forge.config";

// Minimal synthetic Mach-O headers (thin little-endian + fat big-endian), the
// two on-disk layouts the signing selector must tell apart. Full parser
// coverage lives in makers/macho-archs.test.ts; here the fixtures exist so the
// per-file signing decision is exercised against real file bytes.
const CPU_TYPE_X86_64 = 0x01000007;
const CPU_TYPE_ARM64 = 0x0100000c;

function thinMachO(cputype: number): Buffer {
	const buffer = Buffer.alloc(16);
	buffer.writeUInt32LE(0xfeedfacf, 0);
	buffer.writeUInt32LE(cputype, 4);
	return buffer;
}

function fatMachO(entries: number[]): Buffer {
	const buffer = Buffer.alloc(8 + entries.length * 20);
	buffer.writeUInt32BE(0xcafebabe, 0);
	buffer.writeUInt32BE(entries.length, 4);
	entries.forEach((cputype, index) => {
		buffer.writeUInt32BE(cputype, 8 + index * 20);
	});
	return buffer;
}

function withHostArch<T>(arch: string, run: () => T): T {
	const descriptor = Object.getOwnPropertyDescriptor(process, "arch");
	Object.defineProperty(process, "arch", { get: () => arch, configurable: true });
	try {
		return run();
	} finally {
		if (descriptor) Object.defineProperty(process, "arch", descriptor);
	}
}

let fixtureDir: string;

// The nested Node must sit at the real bundle path shape: the endsWith gate
// and the content selector are two halves of one decision.
function acpNodeWith(contents: Buffer): string {
	const binDir = join(
		fixtureDir,
		"Agent Orchestrator.app",
		"Contents",
		"Resources",
		"acp-runtime",
		"node",
		"bin",
	);
	mkdirSync(binDir, { recursive: true });
	writeFileSync(join(binDir, "node"), contents);
	return join(binDir, "node");
}

beforeEach(() => {
	fixtureDir = mkdtempSync(join(tmpdir(), "forge-signing-"));
});

afterEach(() => {
	rmSync(fixtureDir, { recursive: true, force: true });
});

describe("native runtime resources", () => {
	it("fails packaging when the macOS helper was not copied into Resources", async () => {
		mkdirSync(join(fixtureDir, "AO.app", "Contents", "Resources"), { recursive: true });
		const hook = config.hooks?.postPackage;
		expect(hook).toBeTypeOf("function");
		if (typeof hook !== "function") return;
		await expect(hook(config, { platform: "darwin", arch: "arm64", outputPaths: [fixtureDir] })).rejects.toThrow("packaged macOS update helper missing");
	});

	it("bundles the native update helper only on macOS", () => {
		expect(extraResourcesForPlatform("darwin")).toContain("update-helper");
		for (const platform of ["darwin", "linux", "win32"] as const) {
			expect(extraResourcesForPlatform(platform)).toContain("browser-extension");
		}
		expect(extraResourcesForPlatform("linux")).not.toContain("update-helper");
		expect(extraResourcesForPlatform("win32")).not.toContain("update-helper");
	});

	it("ships the license notice of the presentation viewer's MPL-2.0 code on every platform", () => {
		for (const platform of ["darwin", "linux", "win32"] as const) {
			expect(extraResourcesForPlatform(platform)).toContain("assets/mtx-decompressor.LICENSE");
		}
		const notice = readFileSync(join(process.cwd(), "assets/mtx-decompressor.LICENSE"), "utf8");
		expect(notice).toContain("https://github.com/ChristopherVR/mtx-decompressor");
		expect(notice).toContain("Mozilla Public License Version 2.0");
	});

	it("bundles both menu bar wake icon resolutions", () => {
		expect(extraResourcesForPlatform("darwin")).toEqual(expect.arrayContaining([
			"assets/trayAwakeIconTemplate.png",
			"assets/trayAwakeIconTemplate@2x.png",
		]));
	});

	it("ships the Liquid Glass icon catalog only on macOS and names it in Info.plist", () => {
		expect(extraResourcesForPlatform("darwin")).toContain("assets/Assets.car");
		expect(extraResourcesForPlatform("linux")).not.toContain("assets/Assets.car");
		expect(extraResourcesForPlatform("win32")).not.toContain("assets/Assets.car");
		expect(config.packagerConfig?.extendInfo).toMatchObject({ CFBundleIconName: "AppIcon" });
		// The .icns stays as CFBundleIconFile for macOS before 26.
		expect(config.packagerConfig?.icon).toBe("assets/icon");
	});

	it("bundles the wake coordinator only on macOS", () => {
		expect(extraResourcesForPlatform("darwin")).toContain("wake-helper");
		expect(extraResourcesForPlatform("linux")).not.toContain("wake-helper");
		expect(extraResourcesForPlatform("win32")).not.toContain("wake-helper");
	});

	it("bundles the dictation helper only on macOS", () => {
		expect(extraResourcesForPlatform("darwin")).toContain("dictation-helper");
		expect(extraResourcesForPlatform("linux")).not.toContain("dictation-helper");
		expect(extraResourcesForPlatform("win32")).not.toContain("dictation-helper");
	});

	it("bundles cloudflared only on macOS", () => {
		expect(extraResourcesForPlatform("darwin")).toContain("cloudflared");
		expect(extraResourcesForPlatform("linux")).not.toContain("cloudflared");
		expect(extraResourcesForPlatform("win32")).not.toContain("cloudflared");
	});

	it("fails packaging when the Liquid Glass icon catalog was not copied into Resources", async () => {
		const resources = join(fixtureDir, "AO.app", "Contents", "Resources");
		mkdirSync(join(resources, "update-helper"), { recursive: true });
		mkdirSync(join(resources, "wake-helper"), { recursive: true });
		writeFileSync(join(resources, "update-helper", "ao-update-progress"), "");
		writeFileSync(join(resources, "wake-helper", "ao-wake"), "");
		const hook = config.hooks?.postPackage;
		if (typeof hook !== "function") throw new Error("postPackage hook missing");
		await expect(hook(config, { platform: "darwin", arch: "arm64", outputPaths: [fixtureDir] })).rejects.toThrow("packaged macOS app icon catalog missing");
	});

	it("fails packaging when cloudflared was not copied into Resources", async () => {
		const resources = join(fixtureDir, "AO.app", "Contents", "Resources");
		mkdirSync(join(resources, "update-helper"), { recursive: true });
		mkdirSync(join(resources, "wake-helper"), { recursive: true });
		writeFileSync(join(resources, "update-helper", "ao-update-progress"), "");
		writeFileSync(join(resources, "wake-helper", "ao-wake"), "");
		writeFileSync(join(resources, "Assets.car"), "");
		const dictationHelper = join(resources, "dictation-helper", "Orchestrator.app", "Contents", "MacOS");
		mkdirSync(dictationHelper, { recursive: true });
		writeFileSync(join(dictationHelper, "Orchestrator"), "");
		const hook = config.hooks?.postPackage;
		if (typeof hook !== "function") throw new Error("postPackage hook missing");
		await expect(hook(config, { platform: "darwin", arch: "arm64", outputPaths: [fixtureDir] })).rejects.toThrow("packaged cloudflared missing");
	});
});

describe.skipIf(process.platform === "win32")("Linux package metadata", () => {
	const load = createRequire(import.meta.url);
	let stagingDir = "";
	beforeEach(() => {
		stagingDir = mkdtempSync(join(tmpdir(), "ao-linux-package-"));
	});
	afterEach(() => rmSync(stagingDir, { recursive: true, force: true }));

	function installerFor(makerName: string, installerName: string, defaults: Record<string, unknown>) {
		const maker = config.makers?.find((entry) => "name" in entry && entry.name === makerName);
		if (!maker || !("config" in maker)) throw new Error(`${makerName} missing`);
		const { Installer } = load(installerName);
		const installer = new Installer({ ...(maker.config as object), logger: () => undefined });
		installer.defaults = {
			name: appPackage.name,
			description: appPackage.description,
			productDescription: appPackage.description,
			version: appPackage.version,
			revision: 1,
			arch: "x64",
			...defaults,
		};
		installer.generateOptions();
		installer.stagingDir = stagingDir;
		return installer;
	}

	it("requires ALSA and omits shared build-id links in the rpm spec", async () => {
		const installer = installerFor("@electron-forge/maker-rpm", "electron-installer-redhat", {
			requires: ["gtk3"],
			compressionLevel: 2,
			pre: undefined,
			post: undefined,
			preun: undefined,
			postun: undefined,
		});
		await installer.createSpec();
		const spec = readFileSync(installer.specPath, "utf8").split("\n");
		expect(spec).toContain("Requires: gtk3, libasound.so.2()(64bit)");
		expect(spec).toContain("License: MIT");
		expect(spec).toContain("%define _build_id_links none");
	});

	it("depends on ALSA under its old and new names in the deb control file", async () => {
		const installer = installerFor("@electron-forge/maker-deb", "electron-installer-debian", {
			depends: ["libgtk-3-0"],
			section: "utils",
			priority: "optional",
			size: 1,
		});
		await installer.createControl();
		const control = readFileSync(join(stagingDir, "DEBIAN", "control"), "utf8").split("\n");
		expect(control).toContain("Depends: libgtk-3-0, libasound2t64 | libasound2");
	});
});
