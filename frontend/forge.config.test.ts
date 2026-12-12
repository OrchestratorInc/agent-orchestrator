import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

import config, {
	copyPackagedQuickJSRuntime,
	extraResourcesForPlatform,
	labelMacBundle,
	macSignOptionsForFile,
	verifyPackagedBrowserEngine,
	WINDOWS_DISPLAY_NAME,
} from "./forge.config";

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

	it.each(["darwin", "linux"] as const)("bundles tmux on %s", (platform) => {
		expect(extraResourcesForPlatform(platform)).toContain("tmux");
	});

	it("does not bundle tmux on Windows", () => {
		expect(extraResourcesForPlatform("win32")).not.toContain("tmux");
	});
});

type MacSignOptions = {
	identity?: string;
	optionsForFile?: typeof macSignOptionsForFile;
};

async function loadMacSignOptions(env: {
	APPLE_SIGNING_IDENTITY?: string;
	CSC_LINK?: string;
}): Promise<MacSignOptions | undefined> {
	vi.stubEnv("APPLE_SIGNING_IDENTITY", env.APPLE_SIGNING_IDENTITY ?? "");
	vi.stubEnv("CSC_LINK", env.CSC_LINK ?? "");
	vi.resetModules();
	const { default: envConfig } = await import("./forge.config");
	return envConfig.packagerConfig?.osxSign as MacSignOptions | undefined;
}

afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetModules();
	sealDmg.mockReset();
	verifyDmg.mockReset().mockImplementation(async () => undefined);
	verifyMacArtifact.mockReset().mockImplementation(async () => undefined);
	isSigningConfigured.mockReset();
	checkMacDmgLayout.mockReset().mockImplementation(async () => undefined);
});

describe("macOS signing", () => {
	const NODE_ENTITLEMENTS = [
		"com.apple.security.cs.allow-jit",
		"com.apple.security.cs.allow-unsigned-executable-memory",
	];

	it("allows the bundled Node runtime to execute V8 JIT code on Intel Macs", () => {
		expect(macSignOptionsForFile(acpNodeWith(thinMachO(CPU_TYPE_X86_64)))).toEqual({
			entitlements: NODE_ENTITLEMENTS,
		});
	});

	it("keeps the override for a universal binary carrying an x86_64 slice", () => {
		expect(macSignOptionsForFile(acpNodeWith(fatMachO([CPU_TYPE_X86_64, CPU_TYPE_ARM64])))).toEqual({
			entitlements: NODE_ENTITLEMENTS,
		});
	});

	it("lets the dictation helper bundle and its executable record audio", () => {
		const helper = "/Applications/Orchestrator.app/Contents/Resources/dictation-helper/Orchestrator.app";
		const audio = { entitlements: ["com.apple.security.device.audio-input"] };
		expect(macSignOptionsForFile(helper)).toEqual(audio);
		expect(macSignOptionsForFile(`${helper}/Contents/MacOS/Orchestrator`)).toEqual(audio);
	});

	it("gives the app the dictation helper's usage strings", () => {
		// Signed and nested in the app, the helper is checked against the app's
		// Info.plist; a missing speech string makes macOS kill it.
		expect(config.packagerConfig?.extendInfo).toMatchObject({
			NSSpeechRecognitionUsageDescription: expect.any(String),
			NSMicrophoneUsageDescription: expect.any(String),
		});
	});

	it("keeps electron-osx-sign defaults for every other bundle file", () => {
		const foreign = join(fixtureDir, "elsewhere", "agent-orchestrator");
		mkdirSync(join(fixtureDir, "elsewhere"), { recursive: true });
		writeFileSync(foreign, thinMachO(CPU_TYPE_X86_64));
		expect(macSignOptionsForFile(foreign)).toEqual({});
	});

	it("keeps the narrower default JIT entitlement when the binary has no x86_64 slice", () => {
		expect(macSignOptionsForFile(acpNodeWith(thinMachO(CPU_TYPE_ARM64)))).toEqual({});
		expect(macSignOptionsForFile(acpNodeWith(fatMachO([CPU_TYPE_ARM64])))).toEqual({});
	});

	it("fails the signing pass when the file cannot be parsed", () => {
		expect(() => macSignOptionsForFile(acpNodeWith(Buffer.from("garbage header")))).toThrow(
			MachOParseError,
		);
		expect(() =>
			macSignOptionsForFile(acpNodeWith(Buffer.from([0xcf, 0xfa, 0xed, 0xfe]))),
		).toThrow(MachOParseError);
	});

	it("never consults the host architecture", () => {
		const acpNode = acpNodeWith(thinMachO(CPU_TYPE_ARM64));
		const fromX64Host = withHostArch("x64", () => macSignOptionsForFile(acpNode));
		const fromArm64Host = withHostArch("arm64", () => macSignOptionsForFile(acpNode));
		const fromAbsurdHost = withHostArch("ppc64", () => macSignOptionsForFile(acpNode));
		expect(fromX64Host).toEqual({});
		expect(fromArm64Host).toEqual({});
		expect(fromAbsurdHost).toEqual({});
	});

	it.each([
		{
			name: "an explicit signing identity",
			env: { APPLE_SIGNING_IDENTITY: "Developer ID Application: AO (TEAMID)" },
			identity: "Developer ID Application: AO (TEAMID)",
		},
		{
			name: "a CSC_LINK certificate",
			env: { CSC_LINK: "base64-certificate" },
			identity: undefined,
		},
	])("wires the per-file override when signing with $name", async ({ env, identity }) => {
		const signOptions = await loadMacSignOptions(env);

		expect(signOptions?.identity).toBe(identity);
		expect(signOptions?.optionsForFile).toEqual(expect.any(Function));
	});

	it("leaves unsigned local packages unsigned", async () => {
		await expect(loadMacSignOptions({})).resolves.toBeUndefined();
	});
});

