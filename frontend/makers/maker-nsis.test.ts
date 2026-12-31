import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Capture buildForge's args without pulling in electron-builder's real machinery.
let lastIncludeSource = "";
let lastIncludedSources: string[] = [];
const buildForge = vi.fn<(forge: { dir: string }, options: any) => Promise<string[]>>(async (_forge, options) => {
	lastIncludeSource = readFileSync(options.config.nsis.include, "utf8");
	lastIncludedSources = [...lastIncludeSource.matchAll(/^!include "([^"]+)"$/gm)].map(([, includePath]) =>
		readFileSync(includePath, "utf8"),
	);
	return ["/out/make/Agent Orchestrator Setup.exe"];
});
vi.mock("app-builder-lib", () => ({ buildForge }));

import MakerNSIS from "./maker-nsis";

const makeOptions = {
	dir: "/tmp/app/Agent Orchestrator-win32-x64",
	makeDir: "/tmp/app/make",
	appName: "Agent Orchestrator",
	targetPlatform: "win32" as const,
	targetArch: "x64" as const,
	forgeConfig: {} as never,
	packageJSON: {},
};

describe("MakerNSIS", () => {
	it("targets win32 and is supported anywhere (cross-build allowed)", () => {
		const maker = new MakerNSIS();
		expect(maker.name).toBe("nsis");
		expect(maker.defaultPlatforms).toEqual(["win32"]);
		expect(maker.isSupportedOnCurrentPlatform()).toBe(true);
	});

	it("builds an nsis target for the requested arch and forwards config", async () => {
		const maker = new MakerNSIS({ appId: "dev.agent-orchestrator.desktop", icon: "assets/icon.ico" }, ["win32"]);
		// Forge resolves the (possibly arch-dependent) config before make().
		await maker.prepareConfig(makeOptions.targetArch);
		const artifacts = await maker.make(makeOptions);

		expect(artifacts).toEqual(["/out/make/Agent Orchestrator Setup.exe"]);
		const [forgeOptions, options] = buildForge.mock.calls[0];
		expect(forgeOptions).toEqual({ dir: makeOptions.dir });
		expect(options.win).toEqual(["nsis:x64"]);
		// electron-builder must not try to publish; the workflow does that.
		expect(options.config.publish).toBeNull();
		expect(options.config.appId).toBe("dev.agent-orchestrator.desktop");
		// productName falls back to appName when not set on the maker config.
		expect(options.config.productName).toBe("Agent Orchestrator");
		expect(options.config.win).toEqual({ icon: "assets/icon.ico" });
		// A real installer: not Squirrel's silent one-click per-user drop.
		expect(options.config.nsis.oneClick).toBe(false);
		expect(options.config.nsis.allowToChangeInstallationDirectory).toBe(true);
		expect(lastIncludeSource).toContain(`!include "${path.resolve("makers/nsis-shortcut-recovery.nsh")}"`);
	});

	it("runs shortcut recovery before the NSIS installer relaunches the app", async () => {
		const maker = new MakerNSIS({}, ["win32"]);
		await maker.prepareConfig(makeOptions.targetArch);
		await maker.make(makeOptions);

		const scriptPath = path.resolve("makers/nsis-shortcut-recovery.ps1");
		const installerTemplate = readFileSync(path.resolve("node_modules/app-builder-lib/templates/nsis/installSection.nsh"), "utf8");

		expect(existsSync(scriptPath)).toBe(true);
		const recoveryInclude = readFileSync(scriptPath.replace(".ps1", ".nsh"), "utf8");
		expect(recoveryInclude).toContain("File /oname=$PLUGINSDIR\\ao-repair-shortcuts.ps1");
		expect(recoveryInclude).toContain("nsExec::Exec");
		expect(recoveryInclude).toContain("Pop $0");
		expect(recoveryInclude).toContain("!macro AOShortcutRecoveryInstall");
		expect(recoveryInclude).toContain("StrCpy $launchLink \"$appExe\"");
		expect(lastIncludeSource).toContain("!macro customInstall");
		expect(lastIncludeSource).toContain("!insertmacro AOShortcutRecoveryInstall");
		const recoveryScript = readFileSync(scriptPath, "utf8");
		expect(recoveryScript).toContain("old-install");
		expect(recoveryScript).toContain("$TempRoot");
		expect(recoveryScript).not.toContain("Test-Path -LiteralPath $currentTarget");
		expect(recoveryScript).toContain("$startMenuLaunchesApp = Repair-ShortcutTarget $StartMenuLink");
		expect(recoveryScript).toContain("[void](Repair-ShortcutTarget $DesktopLink)");
		expect(recoveryScript).toContain("if ($startMenuLaunchesApp -ne 'app')");
		const customInstallPosition = installerTemplate.indexOf("!insertmacro customInstall");
		const doStartAppPosition = installerTemplate.indexOf("!insertmacro doStartApp");
		expect(customInstallPosition).toBeGreaterThanOrEqual(0);
		expect(doStartAppPosition).toBeGreaterThanOrEqual(0);
		expect(customInstallPosition).toBeLessThan(doStartAppPosition);
	});

	it("composes a configured NSIS include with shortcut recovery", async () => {
		const fixtureDir = mkdtempSync(path.join(tmpdir(), "ao-nsis-caller-"));
		const customInclude = path.join(fixtureDir, "caller.nsh");
		writeFileSync(
			customInclude,
			'!macro customInstall\n  StrCpy $0 "caller hook"\n!macroend\nStrCpy $1 "${__FILEDIR__}\\assets"\n',
		);
		try {
			const maker = new MakerNSIS({ nsis: { include: customInclude } }, ["win32"]);
			await maker.prepareConfig(makeOptions.targetArch);
			await maker.make(makeOptions);

			expect(lastIncludeSource).toContain('!macro customInstall');
			expect(lastIncludeSource).toContain("!insertmacro AOUserCustomInstall");
			expect(lastIncludeSource).toContain("!insertmacro AOShortcutRecoveryInstall");
			expect(lastIncludedSources.some((source) => source.includes("!macro AOUserCustomInstall"))).toBe(true);
			expect(lastIncludedSources.some((source) => source.includes(`${fixtureDir}\\assets`))).toBe(true);
		} finally {
			rmSync(fixtureDir, { recursive: true, force: true });
		}
	});

	it("resolves relative NSIS includes from build resources before the working directory", async () => {
		const buildResources = path.resolve("build");
		const includeName = `ao-relative-${process.pid}.nsh`;
		const includePath = path.join(buildResources, includeName);
		const cwdIncludePath = path.resolve(includeName);
		mkdirSync(buildResources, { recursive: true });
		try {
			writeFileSync(includePath, '!macro customInstall\n  StrCpy $0 "build resources"\n!macroend\n');
			writeFileSync(cwdIncludePath, '!macro customInstall\n  StrCpy $0 "working directory"\n!macroend\n');
			const maker = new MakerNSIS({ nsis: { include: includeName } }, ["win32"]);
			await maker.prepareConfig(makeOptions.targetArch);
			await maker.make(makeOptions);

			expect(lastIncludedSources.some((source) => source.includes('StrCpy $0 "build resources"'))).toBe(true);
		} finally {
			rmSync(includePath, { force: true });
			rmSync(cwdIncludePath, { force: true });
		}
	});

	it("keeps the x64 installer name unchanged", async () => {
		const maker = new MakerNSIS({ appId: "dev.agent-orchestrator.desktop" }, ["win32"]);
		await maker.prepareConfig("x64");
		await maker.make(makeOptions);

		const [, options] = buildForge.mock.calls.at(-1)!;
		expect(options.win).toEqual(["nsis:x64"]);
		expect(options.config.nsis.artifactName).toBe("Agent Orchestrator Setup ${version}.${ext}");
	});

	it("targets nsis:arm64 and suffixes the ARM64 installer name", async () => {
		const maker = new MakerNSIS({ appId: "dev.agent-orchestrator.desktop" }, ["win32"]);
		await maker.prepareConfig("arm64");
		await maker.make({ ...makeOptions, targetArch: "arm64" });

		const [, options] = buildForge.mock.calls.at(-1)!;
		expect(options.win).toEqual(["nsis:arm64"]);
		// The shared Windows latest.yml selects by file name, so arm64 must be in it.
		expect(options.config.nsis.artifactName).toBe("Agent Orchestrator Setup ${version}-arm64.${ext}");
	});

	it("forwards executableName so the Start menu shortcut targets the real binary (#2414)", async () => {
		const maker = new MakerNSIS(
			{ appId: "dev.agent-orchestrator.desktop", executableName: "agent-orchestrator", icon: "assets/icon.ico" },
			["win32"],
		);
		await maker.prepareConfig(makeOptions.targetArch);
		await maker.make(makeOptions);

		const [, options] = buildForge.mock.calls.at(-1)!;
		// electron-builder derives the exe name — and thus the shortcut's TargetPath
		// and icon — from win.executableName, falling back to productName otherwise.
		// It must match Forge's packaged "agent-orchestrator.exe", not the
		// "Agent Orchestrator.exe" it would infer from productName.
		expect(options.config.win.executableName).toBe("agent-orchestrator");
		expect(options.config.win.icon).toBe("assets/icon.ico");
	});
});

