import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const VERSION = "0.45.0";
const RELEASE_BASE = `https://github.com/vercel-labs/agent-browser/releases/download/v${VERSION}`;
const OUTPUT_DIR = path.resolve("agent-browser");
const quiet = process.argv.includes("--quiet");
const DOWNLOAD_ATTEMPTS = 3;
const DOWNLOAD_RETRY_DELAY_MS = 1000;

const TARGETS = {
	"darwin-arm64": {
		asset: "agent-browser-darwin-arm64",
		sha256: "bdd665cddefcc61488e0ffe383d7aee33d47b7a6b5b36dc75ae10d1e827826f7",
	},
	"darwin-x64": {
		asset: "agent-browser-darwin-x64",
		sha256: "4696167af4c90394c1cd1da78d461f39bd074d3e0d686ac57cf67b29e28b2171",
	},
	"linux-arm64": {
		asset: "agent-browser-linux-arm64",
		sha256: "dcdab91ae7ce8ee3bd6a189e3e5ce41b8f713e4b07c25cb18506b984960cd224",
	},
	"linux-x64": {
		asset: "agent-browser-linux-x64",
		sha256: "5eff2baaabb337ec728e4571ccfb228ad1fb6babce529fcaf7a6062fcdec6087",
	},
	"win32-x64": {
		asset: "agent-browser-win32-x64.exe",
		sha256: "191a4a04bed6fbecc0260eb0fe73f1ab3779a9595bb74e414606b4f57a0ff120",
	},
	// agent-browser publishes no native Windows ARM64 binary (0.45.0 has only
	// win32-x64), so the same verified x64 executable is bundled and Windows 11
	// ARM64 runs it under x64 emulation. This is not native ARM64 support.
	"win32-arm64": {
		asset: "agent-browser-win32-x64.exe",
		sha256: "191a4a04bed6fbecc0260eb0fe73f1ab3779a9595bb74e414606b4f57a0ff120",
		emulated: true,
	},
};

const target = TARGETS[`${process.platform}-${process.arch}`];
if (!target) {
	throw new Error(`agent-browser ${VERSION} is not packaged for ${process.platform}-${process.arch}`);
}
if (target.emulated) {
	console.warn(
		`agent-browser ${VERSION} has no native build for ${process.platform}-${process.arch}; ` +
			`bundling ${target.asset} (x64), which runs under Windows ARM64 x64 emulation`,
	);
}

const binaryName = process.platform === "win32" ? "agent-browser.exe" : "agent-browser";
const binaryPath = path.join(OUTPUT_DIR, binaryName);
const licenseVersionPath = path.join(OUTPUT_DIR, ".license-version");

await mkdir(OUTPUT_DIR, { recursive: true });
if ((await fileSHA256(binaryPath)) !== target.sha256) {
	const temporaryPath = `${binaryPath}.download`;
	await rm(temporaryPath, { force: true });
	const response = await fetchWithRetry(`${RELEASE_BASE}/${target.asset}`, {
		description: `agent-browser ${VERSION}`,
	});
	if (!response.body) {
		throw new Error(`download agent-browser ${VERSION}: empty response body`);
	}
	await writeFile(temporaryPath, response.body);
	const actual = await fileSHA256(temporaryPath);
	if (actual !== target.sha256) {
		await rm(temporaryPath, { force: true });
		throw new Error(`agent-browser checksum mismatch: expected ${target.sha256}, received ${actual}`);
	}
	await rename(temporaryPath, binaryPath);
	if (process.platform !== "win32") await chmod(binaryPath, 0o755);
}

if ((await readText(licenseVersionPath)).trim() !== VERSION) {
	await Promise.all([
		downloadText(
			`https://unpkg.com/agent-browser@${VERSION}/LICENSE`,
			path.join(OUTPUT_DIR, "LICENSE-agent-browser"),
		),
		downloadText(
			`https://unpkg.com/agent-browser@${VERSION}/cli/src/native/a11y/LICENSE-axe-core.txt`,
			path.join(OUTPUT_DIR, "LICENSE-axe-core"),
		),
		downloadText(
			`https://unpkg.com/agent-browser@${VERSION}/cli/src/native/a11y/LICENSE-axe-core-THIRD-PARTY.txt`,
			path.join(OUTPUT_DIR, "LICENSE-axe-core-THIRD-PARTY"),
		),
	]);
	await writeFile(licenseVersionPath, `${VERSION}\n`, "utf8");
}

if (!quiet)
	console.log(
		`Prepared browser automation runtime for ${process.platform}-${process.arch}` +
			(target.emulated ? " (x64 binary under ARM64 emulation)" : ""),
	);

async function fileSHA256(file) {
	try {
		const contents = await readFile(file);
		return createHash("sha256").update(contents).digest("hex");
	} catch (error) {
		if (error?.code === "ENOENT") return "";
		throw error;
	}
}

async function readText(file) {
	try {
		return await readFile(file, "utf8");
	} catch (error) {
		if (error?.code === "ENOENT") return "";
		throw error;
	}
}

async function downloadText(url, destination) {
	const response = await fetchWithRetry(url, { description: url });
	await writeFile(destination, await response.text(), "utf8");
}

async function fetchWithRetry(url, { description }) {
	let lastError;
	for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
		try {
			const response = await fetch(url, { redirect: "follow" });
			if (response.ok) return response;
			lastError = new Error(`HTTP ${response.status}`);
		} catch (error) {
			lastError = error;
		}

		if (attempt < DOWNLOAD_ATTEMPTS) {
			if (!quiet) console.warn(`Download ${description} failed; retrying (${attempt}/${DOWNLOAD_ATTEMPTS})`);
			await delay(DOWNLOAD_RETRY_DELAY_MS * attempt);
		}
	}
	throw new Error(`download ${description}: ${lastError?.message ?? String(lastError)}`);
}

function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