describe("postMake artifact verification", () => {
	// #3879: a valid outer seal did not prove the bundled Intel ACP Node could
	// actually run JavaScript. The dmg branch already ran verify-mac-artifact.sh
	// through sealDmg/verifyDmg; these cases prove the zip branch — the artifact
	// electron-updater installs auto-updates from, and per-arch what CI ships
	// for x64 — gets the same nested-Node check instead of shipping unverified.
	function darwinResult(artifacts: string[]) {
		return [{ artifacts, packageJSON: {}, platform: "darwin" as const, arch: "x64" as const }];
	}

	it("verifies a signed zip with the canonical script, gated on isSigningConfigured", async () => {
		isSigningConfigured.mockReturnValue(true);
		const makeResults = darwinResult(["/out/make/zip/agent-orchestrator-darwin-x64.zip"]);

		await config.hooks?.postMake?.({} as never, makeResults);

		expect(verifyMacArtifact).toHaveBeenCalledWith("/out/make/zip/agent-orchestrator-darwin-x64.zip");
	});

	it("skips zip verification for an unsigned local build", async () => {
		isSigningConfigured.mockReturnValue(false);
		const makeResults = darwinResult(["/out/make/zip/agent-orchestrator-darwin-x64.zip"]);

		await config.hooks?.postMake?.({} as never, makeResults);

		expect(verifyMacArtifact).not.toHaveBeenCalled();
	});

	it("still seals and verifies the dmg through the existing sealDmg/verifyDmg path", async () => {
		isSigningConfigured.mockReturnValue(true);
		sealDmg.mockResolvedValue(true);
		const makeResults = darwinResult(["/out/make/app.dmg"]);

		await config.hooks?.postMake?.({} as never, makeResults);

		expect(sealDmg).toHaveBeenCalledWith("/out/make/app.dmg");
		expect(verifyDmg).toHaveBeenCalledWith("/out/make/app.dmg");
		expect(verifyMacArtifact).not.toHaveBeenCalled();
	});

	// A dmg without its install window layout must fail the build, before any
	// signing or notarization time is spent on it, signed or not.
	it("checks the dmg layout before sealing and stops the build when it is missing", async () => {
		const makeResults = darwinResult(["/out/make/app.dmg"]);
		await config.hooks?.postMake?.({} as never, makeResults);
		expect(checkMacDmgLayout).toHaveBeenCalledWith("/out/make/app.dmg");
		expect(checkMacDmgLayout.mock.invocationCallOrder[0]).toBeLessThan(sealDmg.mock.invocationCallOrder[0]);

		sealDmg.mockClear();
		checkMacDmgLayout.mockRejectedValueOnce(new Error("no usable install window layout"));
		await expect(config.hooks?.postMake?.({} as never, makeResults)).rejects.toThrow(/install window layout/);
		expect(sealDmg).not.toHaveBeenCalled();
	});

	it("verifies both the dmg and the zip when a make run produces both", async () => {
		isSigningConfigured.mockReturnValue(true);
		sealDmg.mockResolvedValue(true);
		const makeResults = darwinResult([
			"/out/make/zip/agent-orchestrator-darwin-x64.zip",
			"/out/make/app.dmg",
		]);

		await config.hooks?.postMake?.({} as never, makeResults);

		expect(verifyMacArtifact).toHaveBeenCalledWith("/out/make/zip/agent-orchestrator-darwin-x64.zip");
		expect(verifyDmg).toHaveBeenCalledWith("/out/make/app.dmg");
	});

	it("never verifies non-darwin artifacts", async () => {
		const makeResults = [
			{
				artifacts: ["/out/make/agent-orchestrator.exe"],
				packageJSON: {},
				platform: "win32" as const,
				arch: "x64" as const,
			},
		];

		await config.hooks?.postMake?.({} as never, makeResults);

		expect(sealDmg).not.toHaveBeenCalled();
		expect(verifyDmg).not.toHaveBeenCalled();
		expect(verifyMacArtifact).not.toHaveBeenCalled();
	});
});

