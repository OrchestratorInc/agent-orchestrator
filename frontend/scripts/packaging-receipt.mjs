// Packaging receipt: one JSON record per desktop updater artifact, bound to the
// exact bytes build-artifacts.yml uploads. The release conductor reads these
// from the same run to learn what each artifact actually contains, then checks
// the artifacts itself. The feed's SHA-512 (feed.mjs) stays separate.
//
// Dependency-free on purpose: build-artifacts.yml runs this from a sparse
// checkout of the workflow's own commit, so a release built from an older ref
// that predates this file still gets receipts, and nothing here may need
// node_modules.
//
// Every value is read from the artifact, never from the build inputs: the
// workflow extracts the artifact it is about to upload and this reads the
// packaged app.asar package.json version and the packaged executable's header.
// The inputs are only what those readings are checked against.
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

export const RECEIPT_SCHEMA = "ao.desktop.packaging-receipt";
export const RECEIPT_SCHEMA_VERSION = 1;

const PLATFORMS = {
	"darwin-arm64": { os: "darwin", arch: "arm64", runArtifact: "mac-arm64", ext: "zip" },
	"darwin-x64": { os: "darwin", arch: "x64", runArtifact: "mac-x64", ext: "zip" },
	"win32-x64": { os: "win32", arch: "x64", runArtifact: "win", ext: "exe" },
	"win32-arm64": { os: "win32", arch: "arm64", runArtifact: "win-arm64", ext: "exe" },
	"linux-x64": { os: "linux", arch: "x64", runArtifact: "linux", ext: "AppImage" },
};

// The versioned names published on stable and nightly releases (GitHub turns
// the space in "Agent Orchestrator" into a dot), which the channel manifests
// reference and electron-updater downloads. Windows has one shared manifest for
// every architecture, so ARM64 carries an arch token the updater can match.
export function updaterFilename(os, arch, version) {
	if (os === "darwin") return `Agent.Orchestrator-darwin-${arch}-${version}.zip`;
	if (os === "win32") return `Agent.Orchestrator.Setup.${version}${arch === "x64" ? "" : `-${arch}`}.exe`;
	if (os === "linux") return `Agent.Orchestrator-${version}.AppImage`;
	throw new Error(`no updater filename for ${os}`);
}

const MACHO_CPU = { 0x01000007: "x64", 0x0100000c: "arm64", 7: "ia32", 12: "arm" };
const PE_MACHINE = { 0x8664: "x64", 0xaa64: "arm64", 0x14c: "ia32" };
const ELF_MACHINE = { 0x3e: "x64", 0xb7: "arm64", 0x03: "ia32", 0x28: "arm" };

/**
 * Architectures declared by an executable's own header: Mach-O (thin or fat),
 * PE or ELF. A fat Mach-O lists every slice. Throws on anything else.
 */
export function executableArchs(head) {
	if (head.length < 64) throw new Error("executable header is truncated");
	const be = head.readUInt32BE(0);
	const le = head.readUInt32LE(0);
	if (be === 0xcafebabe || be === 0xcafebabf) {
		const count = head.readUInt32BE(4);
		const step = be === 0xcafebabf ? 32 : 20;
		if (count < 1 || 8 + count * step > head.length) throw new Error("fat Mach-O header is malformed");
		return Array.from({ length: count }, (_, i) => MACHO_CPU[head.readUInt32BE(8 + i * step)] ?? "unknown");
	}
	if (le === 0xfeedfacf || le === 0xfeedface) return [MACHO_CPU[head.readUInt32LE(4)] ?? "unknown"];
	if (head[0] === 0x4d && head[1] === 0x5a) {
		const pe = head.readUInt32LE(0x3c);
		if (pe + 6 > head.length || head.readUInt32BE(pe) !== 0x50450000) throw new Error("PE signature not found");
		return [PE_MACHINE[head.readUInt16LE(pe + 4)] ?? "unknown"];
	}
	if (be === 0x7f454c46) {
		const machine = head[5] === 2 ? head.readUInt16BE(18) : head.readUInt16LE(18);
		return [ELF_MACHINE[machine] ?? "unknown"];
	}
	throw new Error("not a Mach-O, PE or ELF executable");
}

function readHead(file, bytes = 4096) {
	const fd = openSync(file, "r");
	try {
		const buf = Buffer.alloc(bytes);
		return buf.subarray(0, readSync(fd, buf, 0, bytes, 0));
	} finally {
		closeSync(fd);
	}
}

