// The npm Electron is only linker-signed: editing its Info.plist and icon keeps its signature and macOS permissions.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEV_APP_NAME = "Orchestrator Dev";
const LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const DEV_ELECTRON = /\/node_modules\/electron\/dist\/Electron\.app\/Contents\/MacOS\/Electron$/;

export function devAppName(checkoutDir) {
	for (const segment of [path.basename(checkoutDir), path.basename(path.dirname(checkoutDir))]) {
		const match = /-(\d+)$/.exec(segment);
		if (match) return `${DEV_APP_NAME} · ${match[1]}`;
	}
	return DEV_APP_NAME;
}

function plistValue(plist, key) {
	const result = spawnSync("plutil", ["-extract", key, "raw", "-o", "-", plist], { encoding: "utf8" });
	return result.status === 0 ? result.stdout.trim() : null;
}

export function brandDevAppBundle({ executablePath, name, icon, register = (bundle) => spawnSync(LSREGISTER, ["-f", bundle]) }) {
	if (!DEV_ELECTRON.test(executablePath)) throw new Error(`refusing to brand a bundle that is not a dev Electron: ${executablePath}`);
	const bundle = path.resolve(executablePath, "..", "..", "..");
	const plist = path.join(bundle, "Contents", "Info.plist");
	let changed = false;
	for (const key of ["CFBundleName", "CFBundleDisplayName"]) {
		if (plistValue(plist, key) === name) continue;
		const result = spawnSync("plutil", ["-replace", key, "-string", name, plist], { encoding: "utf8" });
		if (result.status !== 0) throw new Error(`plutil could not set ${key}: ${result.stderr}`);
		changed = true;
	}
	const bundleIcon = path.join(bundle, "Contents", "Resources", plistValue(plist, "CFBundleIconFile") ?? "electron.icns");
	if (!existsSync(bundleIcon) || !readFileSync(bundleIcon).equals(readFileSync(icon))) {
		copyFileSync(icon, bundleIcon);
		changed = true;
	}
	if (changed) register(bundle);
	return { bundle, changed };
}

export function prepareDevApp(env = process.env, platform = process.platform) {
	const name = devAppName(path.dirname(frontendDir));
	env.AO_DEV_APP_NAME = name;
	if (platform !== "darwin") return { name };
	const executablePath = createRequire(import.meta.url)("electron");
	const { changed } = brandDevAppBundle({ executablePath, name, icon: path.join(frontendDir, "assets", "icon-dev.icns") });
	return { name, changed };
}

export function devProcesses(psOutput, checkoutFrontendDir, platform = process.platform) {
	const executable = path.join(
		checkoutFrontendDir,
		"node_modules",
		"electron",
		"dist",
		...(platform === "darwin" ? ["Electron.app", "Contents", "MacOS", "Electron"] : ["electron"]),
	);
	const modules = path.join(checkoutFrontendDir, "node_modules");
	const cli = path.join(modules, "@electron-forge", "cli", "dist");
	const launchers = [path.join(modules, ".bin", "electron-forge"), path.join(cli, "electron-forge.js")];
	const startScript = path.join(cli, "electron-forge-start.js");
	const electron = [];
	const forge = [];
	for (const line of psOutput.split("\n")) {
		const match = /^\s*(\d+)\s+(.+)$/.exec(line);
		if (!match) continue;
		const [, pid, command] = match;
		if (command === executable || command.startsWith(`${executable} `)) {
			if (!command.includes(" --type=")) electron.push(Number(pid));
		} else if (isForgeStart(command, launchers, startScript)) {
			forge.push(Number(pid));
		}
	}
	return { electron, forge };
}

function isForgeStart(command, launchers, startScript) {
	for (const script of [...launchers, startScript]) {
		const at = command.indexOf(` ${script}`);
		if (at < 0 || !/^(\S*\/)?node(\.exe)?$/.test(command.slice(0, at))) continue;
		const rest = command.slice(at + 1 + script.length);
		if (script === startScript ? rest === "" || rest.startsWith(" ") : rest === " start" || rest.startsWith(" start ")) return true;
	}
	return false;
}

function processAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error.code === "EPERM";
	}
}

export async function stopProcesses(
	pids,
	{
		timeoutMs,
		kill = (pid, signal) => process.kill(pid, signal),
		isAlive = processAlive,
		sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		now = Date.now,
	},
) {
	const running = pids.filter(isAlive);
	for (const pid of running) {
		try {
			kill(pid, "SIGTERM");
		} catch {}
	}
	const deadline = now() + timeoutMs;
	let alive = running.filter(isAlive);
	while (alive.length > 0 && now() < deadline) {
		await sleep(200);
		alive = alive.filter(isAlive);
	}
	for (const pid of alive) {
		try {
			kill(pid, "SIGKILL");
		} catch {}
	}
	return { stopped: running.filter((pid) => !alive.includes(pid)), killed: alive };
}

async function stop(args) {
	if (process.platform === "win32") {
		console.error("dev:stop supports macOS and Linux. On Windows, press Ctrl+C in the terminal running npm run dev.");
		process.exit(1);
	}
	const flag = args.indexOf("--timeout");
	const timeoutMs = (flag >= 0 ? Number(args[flag + 1]) : 30) * 1000;
	if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error("--timeout takes a number of seconds");
	const ps = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	if (ps.status !== 0) throw new Error(`ps failed: ${ps.stderr}`);
	const { electron, forge } = devProcesses(ps.stdout, realpathSync(frontendDir));
	if (electron.length === 0 && forge.length === 0) {
		console.log("[dev:stop] no dev app running from this checkout");
		return;
	}
	const app = await stopProcesses(electron, { timeoutMs });
	if (app.stopped.length) console.log(`[dev:stop] Electron quit: ${app.stopped.join(", ")}`);
	if (app.killed.length) console.warn(`[dev:stop] Electron still running after ${timeoutMs / 1000}s, sent SIGKILL: ${app.killed.join(", ")}`);
	const tooling = await stopProcesses(forge, { timeoutMs: 10_000 });
	if (tooling.stopped.length || tooling.killed.length) console.log(`[dev:stop] Forge stopped: ${[...tooling.stopped, ...tooling.killed].join(", ")}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [command, ...args] = process.argv.slice(2);
	if (command !== "stop") {
		console.error("usage: node scripts/dev-app.mjs stop [--timeout <seconds>]");
		process.exit(2);
	}
	stop(args).catch((error) => {
		console.error(`[dev:stop] ${error.message}`);
		process.exit(1);
	});
}