describe("Windows app labels", () => {
	it("matches the installer display name without renaming the executable or bundle", async () => {
		expect(WINDOWS_DISPLAY_NAME).toBe("Orchestrator.inc");
		expect(appPackage.author).toBe(WINDOWS_DISPLAY_NAME);
		expect(config.packagerConfig?.win32metadata).toEqual({
			FileDescription: WINDOWS_DISPLAY_NAME,
			InternalName: WINDOWS_DISPLAY_NAME,
			ProductName: WINDOWS_DISPLAY_NAME,
		});
		const windowsInstaller = config.makers?.find((maker) => maker instanceof MakerNSIS);
		await windowsInstaller?.prepareConfig("x64");
		expect(windowsInstaller?.config.productName).toBe(WINDOWS_DISPLAY_NAME);
		expect(windowsInstaller?.config.appId).toBe("dev.agent-orchestrator.desktop");
		expect(appPackage.name).toBe("agent-orchestrator");
		expect(appPackage.productName).toBe("Orchestrator");
		expect(config.packagerConfig?.executableName).toBe("agent-orchestrator");
		expect(config.packagerConfig?.name).toBe("Agent Orchestrator");
		expect(config.packagerConfig?.appBundleId).toBe("dev.agent-orchestrator.desktop");
	});
});

describe("Linux package maintainer", () => {
	it("uses the publisher label from package metadata", () => {
		const makers = config.makers as Array<{
			name?: string;
			config?: { options?: { maintainer?: string } };
		}>;
		const deb = makers.find((maker) => maker.name === "@electron-forge/maker-deb");
		expect(deb?.config?.options?.maintainer).toBe(appPackage.author);
	});

	// package.json "description" becomes the Linux .desktop Comment= and the
	// deb/rpm package description, which app menus show to users (#7834).
	it("keeps the Linux menu description and category user-facing", () => {
		expect(appPackage.description).toBeTruthy();
		expect(appPackage.description).not.toMatch(/electron|typescript|frontend|rewrite/i);

		const makers = config.makers as Array<{
			name?: string;
			config?: { options?: { categories?: string[] } };
		}>;
		for (const name of ["@electron-forge/maker-deb", "@electron-forge/maker-rpm"]) {
			const maker = makers.find((candidate) => candidate.name === name);
			expect(maker?.config?.options?.categories).toEqual(["Development"]);
		}
	});
});

