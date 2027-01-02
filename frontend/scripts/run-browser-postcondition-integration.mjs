import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { build } from "vite";
import {
	resolveBrowserEngine,
	resolveBrowserEngineAliases,
} from "./resolve-browser-engine.mjs";

const require = createRequire(import.meta.url);
const electron = require("electron");
const frontendRoot = path.resolve(import.meta.dirname, "..");
const outputRoot = path.join(os.homedir(), ".ao", "dev", "browser-integration");
await mkdir(outputRoot, { recursive: true });
const outputDirectory = await mkdtemp(path.join(outputRoot, "postcondition-"));
const entry = path.join(frontendRoot, "src", "main", "browser-action-postconditions.integration.ts");
const workerEntry = path.join(frontendRoot, "src", "main", "browser-host", "browser-repl-worker.ts");
const fixture = path.join(frontendRoot, "test", "fixtures", "browser-action-postconditions", "guarded-navigation.html");

async function terminateProcessTree(child) {
	if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
	if (process.platform === "win32") {
		await new Promise((resolve) => {
			const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
				stdio: "ignore",
				windowsHide: true,
			});
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timeout);
				resolve();
			};
			const timeout = setTimeout(() => {
				killer.kill("SIGKILL");
				child.kill("SIGKILL");
				finish();
			}, 5_000);
			killer.once("error", () => {
				child.kill("SIGKILL");
				finish();
			});
			killer.once("exit", finish);
		});
		return;
	}
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch {
		child.kill("SIGKILL");
	}
}

try {
	const resolvedEngine = resolveBrowserEngine(frontendRoot);
	const alias = resolveBrowserEngineAliases(frontendRoot);
	const external = [
		"electron",
		"quickjs-emscripten-core",
		/^@jitl\/quickjs-/,
	];
	await build({
		configFile: false,
		logLevel: "error",
		resolve: { alias },
		ssr: { noExternal: ["ws"] },
		build: {
			emptyOutDir: true,
			outDir: outputDirectory,
			ssr: entry,
			target: "node20",
			rollupOptions: {
				external,
				output: {
					entryFileNames: "browser-postcondition-integration.cjs",
					format: "cjs",
				},
			},
		},
	});
	await build({
		configFile: false,
		logLevel: "error",
		resolve: { alias },
		build: {
			emptyOutDir: false,
			outDir: outputDirectory,
			ssr: workerEntry,
			target: "node20",
			rollupOptions: {
				external,
				output: {
					entryFileNames: "browser-repl-worker.cjs",
					format: "cjs",
				},
			},
		},
	});

	const bundle = path.join(outputDirectory, "browser-postcondition-integration.cjs");
	const userData = path.join(outputDirectory, "user-data");
	await mkdir(userData);
	// Electron worker_threads ignore NODE_PATH, so when the optional browser
	// engine is linked, symlink its external QuickJS runtime packages next to
	// the temporary CJS worker bundle.
	if (resolvedEngine) {
		const tempNodeModules = path.join(outputDirectory, "node_modules");
		await mkdir(tempNodeModules, { recursive: true });
		const searchRoots = [
			...(resolvedEngine.nodeModulesDir ? [resolvedEngine.nodeModulesDir] : []),
			path.resolve(resolvedEngine.root, "..", ".."),
			path.join(frontendRoot, "node_modules"),
		];
		for (const pkg of ["quickjs-emscripten-core", "@jitl"]) {
			const pkgSource = searchRoots
				.map((rootDir) => path.join(rootDir, pkg))
				.find((candidate) => existsSync(candidate));
			if (!pkgSource) {
				throw new Error(`Optional browser engine runtime dependency missing: ${pkg}`);
			}
			await symlink(pkgSource, path.join(tempNodeModules, pkg), "junction");
		}
	}
	const command = process.platform === "linux" ? "xvfb-run" : electron;
	const args = [
		...(process.platform === "linux" ? ["-a", electron] : []),
		...(process.platform === "linux" ? ["--no-sandbox", "--disable-gpu"] : []),
		bundle,
	];
	await new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			cwd: frontendRoot,
			detached: process.platform !== "win32",
			env: {
				...process.env,
				AO_BROWSER_POSTCONDITION_FIXTURE: fixture,
				AO_BROWSER_POSTCONDITION_USER_DATA: userData,
			},
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		let settled = false;
		let timedOut = false;
		let resultReceived = false;
		let stdoutBuffer = "";
		const finish = (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			if (error) reject(error);
			else resolve();
		};
		const timeout = setTimeout(async () => {
			timedOut = true;
			await terminateProcessTree(child);
			finish(new Error("browser action postcondition integration timed out"));
		}, 120_000);
		child.once("error", (error) => {
			finish(error);
		});
		child.stdout.setEncoding("utf8");
		child.stderr.pipe(process.stderr);
		child.stdout.on("data", (chunk) => {
			stdoutBuffer += chunk;
			const lines = stdoutBuffer.split(/\r?\n/);
			stdoutBuffer = lines.pop() ?? "";
			for (const line of lines) {
				const match = /^AO_BROWSER_POSTCONDITION_RESULT:(\d+)$/.exec(line);
				if (!match) {
					process.stdout.write(`${line}\n`);
					continue;
				}
				if (resultReceived) continue;
				resultReceived = true;
				const resultCode = Number(match[1]);
				void terminateProcessTree(child).then(() => {
					if (resultCode === 0) finish();
					else finish(new Error(`browser action postcondition integration reported ${resultCode}`));
				});
			}
		});
		child.once("exit", (code, signal) => {
			if (resultReceived) return;
			if (timedOut) finish(new Error("browser action postcondition integration timed out"));
			else if (code === 0) finish();
			else finish(new Error(`browser action postcondition integration exited with ${code ?? signal}`));
		});
	});
} finally {
	await rm(outputDirectory, {
		recursive: true,
		force: true,
		maxRetries: 10,
		retryDelay: 100,
	});
}
