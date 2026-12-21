// @vitest-environment node
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildReceipt, executableArchs, readAsarFile, verifyMacZip } from "./packaging-receipt.mjs";

// --- fixtures in the real on-disk formats -----------------------------------

/** An asar archive in Electron's layout: size pickle, header pickle, file data. */
function asar(files) {
	let offset = 0;
	const index = { files: {} };
	const data = [];
	for (const [name, content] of Object.entries(files)) {
		const bytes = Buffer.from(content ?? "");
		index.files[name] = content === null ? { size: 0, unpacked: true } : { size: bytes.length, offset: String(offset) };
		offset += bytes.length;
		data.push(bytes);
	}
	const json = Buffer.from(JSON.stringify(index));
	const padded = Math.ceil(json.length / 4) * 4;
	const header = Buffer.alloc(8 + padded);
	header.writeUInt32LE(4 + padded, 0);
	header.writeUInt32LE(json.length, 4);
	json.copy(header, 8);
	const size = Buffer.alloc(8);
	size.writeUInt32LE(4, 0);
	size.writeUInt32LE(header.length, 4);
	return Buffer.concat([size, header, ...data]);
}

const pkg = (version) => JSON.stringify({ name: "agent-orchestrator", version });

function macho(cpu) {
	const b = Buffer.alloc(64);
	b.writeUInt32LE(0xfeedfacf, 0);
	b.writeUInt32LE(cpu, 4);
	return b;
}
function fat(...cpus) {
	const b = Buffer.alloc(64);
	b.writeUInt32BE(0xcafebabe, 0);
	b.writeUInt32BE(cpus.length, 4);
	cpus.forEach((cpu, i) => b.writeUInt32BE(cpu, 8 + i * 20));
	return b;
}
function pe(machine) {
	const b = Buffer.alloc(256);
	b.write("MZ", 0, "latin1");
	b.writeUInt32LE(0x80, 0x3c);
	b.writeUInt32BE(0x50450000, 0x80);
	b.writeUInt16LE(machine, 0x84);
	return b;
}
function elf(machine) {
	const b = Buffer.alloc(64);
	b.writeUInt32BE(0x7f454c46, 0);
	b[4] = 2;
	b[5] = 1;
	b.writeUInt16LE(machine, 18);
	return b;
}
const ARM64 = 0x0100000c;
const X64 = 0x01000007;

const plist = (executable, version) => `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
	<key>CFBundleExecutable</key>
	<string>${executable}</string>
	<key>CFBundleShortVersionString</key>
	<string>${version}</string>
</dict></plist>`;

const dirs = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp() {
	const dir = mkdtempSync(path.join(os.tmpdir(), "ao-receipt-test-"));
	dirs.push(dir);
	return dir;
}

/** Lay out an extracted artifact for `platform` and write its uploaded bytes. */
function fixture(platform, { version = "0.15.11-rc.1", plistVersion = version, exe, asarFiles } = {}) {
	const root = tmp();
	const extracted = path.join(root, "extracted");
	const files = asarFiles ?? { "package.json": pkg(version) };
	if (platform.startsWith("darwin")) {
		const contents = path.join(extracted, "Agent Orchestrator.app", "Contents");
		mkdirSync(path.join(contents, "MacOS"), { recursive: true });
		mkdirSync(path.join(contents, "Resources"), { recursive: true });
		writeFileSync(path.join(contents, "Info.plist"), plist("agent-orchestrator", plistVersion));
		writeFileSync(path.join(contents, "MacOS", "agent-orchestrator"), exe ?? macho(platform.endsWith("arm64") ? ARM64 : X64));
		writeFileSync(path.join(contents, "Resources", "app.asar"), asar(files));
	} else {
		const isWindows = platform.startsWith("win32");
		mkdirSync(path.join(extracted, "resources"), { recursive: true });
		const name = isWindows ? "agent-orchestrator.exe" : "agent-orchestrator";
		writeFileSync(
			path.join(extracted, name),
			exe ?? (isWindows ? pe(platform.endsWith("arm64") ? 0xaa64 : 0x8664) : elf(0x3e)),
		);
		writeFileSync(path.join(extracted, "resources", "app.asar"), asar(files));
	}
	const ext = platform.startsWith("darwin") ? "zip" : platform.startsWith("win32") ? "exe" : "AppImage";
	const artifact = path.join(root, `agent-orchestrator-${platform}.${ext}`);
	writeFileSync(artifact, `uploaded bytes of ${platform}`);
	const sha256 = createHash("sha256").update(`uploaded bytes of ${platform}`).digest("hex");
	return { artifact, extracted, sha256, digestFragment: { [path.basename(artifact)]: sha256 } };
}