describe("packaged authentication callback registration", () => {
	it("declares ao-app and ao in the macOS bundle and Linux package metadata", () => {
		expect(config.packagerConfig?.protocols).toEqual([
			{
				name: "Orchestrator authentication callback",
				schemes: ["ao-app"],
			},
			{
				name: "Orchestrator session link",
				schemes: ["ao"],
			},
		]);

		const makers = config.makers as Array<{
			name?: string;
			config?: { options?: { mimeType?: string[] } };
		}>;
		for (const name of [
			"@electron-forge/maker-deb",
			"@electron-forge/maker-rpm",
		]) {
			const maker = makers.find((candidate) => candidate.name === name);
			expect(maker?.config?.options?.mimeType).toEqual([
				"x-scheme-handler/ao-app",
				"x-scheme-handler/ao",
			]);
		}
	});
});

describe("packaged native dependencies", () => {
	it("keeps the SQLite runtime available to the Vite main bundle", () => {
		const ignore = config.packagerConfig?.ignore;
		expect(ignore).toBeTypeOf("function");
		if (typeof ignore !== "function") return;

		expect(ignore("/.vite/build/main.js")).toBe(false);
		expect(ignore("/.vite/build/browser-repl-worker.js")).toBe(false);
		// Release source maps go to Sentry, never into the app.
		expect(ignore("/.vite/build/main.js.map")).toBe(true);
		expect(ignore("/.vite/renderer/main_window/assets/index-RzpjvxTk.js.map")).toBe(true);
		expect(ignore("/.vite/renderer/main_window/assets/index-RzpjvxTk.js")).toBe(false);
		expect(ignore("/node_modules")).toBe(false);
		expect(ignore("/node_modules/better-sqlite3/build/Release/better_sqlite3.node")).toBe(false);
		expect(ignore("/node_modules/bindings/bindings.js")).toBe(false);
		expect(ignore("/node_modules/file-uri-to-path/index.js")).toBe(false);
		expect(ignore("/node_modules/quickjs-emscripten/dist/index.js")).toBe(true);
		expect(ignore("/node_modules/quickjs-emscripten-core/dist/index.js")).toBe(false);
		expect(ignore("/node_modules/quickjs-emscripten-core/package.json")).toBe(false);
		expect(ignore("/node_modules/quickjs-emscripten-core/LICENSE")).toBe(false);
		expect(ignore("/node_modules/quickjs-emscripten-core/dist/index.js.map")).toBe(true);
		expect(ignore("/node_modules/quickjs-emscripten-core/dist/index.d.ts")).toBe(true);
		expect(ignore("/node_modules/quickjs-emscripten-core/dist/index.d.mts")).toBe(true);
		expect(ignore("/node_modules/quickjs-emscripten-core/README.md")).toBe(true);
		expect(ignore("/node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm")).toBe(false);
		expect(ignore("/node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.cjs")).toBe(false);
		expect(ignore("/node_modules/@jitl/quickjs-wasmfile-release-sync/LICENSE")).toBe(false);
		expect(ignore("/node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.browser.mjs")).toBe(true);
		expect(ignore("/node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.cloudflare.cjs")).toBe(true);
		expect(ignore("/node_modules/@jitl/quickjs-wasmfile-release-sync/dist/index.js.map")).toBe(true);
		expect(ignore("/node_modules/@jitl/quickjs-wasmfile-release-sync/dist/index.d.ts")).toBe(true);
		expect(ignore("/node_modules/@jitl/quickjs-wasmfile-release-sync/README.md")).toBe(true);
		expect(ignore("/node_modules/react/index.js")).toBe(true);
		expect(ignore("/src/main.ts")).toBe(true);
		expect(config.packagerConfig?.asar).toEqual({
			unpack: "browser-repl-worker.js",
			unpackDir: "{node_modules/quickjs-emscripten-core,node_modules/@jitl}",
		});
		expect(config.hooks?.prePackage).toBeTypeOf("function");
	});
});

