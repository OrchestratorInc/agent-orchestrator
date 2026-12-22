import { buildEnvironment } from "./build-environment.mjs";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
	npmInvocation,
	patchClaudeHibernationCheck,
	patchClaudeMcpServers,
	patchClaudeBackgroundTasks,
	patchClaudeHistoryReplay,
	patchClaudeSharedHost,
	patchClaudePermissionFallback,
	runtimeSourceFiles,
} from "./build-acp-runtime-helpers.mjs";

const NODE_VERSION = process.versions.node;
if (Number(NODE_VERSION.split(".")[0]) < 22) throw new Error("Use Node 22 or newer for the local ACP runtime.");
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

const npm = npmInvocation(["ci", "--omit=dev", "--omit=optional", "--ignore-scripts", "--no-fund", "--no-audit", "--registry=https://registry.npmjs.org"]);
run(npm.command, npm.args, { cwd: outDir });
patchClaudeHibernationCheck(claudeAdapter);
patchClaudeMcpServers(claudeAdapter);
patchClaudeBackgroundTasks(claudeAdapter);
patchClaudeSharedHost(claudeAdapter);
patchClaudeHistoryReplay(claudeAdapter);
patchClaudePermissionFallback(join(dirname(claudeAdapter), "..", "session-mode.js"), claudeAdapter);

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

// A build-time invariant, not a comment: packaging fails if a Claude native
// executable was accidentally left in the shipped runtime.
mkdirSync(dirname(expectedNode), { recursive: true });
cpSync(process.execPath, expectedNode);
for (const name of nativeClaudePackages) {
	if (existsSync(join(anthropicDir, name))) {
		throw new Error(`ACP runtime contains packaged Claude Code dependency ${name}`);
	}
}
writeFileSync(markerPath, `${JSON.stringify({ signature: buildSignature, node: NODE_VERSION }, null, 2)}\n`);

function run(command, args, options = {}) {
	const result = spawnSync(command, args, { stdio: "inherit", windowsHide: true, env: buildEnvironment(), ...options });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`${command} exited ${result.status}`);
}