const SOURCE = "cfeeb1d2059b24d75a295456751de4f2af0b0d9d";
const BUILD = {
	repository: "OrchestratorInc/agent-orchestrator",
	run_id: "12345678901",
	run_attempt: "1",
	workflow_ref: "OrchestratorInc/agent-orchestrator/.github/workflows/build-artifacts.yml@refs/heads/main",
	workflow_sha: "0123456789abcdef0123456789abcdef01234567",
};
const receipt = (platform, f, overrides = {}) =>
	buildReceipt({ platform, artifact: f.artifact, extracted: f.extracted, requestedVersion: "0.15.11-rc.1", sourceSha: SOURCE, digestFragment: f.digestFragment, build: BUILD, ...overrides });

// --- tests --------------------------------------------------------------------

describe("executableArchs", () => {
	it.each([
		["thin Mach-O arm64", macho(ARM64), ["arm64"]],
		["thin Mach-O x64", macho(X64), ["x64"]],
		["universal Mach-O", fat(X64, ARM64), ["x64", "arm64"]],
		["PE x64", pe(0x8664), ["x64"]],
		["PE arm64", pe(0xaa64), ["arm64"]],
		["PE x86 (an NSIS stub, not the app)", pe(0x14c), ["ia32"]],
		["ELF x64", elf(0x3e), ["x64"]],
		["ELF arm64", elf(0xb7), ["arm64"]],
	])("reads %s", (_name, head, archs) => {
		expect(executableArchs(head)).toEqual(archs);
	});

	it("refuses anything that is not an executable", () => {
		expect(() => executableArchs(Buffer.alloc(64))).toThrow(/not a Mach-O, PE or ELF/);
		expect(() => executableArchs(Buffer.alloc(8))).toThrow(/truncated/);
	});
});

describe("readAsarFile", () => {
	it("reads a packed file and refuses a missing or unpacked one", () => {
		const file = path.join(tmp(), "app.asar");
		writeFileSync(file, asar({ "other.js": "x".repeat(13), "package.json": pkg("1.2.3"), native: null }));
		expect(JSON.parse(readAsarFile(file, "package.json").toString()).version).toBe("1.2.3");
		expect(() => readAsarFile(file, "missing.json")).toThrow(/not in app.asar/);
		expect(() => readAsarFile(file, "native")).toThrow(/unpacked/);
	});
});