describe("macOS bundle display label", () => {
	let buildPath: string;
	beforeEach(() => {
		buildPath = mkdtempSync(join(tmpdir(), "ao-label-"));
	});
	afterEach(() => rmSync(buildPath, { recursive: true, force: true }));

	it("labels the bundle the packager builds and copies the label into every lproj", () => {
		const packagerName = config.packagerConfig?.name;
		expect(packagerName).toBeTypeOf("string");
		const resources = join(buildPath, `${packagerName}.app`, "Contents", "Resources");
		for (const locale of ["en", "fr", "zh_CN"]) mkdirSync(join(resources, `${locale}.lproj`), { recursive: true });
		writeFileSync(join(resources, "en.lproj", "InfoPlist.strings"), 'CFBundleDisplayName = "Orchestrator";\n');
		writeFileSync(join(resources, "fr.lproj", "InfoPlist.strings"), "stale");

		const setDisplayName = vi.fn();
		labelMacBundle(buildPath, setDisplayName);

		expect(setDisplayName).toHaveBeenCalledWith(
			join(buildPath, `${packagerName}.app`, "Contents", "Info.plist"),
			packagerName,
		);
		for (const locale of ["en", "fr", "zh_CN"]) {
			expect(readFileSync(join(resources, `${locale}.lproj`, "InfoPlist.strings"), "utf8")).toBe(
				'CFBundleDisplayName = "Orchestrator";\n',
			);
		}
	});

	it("fails when the packaged bundle is missing instead of silently skipping the label", () => {
		expect(() => labelMacBundle(buildPath, vi.fn())).toThrow();
	});
});

describe("verifyPackagedBrowserEngine", () => {
	let buildPath: string;
	beforeEach(() => {
		buildPath = mkdtempSync(join(tmpdir(), "ao-engine-verify-"));
	});
	afterEach(() => rmSync(buildPath, { recursive: true, force: true }));

	function seedValidPrivateEngine(root: string, workerFile = "browser-repl-worker.js") {
		mkdirSync(join(root, "node_modules", "quickjs-emscripten-core"), { recursive: true });
		writeFileSync(
			join(root, "node_modules", "quickjs-emscripten-core", "package.json"),
			JSON.stringify({ name: "quickjs-emscripten-core" }),
		);
		mkdirSync(join(root, "node_modules", "@jitl", "quickjs-wasmfile-release-sync", "dist"), {
			recursive: true,
		});
		writeFileSync(
			join(
				root,
				"node_modules",
				"@jitl",
				"quickjs-wasmfile-release-sync",
				"dist",
				"emscripten-module.wasm",
			),
			Buffer.from([0x00, 0x61, 0x73, 0x6d]),
		);
		mkdirSync(join(root, ".vite", "build"), { recursive: true });
		writeFileSync(
			join(root, ".vite", "build", workerFile),
			`// real QuickJS worker bundle\n${"x".repeat(25_000)}\n`,
		);
	}

	it("is a no-op for OSS builds when private engine is not required", () => {
		expect(() => verifyPackagedBrowserEngine(buildPath, false)).not.toThrow();
	});

	it("passes when the private QuickJS runtime and worker bundle are packaged", () => {
		seedValidPrivateEngine(buildPath);
		expect(() => verifyPackagedBrowserEngine(buildPath, true)).not.toThrow();
	});

	it("accepts a .mjs worker bundle as well as .js", () => {
		seedValidPrivateEngine(buildPath, "browser-repl-worker.mjs");
		expect(() => verifyPackagedBrowserEngine(buildPath, true)).not.toThrow();
	});

	it("rejects builds missing the QuickJS WASM module", () => {
		seedValidPrivateEngine(buildPath);
		rmSync(
			join(
				buildPath,
				"node_modules",
				"@jitl",
				"quickjs-wasmfile-release-sync",
				"dist",
				"emscripten-module.wasm",
			),
		);
		expect(() => verifyPackagedBrowserEngine(buildPath, true)).toThrow(/emscripten-module\.wasm/);
	});

	it("rejects builds missing quickjs-emscripten-core", () => {
		seedValidPrivateEngine(buildPath);
		rmSync(join(buildPath, "node_modules", "quickjs-emscripten-core", "package.json"));
		expect(() => verifyPackagedBrowserEngine(buildPath, true)).toThrow(/quickjs-emscripten-core/);
	});

	it("rejects builds when umbrella quickjs-emscripten package is present", () => {
		seedValidPrivateEngine(buildPath);
		mkdirSync(join(buildPath, "node_modules", "quickjs-emscripten"), { recursive: true });
		expect(() => verifyPackagedBrowserEngine(buildPath, true)).toThrow(/umbrella package/);
	});

	it("rejects a stub worker bundle that is too small or contains BROWSER_ENGINE_UNAVAILABLE", () => {
		seedValidPrivateEngine(buildPath);
		const worker = join(buildPath, ".vite", "build", "browser-repl-worker.js");
		writeFileSync(worker, "export {};\n");
		expect(() => verifyPackagedBrowserEngine(buildPath, true)).toThrow(/too small/);

		writeFileSync(
			worker,
			`const code = "BROWSER_ENGINE_UNAVAILABLE";\n${"x".repeat(25_000)}\n`,
		);
		expect(() => verifyPackagedBrowserEngine(buildPath, true)).toThrow(/BROWSER_ENGINE_UNAVAILABLE/);

		rmSync(worker);
		expect(() => verifyPackagedBrowserEngine(buildPath, true)).toThrow(/missing bundled REPL worker/);
	});
});

