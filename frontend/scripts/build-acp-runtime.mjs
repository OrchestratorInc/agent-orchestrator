import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
	archiveExtraction,
	createWorkDirectory,
	npmInvocation,
	patchClaudeHibernationCheck,
	patchClaudeMcpServers,
	patchClaudeBackgroundTasks,
	patchClaudeHistoryReplay,
	patchClaudePlaceholderTurn,
	patchClaudeSharedHost,
	patchClaudeSteering,
	patchClaudeDenyReason,
	patchClaudePermissionFallback,
	pruneNodeDistribution,
	runtimeSourceFiles,
	verifyNodeArchive,
} from "./build-acp-runtime-helpers.mjs";

const NODE_VERSION = "22.24.0";
const NODE_ARCHIVE_SHA256 = {
	"node-v22.24.0-darwin-arm64.tar.gz": "3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b",
	"node-v22.24.0-darwin-x64.tar.gz": "c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741",
	"node-v22.24.0-linux-arm64.tar.gz": "c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85",
	"node-v22.24.0-linux-x64.tar.gz": "041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463",
	"node-v22.24.0-win-arm64.zip": "05f458a6f16a9f035b1ee8e007416892b081fc3e3ce89f8f60feba99a8efae61",
	"node-v22.24.0-win-x64.zip": "4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366",
};
const DOWNLOAD_ATTEMPTS = 3;
const scriptsDir = dirname(fileURLToPath(import.meta.url));
const frontendRoot = resolve(scriptsDir, "..");
const sourceDir = join(frontendRoot, "acp-runtime");
const outDir = join(frontendRoot, "resources", "acp-runtime");

const platform = { darwin: "darwin", linux: "linux", win32: "win" }[process.platform];
const arch = { x64: "x64", arm64: "arm64" }[process.arch];
if (!platform || !arch) {
	throw new Error(`ACP runtime packaging is unsupported on ${process.platform}/${process.arch}`);
}

// Release builds run natively on their target OS. This keeps AO's packaged Node
// runtime aligned with the adapter's >=22 requirement without making the user
// install Node globally.
const extension = process.platform === "win32" ? "zip" : "tar.gz";
const archiveName = `node-v${NODE_VERSION}-${platform}-${arch}.${extension}`;
const baseURL = `https://nodejs.org/dist/v${NODE_VERSION}`;
const runtimeSources = runtimeSourceFiles();
const signature = createHash("sha256");
for (const source of runtimeSources) {
	signature.update(readFileSync(join(sourceDir, source)));
}
const buildSignature = signature
	.update(readFileSync(fileURLToPath(import.meta.url)))
	.update(readFileSync(join(scriptsDir, "build-acp-runtime-helpers.mjs")))
	.update(`node=${NODE_VERSION};platform=${platform};arch=${arch}`)
	.digest("hex");
const markerPath = join(outDir, ".ao-acp-runtime.json");
const expectedNode = process.platform === "win32"
	? join(outDir, "node", "node.exe")
	: join(outDir, "node", "bin", "node");
const expectedAdapter = join(
	outDir,
	"node_modules",
	"@agentclientprotocol",
	"claude-agent-acp",
	"dist",
	"index.js",
);
const claudeAdapter = join(
	outDir,
	"node_modules",
	"@agentclientprotocol",
	"claude-agent-acp",
	"dist",
	"v1",
	"acp-agent.js",
);
if (existsSync(markerPath) && existsSync(expectedNode) && existsSync(expectedAdapter) && existsSync(join(outDir, "claude-host.mjs"))) {
	const marker = JSON.parse(readFileSync(markerPath, "utf8"));
	if (marker.signature === buildSignature) process.exit(0);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
for (const source of runtimeSources) {
	cpSync(join(sourceDir, source), join(outDir, source));
}

const npm = npmInvocation(["ci", "--omit=dev", "--omit=optional", "--ignore-scripts"]);
run(npm.command, npm.args, { cwd: outDir });
patchClaudeHibernationCheck(claudeAdapter);
patchClaudeMcpServers(claudeAdapter);
patchClaudeBackgroundTasks(claudeAdapter);
patchClaudeSharedHost(claudeAdapter);
patchClaudeSteering(claudeAdapter);
patchClaudeHistoryReplay(claudeAdapter);
patchClaudePlaceholderTurn(claudeAdapter);
patchClaudePermissionFallback(join(dirname(claudeAdapter), "..", "session-mode.js"), claudeAdapter);
patchClaudeDenyReason(claudeAdapter);

// The Claude Agent SDK declares platform-native Claude executables as optional
// dependencies. --omit=optional excludes them; this removal is defense-in-depth.
// At runtime AO sets
// CLAUDE_CODE_EXECUTABLE to the user's already-installed Claude Code binary.
const anthropicDir = join(outDir, "node_modules", "@anthropic-ai");
const nativeClaudePackages = [
	"claude-agent-sdk-darwin-arm64",
	"claude-agent-sdk-darwin-x64",
	"claude-agent-sdk-linux-arm64",
	"claude-agent-sdk-linux-arm64-musl",
	"claude-agent-sdk-linux-x64",
	"claude-agent-sdk-linux-x64-musl",
	"claude-agent-sdk-win32-arm64",
	"claude-agent-sdk-win32-x64",
];
for (const name of nativeClaudePackages) {
	rmSync(join(anthropicDir, name), { recursive: true, force: true });
}

const workDir = createWorkDirectory(outDir);
try {
	const archive = await download(`${baseURL}/${archiveName}`);
	verifyNodeArchive(archiveName, archive, NODE_ARCHIVE_SHA256);

	const archivePath = join(workDir, archiveName);
	writeFileSync(archivePath, archive);
	const extraction = archiveExtraction(archivePath, workDir);
	run(extraction.command, extraction.args);
	const extracted = join(workDir, basename(archiveName, `.${extension}`));
	const nodeOut = join(outDir, "node");
	if (!existsSync(extracted)) throw new Error(`Node archive did not contain ${extracted}`);
	renameSync(extracted, nodeOut);
	// Only the runtime executable is needed; npm, headers, docs, and corepack are
	// build/development tools and would add roughly 80 MB to every desktop update.
	pruneNodeDistribution(nodeOut);
} finally {
	rmSync(workDir, { recursive: true, force: true });
}

// A build-time invariant, not a comment: packaging fails if a Claude native
// executable was accidentally left in the shipped runtime.
for (const name of nativeClaudePackages) {
	if (existsSync(join(anthropicDir, name))) {
		throw new Error(`ACP runtime contains packaged Claude Code dependency ${name}`);
	}
}
writeFileSync(markerPath, `${JSON.stringify({ signature: buildSignature, node: NODE_VERSION }, null, 2)}\n`);

function run(command, args, options = {}) {
	const result = spawnSync(command, args, { stdio: "inherit", windowsHide: true, ...options });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`${command} exited ${result.status}`);
}

// Release runners sometimes lose the nodejs.org connection mid-body; one
// dropped socket used to fail the whole stable release.
async function download(url) {
	let lastError;
	for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
		try {
			const response = await fetch(url);
			if (response.ok) return Buffer.from(await response.arrayBuffer());
			lastError = new Error(`HTTP ${response.status}`);
		} catch (error) {
			lastError = error;
		}
		if (attempt < DOWNLOAD_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
	}
	throw new Error(`download ${url}: ${lastError?.message ?? String(lastError)}`);
}
