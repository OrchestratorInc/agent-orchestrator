import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { AoError } from "../../../packages/shared/telemetry/ao-error";
import type { WrappedStats } from "../shared/wrapped";
import type { WrappedSnapshot, WrappedTally } from "./wrapped-stats";

type Saved = { version: 3; tallyVersion: 1; db: string; year: number; at: number; stats: WrappedStats | null; tally: WrappedTally | null };

export function wrappedDatabasePath(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
	return env.AO_WRAPPED_DB?.trim() || path.join(home, ".ao", "data", "ao.db");
}

function isTally(value: unknown, year: number): value is WrappedTally {
	const tally = value as Partial<WrappedTally> | null;
	return typeof tally === "object" && tally !== null && tally.year === year && typeof tally.zone === "string"
		&& Number.isFinite(tally.upTo) && typeof tally.upToId === "string" && Array.isArray(tally.conversations)
		&& tally.conversations.every((entry) => Array.isArray(entry) && typeof entry[0] === "string" && Number.isFinite(entry[1]) && Array.isArray(entry[2])
			&& entry[2].every((turn) => Array.isArray(turn) && (turn[0] === null || typeof turn[0] === "string") && Number.isFinite(turn[1])));
}

export type WrappedStatsCache = {
	stats(): Promise<WrappedStats | null>;
	warm(): void;
};

export function createWrappedStatsCache(options: {
	file: string;
	db: string;
	year: number;
	worker: string;
	freshForMs?: number;
	now?: () => number;
}): WrappedStatsCache {
	const { file, db, year, worker } = options;
	const freshForMs = options.freshForMs ?? 60_000;
	const now = options.now ?? Date.now;
	let saved: Saved | null = null;
	let carried: WrappedTally | null = null;
	let loading: Promise<void> | null = null;
	let running: Promise<Saved> | null = null;

	const load = () => loading ??= readFile(file, "utf8").then((text) => {
		const parsed = JSON.parse(text) as Partial<Saved> | null;
		if (saved || parsed?.db !== db || parsed.year !== year) return;
		const record = (value: unknown) => value === null || (typeof value === "object" && !Array.isArray(value));
		const tallyKept = (parsed.tallyVersion ?? 1) === 1;
		if (parsed.version === 3 && tallyKept && Number.isFinite(parsed.at) && record(parsed.stats) && (parsed.tally === null || isTally(parsed.tally, year))) saved = parsed as Saved;
		// Stats saved in an older shape are read again, but their command tally, the slow part, still holds.
		else if (tallyKept && isTally(parsed.tally, year)) carried = parsed.tally;
	}).catch(() => undefined);

	const read = (tally: WrappedTally | null) => new Promise<WrappedSnapshot>((resolve, reject) => {
		const thread = new Worker(worker, { workerData: { file: db, year, tally } });
		const onExit = (code: number) => reject(new AoError("WRAPPED_WORKER_EXITED", `Wrapped worker exited without a result (${code}).`));
		thread.once("exit", onExit);
		thread.once("error", reject);
		thread.once("message", (snapshot: WrappedSnapshot) => {
			thread.off("exit", onExit);
			resolve(snapshot);
		});
	});

	const persist = async (next: Saved) => {
		await mkdir(path.dirname(file), { recursive: true });
		const temporary = `${file}.${process.pid}.tmp`;
		await writeFile(temporary, JSON.stringify(next), { mode: 0o600 });
		await rename(temporary, file);
	};

	const refresh = () => running ??= (async () => {
		await load();
		const startedAt = now();
		const snapshot = await read(saved?.tally ?? carried);
		const next: Saved = { version: 3, tallyVersion: 1, db, year, at: startedAt, ...snapshot };
		saved = next;
		await persist(next).catch((error: unknown) => console.warn("[wrapped] could not save stats", error));
		return next;
	})().finally(() => {
		running = null;
	});

	const refreshQuietly = () => void refresh().catch((error: unknown) => console.warn("[wrapped] could not refresh stats", error));

	return {
		async stats() {
			await load();
			if (!saved) return (await refresh()).stats;
			if (now() - saved.at > freshForMs) refreshQuietly();
			return saved.stats;
		},
		warm() {
			void load().then(() => {
				if (!saved || now() - saved.at > freshForMs) refreshQuietly();
			});
		},
	};
}