describe("copyPackagedQuickJSRuntime", () => {
	let sourceRoot: string;
	let buildPath: string;
	beforeEach(() => {
		sourceRoot = mkdtempSync(join(tmpdir(), "ao-quickjs-src-"));
		buildPath = mkdtempSync(join(tmpdir(), "ao-quickjs-build-"));
	});
	afterEach(() => {
		rmSync(sourceRoot, { recursive: true, force: true });
		rmSync(buildPath, { recursive: true, force: true });
	});

	function seedStagedSource(root: string) {
		mkdirSync(join(root, "node_modules", "quickjs-emscripten-core", "dist"), { recursive: true });
		writeFileSync(
			join(root, "node_modules", "quickjs-emscripten-core", "package.json"),
			JSON.stringify({ name: "quickjs-emscripten-core" }),
		);
		writeFileSync(
			join(root, "node_modules", "quickjs-emscripten-core", "dist", "index.cjs"),
			"module.exports = {};\n",
		);
		writeFileSync(
			join(root, "node_modules", "quickjs-emscripten-core", "dist", "index.d.ts"),
			"export {};\n",
		);
		writeFileSync(
			join(root, "node_modules", "quickjs-emscripten-core", "dist", "index.cjs.map"),
			"{}\n",
		);
		writeFileSync(
			join(root, "node_modules", "quickjs-emscripten-core", "README.md"),
			"# docs\n",
		);
		mkdirSync(join(root, "node_modules", "@jitl", "quickjs-wasmfile-release-sync", "dist"), {
			recursive: true,
		});
		writeFileSync(
			join(root, "node_modules", "@jitl", "quickjs-wasmfile-release-sync", "package.json"),
			JSON.stringify({ name: "@jitl/quickjs-wasmfile-release-sync" }),
		);
		writeFileSync(
			join(
				root,
				"node_modules",
				"@jitl",
				"quickjs-wasmfile-release-sync",
				"dist",
				"emscripten-module.wasm",
			),
			Buffer.from([0x00, 0x61, 0x73, 0x6d]),
		);
		writeFileSync(
			join(
				root,
				"node_modules",
				"@jitl",
				"quickjs-wasmfile-release-sync",
				"dist",
				"index.browser.js",
			),
			"export {};\n",
		);
		writeFileSync(
			join(
				root,
				"node_modules",
				"@jitl",
				"quickjs-wasmfile-release-sync",
				"dist",
				"index.cloudflare.js",
			),
			"export {};\n",
		);
		// Umbrella package and unrelated @jitl package must never be copied.
		mkdirSync(join(root, "node_modules", "quickjs-emscripten"), { recursive: true });
		writeFileSync(join(root, "node_modules", "quickjs-emscripten", "package.json"), "{}");
		mkdirSync(join(root, "node_modules", "@jitl", "unrelated-pkg"), { recursive: true });
		writeFileSync(join(root, "node_modules", "@jitl", "unrelated-pkg", "package.json"), "{}");
	}

	it("restores staged QuickJS runtime after Packager pruning, filters non-runtime files, and passes verification", () => {
		seedStagedSource(sourceRoot);
		mkdirSync(join(buildPath, ".vite", "build"), { recursive: true });
		writeFileSync(
			join(buildPath, ".vite", "build", "browser-repl-worker.js"),
			`// bundled private worker\n${"x".repeat(25_000)}\n`,
		);

		// Simulate Electron Packager having pruned node_modules before packageAfterPrune runs.
		expect(existsSync(join(buildPath, "node_modules", "quickjs-emscripten-core"))).toBe(false);

		copyPackagedQuickJSRuntime(sourceRoot, buildPath, true);

		expect(() => verifyPackagedBrowserEngine(buildPath, true)).not.toThrow();
		expect(existsSync(join(buildPath, "node_modules", "quickjs-emscripten-core", "dist", "index.cjs"))).toBe(true);
		expect(existsSync(join(buildPath, "node_modules", "quickjs-emscripten-core", "dist", "index.d.ts"))).toBe(false);
		expect(existsSync(join(buildPath, "node_modules", "quickjs-emscripten-core", "dist", "index.cjs.map"))).toBe(false);
		expect(existsSync(join(buildPath, "node_modules", "quickjs-emscripten-core", "README.md"))).toBe(false);
		expect(
			existsSync(
				join(
					buildPath,
					"node_modules",
					"@jitl",
					"quickjs-wasmfile-release-sync",
					"dist",
					"index.browser.js",
				),
			),
		).toBe(false);
		expect(
			existsSync(
				join(
					buildPath,
					"node_modules",
					"@jitl",
					"quickjs-wasmfile-release-sync",
					"dist",
					"index.cloudflare.js",
				),
			),
		).toBe(false);
		expect(existsSync(join(buildPath, "node_modules", "quickjs-emscripten"))).toBe(false);
		expect(existsSync(join(buildPath, "node_modules", "@jitl", "unrelated-pkg"))).toBe(false);
	});

	it("is a no-op for OSS builds when private engine is not required", () => {
		const savedEnginePath = process.env.AO_BROWSER_ENGINE_PATH;
		delete process.env.AO_BROWSER_ENGINE_PATH;
		try {
			seedStagedSource(sourceRoot);
			copyPackagedQuickJSRuntime(sourceRoot, buildPath, false);
			expect(existsSync(join(buildPath, "node_modules", "quickjs-emscripten-core"))).toBe(false);
			expect(existsSync(join(buildPath, "node_modules", "@jitl"))).toBe(false);
		} finally {
			if (savedEnginePath !== undefined) process.env.AO_BROWSER_ENGINE_PATH = savedEnginePath;
		}
	});
});

