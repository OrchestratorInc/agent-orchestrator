import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { meetsMinimumVersion, parseGoVersion, parseMinimumGoVersion } from "./go-version.mjs";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const frontendRoot = resolve(scriptsDir, "..");
const repoRoot = resolve(frontendRoot, "..");
const backendRoot = join(repoRoot, "backend");
const outDir = join(frontendRoot, "daemon");
const outPath = join(outDir, process.platform === "win32" ? "ao.exe" : "ao");
const isWindowsDev = process.platform === "win32" && process.argv.includes("--dev");
const windowsDevOutDir = join(outDir, `dev-${Date.now()}-${process.pid}`);
const buildOutPath = isWindowsDev ? join(windowsDevOutDir, "ao.exe") : outPath;
const windowsDevManifestPath = join(outDir, "dev-daemon.json");
const minimumGoVersion = parseMinimumGoVersion(readFileSync(join(backendRoot, "go.mod"), "utf8"));

if (!minimumGoVersion) {
	console.error("Could not determine the required Go version from backend/go.mod.");
	process.exit(1);
}

const versionResult = spawnSync("go", ["version"], { encoding: "utf8", windowsHide: true });
if (versionResult.error) {
	console.error(
		`Go ${minimumGoVersion.join(".")}+ is required, but Go could not be started: ${versionResult.error.message}`,
	);
	process.exit(1);
}
const actualGoVersion = parseGoVersion(versionResult.stdout);
if (versionResult.status !== 0 || !actualGoVersion || !meetsMinimumVersion(actualGoVersion, minimumGoVersion)) {
	const found = actualGoVersion ? actualGoVersion.join(".") : versionResult.stdout.trim() || "unknown";
	console.error(`Go ${minimumGoVersion.join(".")}+ required, found ${found} — upgrade at https://go.dev/dl/`);
	process.exit(1);
}

if (isWindowsDev) {
	mkdirSync(windowsDevOutDir, { recursive: true });
} else if (process.platform === "win32") {
	// A running dev daemon may still hold an older dev-* binary open. Keep the
	// output directory in place and remove only the files that the packaged
	// build owns; locked dev folders can remain without affecting the bundled
	// daemon path.
	mkdirSync(outDir, { recursive: true });
	rmSync(outPath, { force: true });
	rmSync(windowsDevManifestPath, { force: true });
	cleanupOldWindowsDevDaemons(undefined);
} else {
	rmSync(outDir, { recursive: true, force: true });
	mkdirSync(outDir, { recursive: true });
}

// Stamp `ao version` so a packaged CLI names its build instead of "dev".
const cliPackage = "github.com/OrchestratorInc/agent-orchestrator/backend/internal/cli";
const appVersion = JSON.parse(readFileSync(join(frontendRoot, "package.json"), "utf8")).version;
const ldflags = [
	`-X ${cliPackage}.Version=${process.argv.includes("--dev") ? `${appVersion}-dev` : appVersion}`,
	`-X ${cliPackage}.Date=${new Date().toISOString().replace(/\.\d+Z$/, "Z")}`,
];
// Source builds have no production telemetry credentials.
const releasePostHogKey = process.env.AO_RELEASE_POSTHOG_KEY?.trim();
if (releasePostHogKey && !process.argv.includes("--dev")) {
	ldflags.push(`-X ${cliPackage}.servePostHogKey=${releasePostHogKey}`);
	ldflags.push(`-X ${cliPackage}.officialBuild=true`);
}
const commit = spawnSync("git", ["rev-parse", "--short=12", "HEAD"], {
	cwd: repoRoot,
	encoding: "utf8",
	windowsHide: true,
});
if (commit.status === 0 && commit.stdout.trim()) {
	ldflags.push(`-X ${cliPackage}.Commit=${commit.stdout.trim()}`);
}
// `ao login` must sign in with the same WorkOS client as this
// desktop build, or the machine lands in a different AO account.
const workOSClientID = process.env.VITE_WORKOS_CLIENT_ID?.trim();
if (workOSClientID) {
	ldflags.push(`-X ${cliPackage}.defaultWorkOSClientID=${workOSClientID}`);
}

const result = spawnSync("go", ["build", "-trimpath", "-ldflags", ldflags.join(" "), "-o", buildOutPath, "./cmd/ao"], {
	cwd: backendRoot,
	stdio: "inherit",
	windowsHide: true,
});

if (result.error) {
	console.error(`failed to start go build: ${result.error.message}`);
	process.exit(1);
}

if (result.status !== 0) {
	process.exit(result.status ?? 1);
}

const host = spawnSync("go", ["build", "-trimpath", "-o", join(dirname(buildOutPath), process.platform === "win32" ? "ao-chat-host.exe" : "ao-chat-host"), "./cmd/ao-chat-host"], {
	cwd: backendRoot,
	stdio: "inherit",
	windowsHide: true,
});
if (host.error) {
	console.error(`failed to build chat host: ${host.error.message}`);
	process.exit(1);
}
if (host.status !== 0) process.exit(host.status ?? 1);

const mcpVersion = `-X github.com/OrchestratorInc/agent-orchestrator/backend/internal/mcpserver.Version=${process.argv.includes("--dev") ? `${appVersion}-dev` : appVersion}`;
const mcp = spawnSync("go", ["build", "-trimpath", "-ldflags", mcpVersion, "-o", join(dirname(buildOutPath), process.platform === "win32" ? "ao-mcp.exe" : "ao-mcp"), "./cmd/ao-mcp"], {
	cwd: backendRoot,
	stdio: "inherit",
	windowsHide: true,
});
if (mcp.error) {
	console.error(`failed to build ao-mcp: ${mcp.error.message}`);
	process.exit(1);
}
if (mcp.status !== 0) process.exit(mcp.status ?? 1);

if (isWindowsDev) {
	writeFileSync(windowsDevManifestPath, `${JSON.stringify({ path: buildOutPath }, null, 2)}\n`);
	cleanupOldWindowsDevDaemons(buildOutPath);
}

function cleanupOldWindowsDevDaemons(activePath) {
	const activeDir = activePath ? dirname(activePath) : "";
	let entries;
	try {
		entries = readdirSync(outDir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && entry.name.startsWith("dev-"))
			.map((entry) => {
				const dir = join(outDir, entry.name);
				return { dir, mtimeMs: statSync(dir).mtimeMs };
			})
			.sort((a, b) => b.mtimeMs - a.mtimeMs);
	} catch {
		return;
	}
	for (const entry of entries.slice(activePath ? 5 : 0)) {
		if (entry.dir === activeDir) continue;
		try {
			rmSync(entry.dir, { recursive: true, force: true });
		} catch {
			// Old session processes can keep their exe locked. They will be cleaned
			// up by a later dev build after the process exits.
		}
	}
}