describe("buildReceipt", () => {
	it.each([
		["darwin-arm64", "darwin", "arm64", "mac-arm64", "Agent.Orchestrator-darwin-arm64-0.15.11-rc.1.zip", "Mach-O header of Agent Orchestrator.app/Contents/MacOS/agent-orchestrator"],
		["darwin-x64", "darwin", "x64", "mac-x64", "Agent.Orchestrator-darwin-x64-0.15.11-rc.1.zip", "Mach-O header of Agent Orchestrator.app/Contents/MacOS/agent-orchestrator"],
		["win32-x64", "win32", "x64", "win", "Agent.Orchestrator.Setup.0.15.11-rc.1.exe", "PE header of agent-orchestrator.exe"],
		["win32-arm64", "win32", "arm64", "win-arm64", "Agent.Orchestrator.Setup.0.15.11-rc.1-arm64.exe", "PE header of agent-orchestrator.exe"],
		["linux-x64", "linux", "x64", "linux", "Agent.Orchestrator-0.15.11-rc.1.AppImage", "ELF header of agent-orchestrator"],
	])("records %s exactly as the v1 interface specifies", (platform, osName, arch, runArtifact, updater, archEvidence) => {
		const f = fixture(platform);
		const r = receipt(platform, f, { requestedVersion: "0.15.11-rc.1+build.7" });
		expect(r).toEqual({
			schema: "ao.desktop.packaging-receipt",
			schema_version: 1,
			stage: "build-output",
			platform: osName,
			arch,
			app_version: "0.15.11-rc.1",
			source_sha: SOURCE,
			build: { ...BUILD, run_id: 12345678901, run_attempt: 1 },
			input: { run_artifact: runArtifact, file: path.basename(f.artifact), sha256: f.sha256, size: `uploaded bytes of ${platform}`.length },
			updater_filename: updater,
			evidence: { version: expect.stringContaining("app.asar package.json version"), arch: archEvidence },
		});
		expect(Object.keys(r)).toEqual(["schema", "schema_version", "stage", "platform", "arch", "app_version", "source_sha", "build", "input", "updater_filename", "evidence"]);
	});

	it.each([
		["a packaged version other than the stamped one", "linux-x64", { version: "0.15.10" }, {}, /packaged version 0.15.10 is not the stamped 0.15.11-rc.1/],
		["an arm64 executable in the x64 build", "darwin-x64", { exe: macho(ARM64) }, {}, /executable is arm64, expected x64/],
		["a universal macOS executable", "darwin-arm64", { exe: fat(X64, ARM64) }, {}, /executable is x64\+arm64, expected arm64/],
		["an x86 Windows executable", "win32-x64", { exe: pe(0x14c) }, {}, /executable is ia32, expected x64/],
		["an x64 Windows executable in the arm64 build", "win32-arm64", { exe: pe(0x8664) }, {}, /executable is x64, expected arm64/],
		["an arm64 Linux executable", "linux-x64", { exe: elf(0xb7) }, {}, /executable is arm64, expected x64/],
		["Info.plist disagreeing with app.asar", "darwin-arm64", { plistVersion: "0.15.10" }, {}, /CFBundleShortVersionString 0.15.10 disagrees/],
		["package.json left outside app.asar", "win32-x64", { asarFiles: { "package.json": null } }, {}, /unpacked/],
		["a digest that does not match the bytes", "win32-x64", {}, { digestFragment: { "agent-orchestrator-win32-x64.exe": "0".repeat(64) } }, /does not match its digest/],
		["a digest fragment without the file", "linux-x64", {}, { digestFragment: {} }, /does not match its digest undefined/],
		["a short source SHA", "linux-x64", {}, { sourceSha: "cfeeb1d" }, /source SHA must be 40/],
		["a missing build run id", "linux-x64", {}, { build: { ...BUILD, run_id: undefined } }, /run_id must be a positive integer/],
		["a missing workflow SHA", "linux-x64", {}, { build: { ...BUILD, workflow_sha: "main" } }, /workflow_sha must be 40/],
		["an unknown platform", "linux-arm64", {}, {}, /unknown platform/],
	])("refuses %s", (_name, platform, layout, overrides, error) => {
		const f = fixture(platform === "linux-arm64" ? "linux-x64" : platform, layout);
		expect(() => receipt(platform, f, overrides)).toThrow(error);
	});

	it("refuses a run artifact whose file name is not the uploaded one", () => {
		const f = fixture("linux-x64");
		const renamed = path.join(path.dirname(f.artifact), "Agent.Orchestrator-0.15.11-rc.1.AppImage");
		cpSync(f.artifact, renamed);
		expect(() => receipt("linux-x64", { ...f, artifact: renamed })).toThrow(/unexpected run artifact file name/);
	});

	it("refuses an extracted artifact with no packaged app", () => {
		const f = fixture("darwin-arm64");
		expect(() => receipt("darwin-arm64", { ...f, extracted: tmp() })).toThrow(/no .app bundle/);
		const w = fixture("win32-x64");
		expect(() => receipt("win32-x64", { ...w, extracted: tmp() })).toThrow(/no resources\/app.asar/);
	});
});

describe("verifyMacZip (final signed zip)", () => {
	const extractFrom = (dir) => (_zip, to) => cpSync(dir, to, { recursive: true });

	it.each(["arm64", "x64"])("accepts the matching version and %s executable", (arch) => {
		const f = fixture(`darwin-${arch}`);
		expect(verifyMacZip({ zip: "final.zip", version: "0.15.11-rc.1", arch, extract: extractFrom(f.extracted) }))
			.toMatchObject({ app_version: "0.15.11-rc.1", arch });
	});

	it.each([
		["the other architecture", { arch: "x64" }, /executable is arm64, expected x64/],
		["another version", { version: "0.15.10" }, /final zip embeds 0.15.11-rc.1, expected 0.15.10/],
	])("refuses %s", (_name, overrides, error) => {
		const f = fixture("darwin-arm64");
		expect(() => verifyMacZip({ zip: "final.zip", version: "0.15.11-rc.1", arch: "arm64", extract: extractFrom(f.extracted), ...overrides }))
			.toThrow(error);
	});

	it("refuses a universal final executable", () => {
		const f = fixture("darwin-arm64", { exe: fat(X64, ARM64) });
		expect(() => verifyMacZip({ zip: "final.zip", version: "0.15.11-rc.1", arch: "arm64", extract: extractFrom(f.extracted) }))
			.toThrow(/x64\+arm64/);
	});
});
