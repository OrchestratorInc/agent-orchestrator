#!/usr/bin/env node
// Cold-launch benchmark for two packaged desktop builds on one machine.
//
// Launches each build in turn (ABBA order, so drift over the run hits both
// equally), waits for the "launch timing:" line main prints once the first
// frame showing the workspace is on screen, quits the app and its daemon, and
// repeats. Each build gets its own home folder, data dir and daemon port, so the
// two never share a database, a Chromium profile or a running daemon. The first
// round of each build is a warm-up (database migrations, OS first-run scans)
// and is left out of the results.
//
// Usage:
//   node launch-benchmark.mjs --app base=<binary> --app head=<binary> \
//     [--runs 12] [--work <dir>] [--out results.json] [--flag <electron flag>]...
//
// Writes a markdown table to $GITHUB_STEP_SUMMARY when it is set.

import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

const args = process.argv.slice(2);
const apps = [];
const flags = [];
let runs = 12;
let work = path.resolve("launch-bench-work");
let out = path.resolve("launch-bench-results.json");
for (let i = 0; i < args.length; i++) {
	const arg = args[i];
	const value = args[++i];
	if (arg === "--app") {
		const eq = value.indexOf("=");
		apps.push({ label: value.slice(0, eq), bin: value.slice(eq + 1) });
	} else if (arg === "--runs") runs = Number(value);
	else if (arg === "--work") work = path.resolve(value);
	else if (arg === "--out") out = path.resolve(value);
	else if (arg === "--flag") flags.push(value);
	else throw new Error(`unknown argument ${arg}`);
}
if (apps.length === 0 || !(runs > 1)) throw new Error("need at least one --app and --runs > 1");

const isWindows = process.platform === "win32";
const LAUNCH_TIMEOUT_MS = 120_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

apps.forEach((app, index) => {
	app.port = 3611 + index;
	app.home = path.join(work, app.label, "home");
	app.logs = path.join(work, app.label, "logs");
	mkdirSync(app.home, { recursive: true });
	mkdirSync(app.logs, { recursive: true });
	app.results = [];
});

function appEnv(app) {
	const env = {};
	// Nothing from the runner's own AO setup may reach the app under test.
	for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("AO_")) env[key] = value;
	Object.assign(env, {
		HOME: app.home,
		AO_PORT: String(app.port),
		AO_TELEMETRY_RENDERER: "off",
		AO_TELEMETRY_REMOTE: "off",
		AO_TELEMETRY_POSTHOG_KEY: "",
		AO_SENTRY_DSN: "",
	});
	// Windows resolves known folders (Downloads and others) from the real
	// profile, and the app fails to start under a substitute USERPROFILE, so
	// there the builds share the Chromium profile and keep their own data dir.
	if (isWindows) {
		if (process.env.HOME) env.HOME = process.env.HOME;
		else delete env.HOME;
		env.AO_DATA_DIR = path.join(app.home, ".ao", "data");
		env.AO_RUN_FILE = path.join(app.home, ".ao", "running.json");
	} else {
		env.TMUX_TMPDIR = path.join(app.home, "tmux");
		mkdirSync(env.TMUX_TMPDIR, { recursive: true });
	}
	return env;
}

function parseTiming(line) {
	const marks = {};
	for (const match of line.matchAll(/(\w+)=(\d+)ms/g)) marks[match[1]] = Number(match[2]);
	return marks;
}

function portPids(port) {
	if (isWindows) {
		const result = spawnSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8" });
		const pids = new Set();
		for (const row of (result.stdout ?? "").split(/\r?\n/)) {
			const cols = row.trim().split(/\s+/);
			if (cols.length >= 5 && cols[3] === "LISTENING" && cols[1].endsWith(`:${port}`)) pids.add(cols[4]);
		}
		return [...pids];
	}
	const result = spawnSync("lsof", ["-tiTCP:" + port, "-sTCP:LISTEN"], { encoding: "utf8" });
	return (result.stdout ?? "").split(/\s+/).filter(Boolean);
}

function portOpen(port) {
	return new Promise((resolve) => {
		const socket = net.connect({ host: "127.0.0.1", port });
		socket.once("connect", () => { socket.destroy(); resolve(true); });
		socket.once("error", () => resolve(false));
	});
}

function killTree(pid, force) {
	if (isWindows) {
		spawnSync("taskkill", ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])], { stdio: "ignore" });
		return;
	}
	try { process.kill(Number(pid), force ? "SIGKILL" : "SIGTERM"); } catch {}
}

