import AsyncStorage from "@react-native-async-storage/async-storage";
import { AppState } from "react-native";
import { SPAWN_DRAFT_KEEP_MS } from "../spawnDraftKeep";
import type { CloudFileStartAttempt, CloudFileStartDeps, CloudFileStartStore } from "./actions";

// The phone's side of starting a Cloud task with files (actions.ts): where an
// unsettled start is kept, waiting for the foreground before a retry, and the
// hash each upload names.

const ATTEMPTS_KEY = "ao.cloud.fileStarts.v1";
/**
 * Longer than the spawn page keeps a draft. The page refreshes the attempt as
 * it saves the draft that holds its request id (touch), so the attempt always
 * outlives that draft: any Start from it finds the attempt and replays the
 * same keys, reaching the task it started instead of starting a second one.
 * The extra day covers the draft save's debounce and the refresh's throttle.
 */
const ATTEMPT_TTL_MS = SPAWN_DRAFT_KEEP_MS + 24 * 60 * 60 * 1000;
/** A refresh within this long of the last one writes nothing: a draft saves on every edit. */
const TOUCH_EVERY_MS = 60 * 60 * 1000;
/** The longest a retry waits for the app to come back before trying anyway. */
const FOREGROUND_WAIT_MS = 10 * 60 * 1000;

type Kept = Record<string, CloudFileStartAttempt & { at: number }>;

async function readKept(storage: Pick<typeof AsyncStorage, "getItem">): Promise<Kept> {
	// A read that fails throws: taken as empty, the next write would drop every kept start.
	const raw = await storage.getItem(ATTEMPTS_KEY);
	if (raw === null) return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Kept : {};
	} catch {
		// Unreadable for good: nothing in it can be recovered.
		return {};
	}
}

/**
 * Starts with files, kept on the phone: closed mid-start (or right after), the
 * app's draft keeps the request id, and its Start continues the same attempt
 * (the same session) rather than starting a second sandbox. Old entries are
 * dropped as it writes.
 */
export function storedFileStartAttempts(storage: Pick<typeof AsyncStorage, "getItem" | "setItem"> = AsyncStorage, now: () => number = Date.now): CloudFileStartStore {
	// Writes go one after another, so two steps of one start never race.
	let queue: Promise<unknown> = Promise.resolve();
	// A change that returns false leaves storage as it is.
	const update = (change: (kept: Kept) => boolean | void) => {
		const next = queue.then(async () => {
			const kept = await readKept(storage);
			const cutoff = now() - ATTEMPT_TTL_MS;
			for (const [id, attempt] of Object.entries(kept)) if (!(attempt.at > cutoff)) delete kept[id];
			if (change(kept) === false) return;
			await storage.setItem(ATTEMPTS_KEY, JSON.stringify(kept));
		});
		queue = next.catch(() => {});
		return next;
	};
	return {
		get: async (id) => {
			await queue;
			const attempt = (await readKept(storage))[id];
			if (!attempt || typeof attempt.key !== "string" || !(attempt.at > now() - ATTEMPT_TTL_MS)) return undefined;
			const { at: _at, ...rest } = attempt;
			return rest;
		},
		set: (id, attempt) => update((kept) => { kept[id] = { ...attempt, at: now() }; }),
		delete: (id) => update((kept) => { delete kept[id]; }),
		touch: (id) => update((kept) => {
			const attempt = kept[id];
			if (!attempt || now() - attempt.at < TOUCH_EVERY_MS) return false;
			attempt.at = now();
		}),
	};
}

/**
 * Called as the spawn page saves a draft that holds a request id: that
 * request's start, if it has one, lives on with the draft. Never fails.
 */
export function keepCloudFileStart(requestId: string): void {
	void phoneFileStartDeps.attempts?.touch?.(requestId).catch(() => {});
}

/** Resolves once the app is in the foreground, where iOS and Android let requests out. */
export function whenAppActive(timeoutMs = FOREGROUND_WAIT_MS): Promise<void> {
	if (AppState.currentState === "active") return Promise.resolve();
	return new Promise((resolve) => {
		const done = () => { clearTimeout(timer); subscription.remove(); resolve(); };
		const timer = setTimeout(done, timeoutMs);
		const subscription = AppState.addEventListener("change", (state) => { if (state === "active") done(); });
	});
}

/** Hashes a file before upload; the Expo crypto module loads only when a task starts with files. */
async function sha256(bytes: Uint8Array): Promise<string> {
	const { cloudUploadDeps } = await import("./attachmentFiles");
	return cloudUploadDeps.sha256(bytes);
}

export const phoneFileStartDeps: CloudFileStartDeps = {
	sha256,
	attempts: storedFileStartAttempts(),
	whenActive: () => whenAppActive(),
};
