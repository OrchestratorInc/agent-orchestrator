import { execFile } from "node:child_process";
import { createReadStream, existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { components } from "../api/schema";

type Window = components["schemas"]["AgentAccountLimitWindow"];
type Bucket = { window: string; remaining_fraction?: number; reset_time?: string };
type Group = { name: string; buckets: Bucket[] };
type GeminiReport = { command?: { data?: { groups?: Group[] } } };

export function geminiWindows(report: GeminiReport): Window[] {
	const group = report.command?.data?.groups?.find(g => /^gemini( models)?$/i.test(g.name));
	return (group?.buckets ?? []).flatMap(b => {
		const durationMinutes = b.window === "5h" ? 300 : b.window === "weekly" ? 10080 : 0;
		const left = b.remaining_fraction;
		if (!durationMinutes || typeof left !== "number" || !Number.isFinite(left) || left < 0 || left > 1) return [];
		return [{ id: b.window, label: b.window, durationMinutes, usedPercent: (1 - left) * 100, resetsAt: b.reset_time || null }];
	});
}

async function geminiUsage(pilotDir?: string) {
	const home = homedir();
	const paths = process.platform === "win32"
		? [pilotDir && join(pilotDir, "bin/agy.exe"), process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "agy/bin/agy.exe")]
		: [join(home, ".local/bin/agy"), "/usr/local/bin/agy", "/opt/homebrew/bin/agy"];
	const binary = paths.find(file => file && existsSync(file));
	if (!binary) return [];
	// Earlier CLIs may treat "usage" as a prompt. Never start a model turn.
	const run = promisify(execFile);
	const options = { windowsHide: true, timeout: 20000, cwd: home };
	const version = (await run(binary, ["--version"], options)).stdout.match(/(\d+)\.(\d+)\.(\d+)/);
	if (!version || (+version[1] < 1 || (+version[1] === 1 && (+version[2] < 5 || (+version[2] === 5 && +version[3] < 22))))) return [];
	const { stdout } = await run(binary, ["usage", "--json"], options);
	return geminiWindows(JSON.parse(stdout));
}

// USD per million tokens: https://dev.meta.ai/docs/pricing-rate-limits
// Cached input is included in input_tokens, reasoning in output_tokens.
type Tokens = { input_tokens: number; cached_tokens?: number; output_tokens: number };
export function museCost(model: string, usage: Tokens): number | null {
	const { input_tokens: input, cached_tokens: cached = 0, output_tokens: output } = usage;
	if (![input, cached, output].every(n => Number.isSafeInteger(n) && n >= 0) || cached > input) return null;
	const rates = /^muse-spark-1\.[23]-contributor$/.test(model) ? [0.10, 0.002, 0.20]
		: /^muse-spark-1\.[123]$/.test(model) ? [1.25, 0.15, 4.25]
		: model === "muse-wonder-1.0" ? [4, 0.20, 20]
		: model === "muse-ember-1.1" ? [0.07, 0.002, 0.35]
		: model === "muse-ember-1.0" ? (input > 200000 ? [0.30, 0.012, 1.50] : [0.10, 0.004, 0.50])
		: null;
	return rates && ((input - cached) * rates[0] + cached * rates[1] + output * rates[2]) / 1e6;
}

type Frame = { id: string; recorded_at: number; payload?: { event?: { kind: string; model: string; usage: Tokens } }; children?: Frame[] };

export async function monthlyMuse(root: string, now: Date) {
	const start = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
	const seen = new Set<string>();
	let usd = 0;
	let partial = false;
	function count(frame: Frame) {
		for (const child of frame.children ?? []) count(child);
		const event = frame.payload?.event;
		if (event?.kind !== "model_completed" || seen.has(frame.id)) return;
		if (!Number.isFinite(frame.recorded_at) || !frame.id) { partial = true; return; }
		const time = frame.recorded_at / 1000;
		if (time < start || time > now.getTime()) return;
		seen.add(frame.id);
		const cost = event.usage && museCost(event.model, event.usage);
		if (cost == null) partial = true;
		else usd += cost;
	}
	// Only aggregate usage leaves the main process. Ignore prior inactive sessions.
	async function scan(dir: string, depth: number) {
		for (const file of await readdir(dir, { withFileTypes: true })) {
			const path = join(dir, file.name);
			if (file.isDirectory() && depth < 4) await scan(path, depth + 1);
			if (!file.isFile() || file.name !== "session.jsonl" || (await stat(path)).mtimeMs < start) continue;
			const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
			for await (const line of lines) {
				if (!line.includes("model_completed")) continue;
				try { count(JSON.parse(line)); } catch { partial = true; }
			}
		}
	}
	await scan(root, 0);
	return { usd, partial };
}

let cached: { expires: number; reading: Promise<LocalUsage> } | undefined;
export type LocalUsage = { gemini: Window[]; muse: { usd: number; partial: boolean } | null; checked: number };
export function readLocalUsage(): Promise<LocalUsage> {
	const now = new Date();
	if (cached && cached.expires > now.getTime()) return cached.reading;
	const worker = process.env.AO_QUEUE_WORKER_CONFIG;
	const root = join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "muse/sessions");
	const reading = Promise.all([geminiUsage(worker ? dirname(worker) : undefined).catch(() => []),
		monthlyMuse(root, now).catch(() => null)]).then(([gemini, muse]) => ({ gemini, muse, checked: now.getTime() }));
	cached = { expires: Math.min(now.getTime() + 300000, new Date(now.getFullYear(), now.getMonth() + 1, 1).getTime()), reading };
	return reading;
}
