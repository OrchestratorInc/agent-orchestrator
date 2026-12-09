import AsyncStorage from "@react-native-async-storage/async-storage";
import { BOARD_KEEP_MS, BOARD_MAX_BYTES, utf8ByteLength } from "../boardSnapshot";
import type { CloudMe, CloudOrganization, CloudProject, CloudSession } from "./types";

// The Cloud account's last board, saved on the phone as each machine's is
// (see ../boardSnapshot): its organization, projects and sessions. Without it
// every launch drew the machines first and Cloud a second or two later, once
// sign-in and the first reads answered, and the board and the orchestrator
// strip moved under the person as Cloud's rows came in. Now the last board
// shows at once and the first reads replace it. It belongs to the account:
// it goes when the account signs out or gives way to another.

const KEY_PREFIX = "ao.cloudBoard.v1.";

export type SavedCloudBoard = {
	v: 1;
	account: string;
	savedAt: number;
	me: CloudMe;
	org: CloudOrganization;
	projects: CloudProject[];
	sessions: CloudSession[];
};

export function cloudBoardKey(account: string): string {
	return `${KEY_PREFIX}${account}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRowList(value: unknown): value is Array<{ id: string }> {
	return Array.isArray(value) && value.every((row) => isRecord(row) && typeof row.id === "string");
}

/** The serialized board, or null when it is too large to keep. */
export function serializeCloudBoard(board: Omit<SavedCloudBoard, "v">): string | null {
	const text = JSON.stringify({ v: 1, ...board });
	return utf8ByteLength(text) > BOARD_MAX_BYTES ? null : text;
}

/** A saved board read back, or null when it is missing, another account's, too old or unreadable. */
export function parseCloudBoard(raw: string | null, account: string, now = Date.now()): SavedCloudBoard | null {
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!isRecord(parsed)) return null;
		const board = parsed as Partial<SavedCloudBoard>;
		if (board.v !== 1 || board.account !== account || typeof board.savedAt !== "number") return null;
		if (now - board.savedAt >= BOARD_KEEP_MS) return null;
		// Shaped as a live answer is, or dropped whole.
		if (!isRecord(board.org) || typeof board.org.id !== "string") return null;
		if (!isRecord(board.me) || !Array.isArray(board.me.organizations)) return null;
		if (!isRowList(board.projects) || !isRowList(board.sessions)) return null;
		return { v: 1, account, savedAt: board.savedAt, me: board.me, org: board.org, projects: board.projects, sessions: board.sessions };
	} catch {
		return null;
	}
}

export async function loadCloudBoard(account: string): Promise<SavedCloudBoard | null> {
	try {
		return parseCloudBoard(await AsyncStorage.getItem(cloudBoardKey(account)), account);
	} catch {
		return null;
	}
}

/**
 * Saves the newest board at most every `everyMs`, and at once when asked
 * (leaving the app). A board waiting for an account that was forgotten is
 * dropped, and one already writing finishes first, so none puts it back.
 */
export function createCloudBoardSaver(write: (key: string, text: string) => Promise<void> = (key, text) => AsyncStorage.setItem(key, text), everyMs = 15_000) {
	let pending: Omit<SavedCloudBoard, "v"> | null = null;
	let lastWrite = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let chain = Promise.resolve();
	const forgotten = new Map<string, number>();
	const flush = () => {
		clearTimeout(timer);
		timer = undefined;
		const board = pending;
		pending = null;
		if (!board) return chain;
		lastWrite = Date.now();
		const text = serializeCloudBoard(board);
		const epoch = forgotten.get(board.account) ?? 0;
		if (text) chain = chain.then(() => (forgotten.get(board.account) ?? 0) === epoch ? write(cloudBoardKey(board.account), text) : undefined).catch(() => {});
		return chain;
	};
	return {
		schedule(board: Omit<SavedCloudBoard, "v">) {
			// Another account's board waiting is not this one's to write.
			if (pending && pending.account !== board.account) void flush();
			pending = board;
			if (timer) return;
			timer = setTimeout(() => void flush(), Math.max(0, lastWrite + everyMs - Date.now()));
		},
		flush,
		/** Drops what is waiting for `account`; resolves once a write already running is done. */
		forget(account: string) {
			forgotten.set(account, (forgotten.get(account) ?? 0) + 1);
			if (pending?.account === account) {
				pending = null;
				clearTimeout(timer);
				timer = undefined;
			}
			return chain;
		},
	};
}

/** The app's one saver: the provider saves through it and sign-out forgets through it. */
export const cloudBoardSaver = createCloudBoardSaver();

/** Forgets the account's saved board (it signed out, or another signed in). */
export async function forgetCloudBoard(account: string): Promise<void> {
	await cloudBoardSaver.forget(account);
	await AsyncStorage.removeItem(cloudBoardKey(account));
}