/** Read one file out of an asar archive (Chromium pickle header + JSON index). */
export function readAsarFile(asarPath, innerPath) {
	const fd = openSync(asarPath, "r");
	try {
		const sizes = Buffer.alloc(16);
		readSync(fd, sizes, 0, 16, 0);
		const headerSize = sizes.readUInt32LE(4);
		const jsonSize = sizes.readUInt32LE(12);
		const json = Buffer.alloc(jsonSize);
		readSync(fd, json, 0, jsonSize, 16);
		let node = JSON.parse(json.toString("utf8"));
		for (const part of innerPath.split("/")) {
			node = node.files?.[part];
			if (!node) throw new Error(`${innerPath} is not in ${path.basename(asarPath)}`);
		}
		if (node.unpacked) throw new Error(`${innerPath} is unpacked outside ${path.basename(asarPath)}`);
		const size = Number(node.size);
		const out = Buffer.alloc(size);
		readSync(fd, out, 0, size, 8 + headerSize + Number(node.offset));
		return out;
	} finally {
		closeSync(fd);
	}
}

function plistString(plist, key) {
	const match = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plist);
	if (!match) throw new Error(`Info.plist has no ${key}`);
	return match[1];
}

/** Find the packaged app inside an extracted artifact and read what it declares. */
export function inspectPackagedApp(os, root) {
	if (os === "darwin") {
		const app = readdirSync(root).find((name) => name.endsWith(".app") && statSync(path.join(root, name)).isDirectory());
		if (!app) throw new Error("no .app bundle at the top of the extracted zip");
		const contents = path.join(root, app, "Contents");
		const plist = readFileSync(path.join(contents, "Info.plist"), "utf8");
		const executable = plistString(plist, "CFBundleExecutable");
		const asar = path.join(contents, "Resources", "app.asar");
		const version = JSON.parse(readAsarFile(asar, "package.json").toString("utf8")).version;
		const plistVersion = plistString(plist, "CFBundleShortVersionString");
		if (plistVersion !== version) {
			throw new Error(`Info.plist CFBundleShortVersionString ${plistVersion} disagrees with app.asar version ${version}`);
		}
		return {
			version,
			archs: executableArchs(readHead(path.join(contents, "MacOS", executable))),
			evidence: {
				version: `${app}/Contents/Resources/app.asar package.json version, equal to Contents/Info.plist CFBundleShortVersionString`,
				arch: `Mach-O header of ${app}/Contents/MacOS/${executable}`,
			},
		};
	}
	const executable = os === "win32" ? "agent-orchestrator.exe" : "agent-orchestrator";
	const asar = path.join(root, "resources", "app.asar");
	if (!existsSync(asar)) throw new Error("no resources/app.asar in the extracted artifact");
	return {
		version: JSON.parse(readAsarFile(asar, "package.json").toString("utf8")).version,
		archs: executableArchs(readHead(path.join(root, executable))),
		evidence: {
			version: "resources/app.asar package.json version",
			arch: `${os === "win32" ? "PE" : "ELF"} header of ${executable}`,
		},
	};
}

/**
 * Build and validate one receipt. Throws when the artifact does not contain
 * what the build was asked to produce, or does not match its digest.
 */
export function buildReceipt({ platform, artifact, extracted, requestedVersion, sourceSha, digestFragment, build }) {
	const target = PLATFORMS[platform];
	if (!target) throw new Error(`unknown platform ${platform}`);
	if (!/^[0-9a-f]{40}$/.test(sourceSha ?? "")) throw new Error(`source SHA must be 40 lowercase hex characters, got ${sourceSha}`);
	const run = checkBuild(build);
	const expectedVersion = String(requestedVersion).split("+")[0];
	const bytes = readFileSync(artifact);
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const file = path.basename(artifact);
	if (file !== `agent-orchestrator-${platform}.${target.ext}`) throw new Error(`unexpected run artifact file name ${file}`);
	if (digestFragment !== undefined && digestFragment[file] !== sha256) {
		throw new Error(`${file} sha256 ${sha256} does not match its digest ${digestFragment[file]}`);
	}
	const app = inspectPackagedApp(target.os, extracted);
	if (app.version !== expectedVersion) throw new Error(`packaged version ${app.version} is not the stamped ${expectedVersion}`);
	if (app.archs.length !== 1 || app.archs[0] !== target.arch) {
		throw new Error(`packaged executable is ${app.archs.join("+")}, expected ${target.arch}`);
	}
	return {
		schema: RECEIPT_SCHEMA,
		schema_version: RECEIPT_SCHEMA_VERSION,
		// The bytes described are the build run's output, before any downstream
		// signing or repackaging.
		stage: "build-output",
		platform: target.os,
		arch: app.archs[0],
		app_version: app.version,
		source_sha: sourceSha,
		build: run,
		input: { run_artifact: target.runArtifact, file, sha256, size: bytes.length },
		updater_filename: updaterFilename(target.os, app.archs[0], app.version),
		evidence: app.evidence,
	};
}