// envSigningOptions (#4502) is env-driven, so exercise it through make() with
// buildForge mocked: every credential path, its precedence, and the guarantee
// that credential-less builds stay unsigned and unforced.
describe("MakerNSIS Windows code signing (#4502)", () => {
	const signingEnvKeys = [
		"WIN_CSC_LINK",
		"WIN_CSC_KEY_PASSWORD",
		"WIN_CERT_SUBJECT_NAME",
		"WIN_SIGNING_HASH_ALGORITHMS",
		"AZURE_PUBLISHER_NAME",
		"AZURE_TENANT_ID",
		"AZURE_CLIENT_ID",
		"AZURE_CLIENT_SECRET",
		"AZURE_SUBSCRIPTION_ID",
		"AZURE_RESOURCE_GROUP_NAME",
		"AZURE_ACCOUNT_NAME",
		"AZURE_CODE_SIGNING_ACCOUNT_NAME",
		// CSC_LINK/CSC_KEY_PASSWORD must never be consumed for Windows; kept
		// here so every test starts from a clean slate even on a machine that
		// exports the macOS credentials.
		"CSC_LINK",
		"CSC_KEY_PASSWORD",
	] as const;

	const savedEnv = new Map<string, string | undefined>();

	beforeEach(() => {
		for (const key of signingEnvKeys) {
			savedEnv.set(key, process.env[key]);
			delete process.env[key];
		}
	});

	afterEach(() => {
		for (const [key, value] of savedEnv) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	async function makeWithNoConfig() {
		const maker = new MakerNSIS({}, ["win32"]);
		await maker.prepareConfig(makeOptions.targetArch);
		await maker.make(makeOptions);
		return buildForge.mock.calls.at(-1)![1];
	}

	it("stays unsigned and unforced when no signing credentials are set", async () => {
		const options = await makeWithNoConfig();
		expect(options.config.win).toBeUndefined();
	});

	it("ignores the macOS CSC_LINK secret — a stray Apple .p12 must not wedge the Windows build", async () => {
		// Regression guard: CSC_LINK is the Apple Developer ID .p12. Signing
		// (and thus forceCodeSigning) must only activate via WIN_CSC_LINK.
		process.env.CSC_LINK = "/keychain/AppleDeveloperID.p12";
		process.env.CSC_KEY_PASSWORD = "apple-secret";
		const options = await makeWithNoConfig();
		expect(options.config.win).toBeUndefined();
	});

	it("signs from WIN_CSC_LINK and flips forceCodeSigning", async () => {
		process.env.WIN_CSC_LINK = "C:\\certs\\windows-codesign.pfx";
		process.env.WIN_CSC_KEY_PASSWORD = "win-secret";
		const options = await makeWithNoConfig();
		expect(options.config.win.signtoolOptions).toEqual({
			certificateFile: "C:\\certs\\windows-codesign.pfx",
			certificatePassword: "win-secret",
		});
		expect(options.config.win.forceCodeSigning).toBe(true);
	});

	it("trims whitespace around WIN_SIGNING_HASH_ALGORITHMS entries", async () => {
		// "sha256, sha1" must yield ["sha256", "sha1"] — not a " sha1" element
		// electron-builder would not recognize (PR review feedback).
		process.env.WIN_CSC_LINK = "C:\\certs\\windows-codesign.pfx";
		process.env.WIN_SIGNING_HASH_ALGORITHMS = "sha256, sha1";
		const options = await makeWithNoConfig();
		expect(options.config.win.signtoolOptions.signingHashAlgorithms).toEqual(["sha256", "sha1"]);
	});

	it("signs via the certificate-store subject name (non-exportable EV tokens)", async () => {
		process.env.WIN_CERT_SUBJECT_NAME = "Contoso Code Signing EV";
		const options = await makeWithNoConfig();
		expect(options.config.win.signtoolOptions).toEqual({
			certificateSubjectName: "Contoso Code Signing EV",
		});
		expect(options.config.win.forceCodeSigning).toBe(true);
	});

	it("maps Azure Trusted Signing env into azureSignOptions, omitting unset keys", async () => {
		process.env.AZURE_PUBLISHER_NAME = "Contoso";
		process.env.AZURE_TENANT_ID = "tenant-1";
		process.env.AZURE_CLIENT_ID = "client-1";
		process.env.AZURE_CLIENT_SECRET = "secret-1";
		process.env.AZURE_ACCOUNT_NAME = "ao-signing";
		const options = await makeWithNoConfig();
		expect(options.config.win.azureSignOptions).toEqual({
			publisherName: "Contoso",
			tenantId: "tenant-1",
			clientId: "client-1",
			clientSecret: "secret-1",
			accountName: "ao-signing",
		});
		expect(options.config.win.forceCodeSigning).toBe(true);
	});
});
