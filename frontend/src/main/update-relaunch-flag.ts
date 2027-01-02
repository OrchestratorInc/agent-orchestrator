import { randomUUID } from "node:crypto";
import { readFileSync, renameSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

// Cross-platform "this boot is a post-update relaunch" signal.
//
// macOS already runs a richer marker (update-restart/active.json) that the native
// update helper watches for its terminate handshake; that mechanism is owned end
// to end by mac-update-progress.ts and the Swift helper and must not be perturbed
// just to drive renderer copy. This is a separate, single-purpose marker written
// on every platform right before quitAndInstall so the renderer can swap the
// startup loader phrases to "Updating / Restarting AO". It reuses the same
// update-restart directory and atomic-write style; it does not touch active.json.
//
// Correctness: the flag is true only for a genuine post-update relaunch of THIS
// version and never sticks. The marker records the version being installed; after
// the swap the relaunched process reports that same version, so a mismatch (the
// update failed and the old build relaunched) reads as false. A watched AppImage waits for the matching boot.

const RELAUNCH_FLAG_FILE = "relaunch-flag.json";
const FLAG_LIFETIME_MS = 30 * 60_000;

export type RelaunchMarker = { file: string; contents: string };

type RelaunchFlag = {
	version: string;
	fromPID: number;
	startedAt: number;
	appImage?: boolean;
};

function flagDir(stateDir: string): string {
	return path.join(stateDir, "update-restart");
}

export function claimDesktopInstance(runFile: string | null, requestLock: () => boolean): boolean {
	const expected = process.env.AO_APPIMAGE_RETRY;
	if (!expected || process.platform !== "linux") return requestLock();
	delete process.env.AO_APPIMAGE_RETRY;
	if (!runFile) return false;
	const file = path.join(flagDir(path.dirname(runFile)), RELAUNCH_FLAG_FILE);
	const current = () => {
		try {
			return readFileSync(file, "utf8") === expected;
		} catch {
			return false;
		}
	};
	return current() && requestLock() && current();
}

let markerQueue = Promise.resolve();

function serializeMarker<T>(operation: () => Promise<T>): Promise<T> {
	const result = markerQueue.then(operation);
	markerQueue = result.then(() => undefined, () => undefined);
	return result;
}

async function atomicJSON(file: string, value: unknown, signal?: AbortSignal): Promise<RelaunchMarker> {
	const contents = JSON.stringify(value);
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, contents, { mode: 0o600, signal });
		if (signal) {
			// A timeout must not run between the last check and publication.
			signal.throwIfAborted();
			renameSync(temporary, file);
		} else {
			await rename(temporary, file);
		}
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
	return { file, contents };
}

/** Written on the quitAndInstall path, just before the app hands off to the installer. */
export async function markUpdateRelaunch(options: {
	stateDir: string;
	version: string;
	pid?: number;
	appImage?: boolean;
	signal?: AbortSignal;
	now?: number;
}): Promise<RelaunchMarker> {
	const dir = flagDir(options.stateDir);
	// mac-update-progress already ensures this directory on darwin; recreate it
	// defensively so the non-darwin path (no helper) does not depend on that.
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const flag: RelaunchFlag = {
		version: options.version,
		fromPID: options.pid ?? process.pid,
		startedAt: options.now ?? Date.now(),
		...(options.appImage ? { appImage: true, attempt: randomUUID() } : {}),
	};
	return serializeMarker(() => atomicJSON(path.join(dir, RELAUNCH_FLAG_FILE), flag, options.signal));
}

/**
 * Read + validate + consume the marker. Returns true exactly once, only when the
 * current boot is a genuine post-update relaunch of the running version.
 */
export async function consumeUpdateRelaunchFlag(options: {
	stateDir: string;
	version: string;
	pid?: number;
	now?: number;
}): Promise<boolean> {
	const file = path.join(flagDir(options.stateDir), RELAUNCH_FLAG_FILE);
	return serializeMarker(() => consumeMarker(file, options.version, options.now));
}

async function consumeMarker(file: string, version: string, now?: number): Promise<boolean> {
	let contents: string;
	try {
		contents = await readFile(file, "utf8");
	} catch {
		// No marker is the normal case.
		return false;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(contents);
	} catch {
		parsed = null;
	}
	const flag = typeof parsed === "object" && parsed !== null ? parsed as Partial<RelaunchFlag> : {};
	const age = typeof flag.startedAt === "number" ? (now ?? Date.now()) - flag.startedAt : NaN;
	const valid = typeof flag.version === "string" &&
		typeof flag.fromPID === "number" && Number.isInteger(flag.fromPID) && flag.fromPID > 0 &&
		Number.isFinite(age) && age >= 0 && age <= FLAG_LIFETIME_MS;
	if (valid && flag.appImage === true && flag.version !== version) return false;
	await rm(file, { force: true }).catch(() => undefined);
	return valid && flag.version === version;
}