function checkBuild(build) {
	const { repository, run_id, run_attempt, workflow_ref, workflow_sha } = build ?? {};
	if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "")) throw new Error(`build repository must be owner/name, got ${repository}`);
	for (const [key, value] of [["run_id", run_id], ["run_attempt", run_attempt]]) {
		if (!/^[1-9]\d*$/.test(String(value ?? ""))) throw new Error(`build ${key} must be a positive integer, got ${value}`);
	}
	if (!workflow_ref) throw new Error("build workflow_ref is required");
	if (!/^[0-9a-f]{40}$/.test(workflow_sha ?? "")) throw new Error(`build workflow_sha must be 40 lowercase hex characters, got ${workflow_sha}`);
	return { repository, run_id: Number(run_id), run_attempt: Number(run_attempt), workflow_ref, workflow_sha };
}

/**
 * Check a FINAL (signed, stapled, re-zipped) macOS updater zip: extract it with
 * ditto and require the embedded app version and the executable's single
 * architecture. Its bytes differ from the build output by design, so this does
 * not compare digests; hash the final zip separately for the feed.
 */
export function verifyMacZip({ zip, version, arch, extract = (from, to) => execFileSync("ditto", ["-x", "-k", from, to]) }) {
	const dir = mkdtempSync(path.join(os.tmpdir(), "ao-mac-verify-"));
	try {
		extract(zip, dir);
		const app = inspectPackagedApp("darwin", dir);
		if (app.version !== version) throw new Error(`final zip embeds ${app.version}, expected ${version}`);
		if (app.archs.length !== 1 || app.archs[0] !== arch) throw new Error(`final zip executable is ${app.archs.join("+")}, expected ${arch}`);
		return { app_version: app.version, arch: app.archs[0], evidence: app.evidence };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// CLI:
//   node packaging-receipt.mjs build --platform <p> --artifact <file> --extracted <dir>
//     --version <v> --source-sha <sha> --digest-fragment <json> --out <file>
//     (build run identity comes from GITHUB_REPOSITORY, GITHUB_RUN_ID,
//     GITHUB_RUN_ATTEMPT, GITHUB_WORKFLOW_REF, GITHUB_WORKFLOW_SHA)
//   node packaging-receipt.mjs verify-mac --zip <final.zip> --version <v> --arch <arm64|x64>
if (process.argv[1] && path.basename(process.argv[1]) === "packaging-receipt.mjs") {
	const [command, ...rest] = process.argv.slice(2);
	const args = {};
	for (let i = 0; i < rest.length; i += 2) args[rest[i].replace(/^--/, "")] = rest[i + 1];
	try {
		if (command === "build") {
			const receipt = buildReceipt({
				platform: args.platform,
				artifact: args.artifact,
				extracted: args.extracted,
				requestedVersion: args.version,
				sourceSha: args["source-sha"],
				digestFragment: JSON.parse(readFileSync(args["digest-fragment"], "utf8")),
				build: {
					repository: process.env.GITHUB_REPOSITORY,
					run_id: process.env.GITHUB_RUN_ID,
					run_attempt: process.env.GITHUB_RUN_ATTEMPT,
					workflow_ref: process.env.GITHUB_WORKFLOW_REF,
					workflow_sha: process.env.GITHUB_WORKFLOW_SHA,
				},
			});
			writeFileSync(args.out, `${JSON.stringify(receipt, null, 2)}\n`);
			process.stdout.write(`${JSON.stringify(receipt)}\n`);
		} else if (command === "verify-mac") {
			process.stdout.write(`${JSON.stringify(verifyMacZip({ zip: args.zip, version: args.version, arch: args.arch }))}\n`);
		} else {
			throw new Error("usage: packaging-receipt.mjs build|verify-mac ...");
		}
	} catch (error) {
		process.stderr.write(`packaging receipt refused: ${error.message}\n`);
		process.exit(1);
	}
}