describe("external AO_BROWSER_ENGINE_PATH dev worker resolution", () => {
	let tempRoot: string;
	const savedEnginePath = process.env.AO_BROWSER_ENGINE_PATH;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "ao-ext-engine-"));
		delete process.env.AO_BROWSER_ENGINE_PATH;
	});

	afterEach(() => {
		if (savedEnginePath === undefined) {
			delete process.env.AO_BROWSER_ENGINE_PATH;
		} else {
			process.env.AO_BROWSER_ENGINE_PATH = savedEnginePath;
		}
		rmSync(tempRoot, { recursive: true, force: true });
	});

	function seedEngineCheckout(root: string): void {
		mkdirSync(join(root, "src", "cdp"), { recursive: true });
		mkdirSync(join(root, "src", "repl"), { recursive: true });
		writeFileSync(join(root, "src", "index.ts"), "export {};\n");
		writeFileSync(join(root, "src", "cdp", "index.ts"), "export {};\n");
		writeFileSync(join(root, "src", "repl", "index.ts"), "export {};\n");
		writeFileSync(join(root, "src", "repl", "worker.ts"), "export {};\n");
		mkdirSync(join(root, "node_modules", "quickjs-emscripten-core"), { recursive: true });
		writeFileSync(
			join(root, "node_modules", "quickjs-emscripten-core", "package.json"),
			JSON.stringify({ name: "quickjs-emscripten-core", main: "index.cjs" }),
		);
		writeFileSync(
			join(root, "node_modules", "quickjs-emscripten-core", "index.cjs"),
			'module.exports = { marker: "core-ok" };\n',
		);
		mkdirSync(join(root, "node_modules", "@jitl", "quickjs-wasmfile-release-sync"), {
			recursive: true,
		});
		writeFileSync(
			join(root, "node_modules", "@jitl", "quickjs-wasmfile-release-sync", "package.json"),
			JSON.stringify({ name: "@jitl/quickjs-wasmfile-release-sync", main: "index.cjs" }),
		);
		writeFileSync(
			join(root, "node_modules", "@jitl", "quickjs-wasmfile-release-sync", "index.cjs"),
			'module.exports = { marker: "wasm-ok" };\n',
		);
	}

	it("copies the QuickJS runtime of a local AO_BROWSER_ENGINE_PATH engine into the packaged app", () => {
		const fakeFrontend = join(tempRoot, "frontend");
		const externalEngine = join(tempRoot, "external-engine");
		const buildPath = join(tempRoot, "build");
		mkdirSync(fakeFrontend, { recursive: true });
		seedEngineCheckout(externalEngine);
		process.env.AO_BROWSER_ENGINE_PATH = externalEngine;

		copyPackagedQuickJSRuntime(fakeFrontend, buildPath, false);

		expect(existsSync(join(buildPath, "node_modules", "quickjs-emscripten-core", "index.cjs"))).toBe(true);
		expect(existsSync(join(buildPath, "node_modules", "@jitl", "quickjs-wasmfile-release-sync", "index.cjs"))).toBe(true);
	});

	it("returns null for OSS builds and packages installed inside frontend/node_modules", async () => {
		const {
			buildExternalEngineNodePathBanner,
			resolveExternalBrowserEngineNodeModules,
		} = await import("./scripts/resolve-browser-engine.mjs");
		const fakeFrontend = join(tempRoot, "frontend");
		mkdirSync(fakeFrontend, { recursive: true });

		expect(resolveExternalBrowserEngineNodeModules(fakeFrontend)).toBeNull();
		expect(buildExternalEngineNodePathBanner(null)).toBeUndefined();

		const insideDir = join(fakeFrontend, "node_modules", "@orchestratorinc", "browser-engine");
		seedEngineCheckout(insideDir);
		expect(resolveExternalBrowserEngineNodeModules(fakeFrontend)).toBeNull();
	});

	it("lets an emitted worker thread resolve external QuickJS packages via the injected banner", async () => {
		const { Worker } = await import("node:worker_threads");
		const {
			buildExternalEngineNodePathBanner,
			resolveExternalBrowserEngineNodeModules,
		} = await import("./scripts/resolve-browser-engine.mjs");

		const fakeFrontend = join(tempRoot, "frontend");
		const externalEngine = join(tempRoot, "external-engine");
		mkdirSync(join(fakeFrontend, ".vite", "build"), { recursive: true });
		seedEngineCheckout(externalEngine);

		process.env.AO_BROWSER_ENGINE_PATH = externalEngine;
		const externalNodeModules = resolveExternalBrowserEngineNodeModules(fakeFrontend);
		expect(externalNodeModules).toBe(join(externalEngine, "node_modules"));

		const banner = buildExternalEngineNodePathBanner(externalNodeModules);
		expect(banner).toBeTruthy();

		const workerFile = join(fakeFrontend, ".vite", "build", "browser-repl-worker.cjs");
		writeFileSync(
			workerFile,
			`${banner}\nconst { parentPort } = require("node:worker_threads");\nconst core = require("quickjs-emscripten-core");\nconst wasm = require("@jitl/quickjs-wasmfile-release-sync");\nparentPort.postMessage({ core: core.marker, wasm: wasm.marker });\n`,
		);

		const result = await new Promise<{ core: string; wasm: string }>((resolve, reject) => {
			const worker = new Worker(workerFile);
			worker.once("message", resolve);
			worker.once("error", reject);
			worker.once("exit", (code) => {
				if (code !== 0) reject(new Error(`worker exited with code ${code}`));
			});
		});

		expect(result).toEqual({ core: "core-ok", wasm: "wasm-ok" });
	});
});
