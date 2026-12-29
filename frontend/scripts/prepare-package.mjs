import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(scriptsDir, "..");

const DESKTOP_TASKS = [
	{ name: "build:daemon", script: "build-daemon.mjs" },
	{ name: "build:browser-extension", script: "build-browser-extension.mjs" },
	{ name: "browser-runtime:prepare", script: "prepare-agent-browser.mjs" },
	{ name: "cloudflared:prepare", script: "prepare-cloudflared.mjs" },
	{ name: "build:acp-runtime", script: "build-acp-runtime.mjs" },
];

if (process.platform === "win32" && process.env.VITE_AO_LOCAL_USAGE === "on") {
	DESKTOP_TASKS.push({ name: "build:local-usage", script: "build-local-usage.mjs" });
}

const HOST_TASKS = [
	{ name: "build:daemon", script: "build-daemon.mjs" },
	{ name: "build:acp-runtime", script: "build-acp-runtime.mjs" },
];

function runTask({ name, script }) {
	return new Promise((resolve) => {
		const startedAt = Date.now();
		const chunks = [];
		const child = spawn(process.execPath, [path.join(scriptsDir, script)], {
			cwd: frontendRoot,
			stdio: ["ignore", "pipe", "pipe"],
		});
		child.stdout.on("data", (chunk) => chunks.push({ stream: "stdout", chunk }));
		child.stderr.on("data", (chunk) => chunks.push({ stream: "stderr", chunk }));
		child.on("error", (error) => {
			resolve({ name, ok: false, durationMs: Date.now() - startedAt, chunks, error });
		});
		child.on("close", (code, signal) => {
			resolve({
				name,
				ok: code === 0,
				code,
				signal,
				durationMs: Date.now() - startedAt,
				chunks,
			});
		});
	});
}

function flushResult(result) {
	const seconds = (result.durationMs / 1000).toFixed(1);
	const status = result.ok ? "ok" : `failed (${result.error?.message ?? result.code ?? result.signal})`;
	process.stdout.write(`==> ${result.name} (${seconds}s, ${status})\n`);
	for (const { stream, chunk } of result.chunks) {
		process[stream].write(chunk);
	}
}

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--host")) {
	console.error("Usage: prepare-package.mjs [--host]");
	process.exit(2);
}

const tasks = args[0] === "--host" ? HOST_TASKS : DESKTOP_TASKS;
let results;
if (process.env.AO_SERIAL_PREPARE === "1") {
	results = [];
	for (const task of tasks) {
		const result = await runTask(task);
		flushResult(result);
		results.push(result);
		if (!result.ok) break;
	}
} else {
	results = await Promise.all(
		tasks.map(async (task) => {
			const result = await runTask(task);
			flushResult(result);
			return result;
		}),
	);
}

const failed = results.filter((result) => !result.ok);
if (failed.length > 0) {
	console.error(`prepare-package failed: ${failed.map((result) => result.name).join(", ")}`);
	process.exit(1);
}
