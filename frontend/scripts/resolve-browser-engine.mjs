import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_FRONTEND_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

const PRIVATE_PACKAGE_SEGMENTS = ["node_modules", "@orchestratorinc", "browser-engine"];

function isDirectory(dirPath) {
	try {
		return existsSync(dirPath) && statSync(dirPath).isDirectory();
	} catch {
		return false;
	}
}

function resolveEntriesFromDir(dirPath, preferSource) {
	const srcEntries = {
		root: path.join(dirPath, "src", "index.ts"),
		cdp: path.join(dirPath, "src", "cdp", "index.ts"),
		repl: path.join(dirPath, "src", "repl", "index.ts"),
		replWorker: path.join(dirPath, "src", "repl", "worker.ts"),
	};
	const distEntries = {
		root: path.join(dirPath, "dist", "index.js"),
		cdp: path.join(dirPath, "dist", "cdp", "index.js"),
		repl: path.join(dirPath, "dist", "repl", "index.js"),
		replWorker: path.join(dirPath, "dist", "repl", "worker.js"),
	};
	const hasAll = (entries) => Object.values(entries).every((file) => existsSync(file));

	const order = preferSource ? [srcEntries, distEntries] : [distEntries, srcEntries];
	for (const entries of order) {
		if (hasAll(entries)) {
			const nodeModulesDir = path.join(dirPath, "node_modules");
			return {
				root: dirPath,
				entries,
				nodeModulesDir: isDirectory(nodeModulesDir) ? nodeModulesDir : null,
			};
		}
	}
	return null;
}

/**
 * Resolves the optional `@orchestratorinc/browser-engine` package when present:
 * 1. `process.env.AO_BROWSER_ENGINE_PATH` (if set and directory exists)
 * 2. `frontend/node_modules/@orchestratorinc/browser-engine` (if installed)
 *
 * Returns `{ root, entries: { root, cdp, repl, replWorker }, nodeModulesDir }`
 * when present, or `null` for OSS builds (which alias to `engine-stub.ts`).
 */
export function resolveBrowserEngine(frontendRoot = DEFAULT_FRONTEND_ROOT) {
	const envPath = process.env.AO_BROWSER_ENGINE_PATH?.trim();
	if (envPath) {
		const candidate = path.resolve(envPath);
		if (isDirectory(candidate)) {
			const resolved = resolveEntriesFromDir(candidate, true);
			if (resolved) return resolved;
		}
	}

	const installedCandidate = path.join(frontendRoot, ...PRIVATE_PACKAGE_SEGMENTS);
	if (isDirectory(installedCandidate)) {
		const resolved = resolveEntriesFromDir(installedCandidate, false);
		if (resolved) return resolved;
	}

	return null;
}

/**
 * Returns Vite/Vitest `resolve.alias` entries for `@ao/browser-engine-optional*`,
 * pointing to the resolved optional engine when present or to `engine-stub.ts`
 * in OSS builds. More specific subpaths are ordered before the base specifier.
 */
export function resolveBrowserEngineAliases(frontendRoot = DEFAULT_FRONTEND_ROOT) {
	const resolved = resolveBrowserEngine(frontendRoot);
	const stubPath = path.join(
		frontendRoot,
		"src",
		"main",
		"browser-host",
		"engine-stub.ts",
	);
	if (!resolved) {
		return {
			"@ao/browser-engine-optional/repl/worker": stubPath,
			"@ao/browser-engine-optional/repl": stubPath,
			"@ao/browser-engine-optional/cdp": stubPath,
			"@ao/browser-engine-optional": stubPath,
		};
	}
	return {
		"@ao/browser-engine-optional/repl/worker": resolved.entries.replWorker,
		"@ao/browser-engine-optional/repl": resolved.entries.repl,
		"@ao/browser-engine-optional/cdp": resolved.entries.cdp,
		"@ao/browser-engine-optional": resolved.entries.root,
	};
}