async function stopApp(app, child) {
	const exited = new Promise((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) resolve();
		else child.once("exit", resolve);
	});
	const daemonPids = portPids(app.port);
	killTree(child.pid, isWindows);
	await Promise.race([exited, sleep(10_000)]);
	killTree(child.pid, true);
	await Promise.race([exited, sleep(5_000)]);
	// The app-owned daemon exits with the app; make sure, by the pid that held the port.
	await sleep(1_000);
	for (const pid of [...daemonPids, ...portPids(app.port)]) killTree(pid, true);
	for (let i = 0; i < 100 && (await portOpen(app.port)); i++) await sleep(100);
	// Let the OS finish tearing down the last run before the next cold launch.
	await sleep(2_000);
}

async function launch(app, round) {
	const logPath = path.join(app.logs, `run-${round}.log`);
	const startedAt = performance.now();
	const child = spawn(app.bin, flags, { env: appEnv(app), stdio: ["ignore", "pipe", "pipe"], windowsHide: false });
	let output = "";
	let resolveLine;
	const lineSeen = new Promise((resolve) => { resolveLine = resolve; });
	const onData = (chunk) => {
		output += chunk.toString();
		const match = output.match(/launch timing:[^\r\n]*/);
		if (match) resolveLine({ line: match[0], wallMs: Math.round(performance.now() - startedAt) });
	};
	child.stdout.on("data", onData);
	child.stderr.on("data", onData);
	child.once("exit", () => resolveLine(null));
	child.once("error", (error) => { output += `\nspawn error: ${error.message}\n`; resolveLine(null); });
	const seen = await Promise.race([lineSeen, sleep(LAUNCH_TIMEOUT_MS).then(() => null)]);
	// A short settle so the log captures anything printed right after the line.
	await sleep(500);
	await stopApp(app, child);
	writeFileSync(logPath, output);
	if (!seen) {
		console.log(`${app.label} #${round}: no launch timing line (log tail below)`);
		console.log(output.split(/\r?\n/).slice(-40).join("\n"));
		return null;
	}
	const marks = { ...parseTiming(seen.line), wallMs: seen.wallMs };
	console.log(`${app.label} #${round}: ${seen.line} wall=${seen.wallMs}ms`);
	return marks;
}

for (let round = 0; round < runs; round++) {
	const order = round % 2 === 0 ? apps : [...apps].reverse();
	for (const app of order) {
		const marks = await launch(app, round);
		if (round > 0 && marks) app.results.push(marks);
	}
}

const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};
const keys = [];
for (const app of apps) for (const marks of app.results) for (const key of Object.keys(marks)) if (!keys.includes(key)) keys.push(key);
const summary = {
	platform: `${process.platform}-${process.arch}`,
	runs: runs - 1,
	apps: apps.map((app) => ({
		label: app.label,
		samples: app.results.length,
		median: Object.fromEntries(keys.map((key) => [key, median(app.results.map((r) => r[key]).filter((v) => v !== undefined))])),
		results: app.results,
	})),
};

const header = `| step | ${apps.map((app) => `${app.label} median (n=${app.results.length})`).join(" | ")} |${apps.length === 2 ? " change |" : ""}`;
const rows = keys.map((key) => {
	const values = summary.apps.map((app) => app.median[key]);
	const cells = values.map((value) => (Number.isFinite(value) ? `${value} ms` : "-"));
	const change = apps.length === 2 && values.every(Number.isFinite) ? ` ${values[1] - values[0] > 0 ? "+" : ""}${values[1] - values[0]} ms |` : apps.length === 2 ? " - |" : "";
	return `| ${key} | ${cells.join(" | ")} |${change}`;
});
// How often a head launch beat a base launch (0.5 is no difference), with the
// Mann-Whitney z, so a median gap within the runner's noise reads as such.
let odds = "";
if (apps.length === 2) {
	const [a, b] = apps.map((app) => app.results.map((r) => r.wallMs));
	let wins = 0;
	for (const x of b) for (const y of a) wins += x < y ? 1 : x === y ? 0.5 : 0;
	const n = a.length * b.length;
	const z = n ? (wins - n / 2) / Math.sqrt((n * (a.length + b.length + 1)) / 12) : 0;
	odds = `${apps[1].label} launch faster than ${apps[0].label}: ${n ? Math.round((wins / n) * 100) : 0}% of pairs (z=${z.toFixed(2)}; |z| under 2 is within noise)`;
	summary.headFasterShare = n ? wins / n : null;
	summary.z = z;
}
writeFileSync(out, JSON.stringify(summary, null, 2));
const table = [`### Launch benchmark, ${summary.platform}`, "", header, `|---|${apps.map(() => "---|").join("")}${apps.length === 2 ? "---|" : ""}`, ...rows, "", odds, ""].join("\n");
console.log(table);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`);
if (apps.some((app) => app.results.length === 0)) process.exitCode = 1;
