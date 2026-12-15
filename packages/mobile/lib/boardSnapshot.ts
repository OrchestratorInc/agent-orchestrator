import AsyncStorage from "@react-native-async-storage/async-storage";
import { getSyncItem, removeSyncItem, setSyncItem } from "./syncStorage";
import type { ArchiveSummary, DashboardSession, DashboardStats, OrchestratorLink, ProjectInfo } from "./api";

// Each paired machine's last board, saved on the phone. A phone that closes
// the app in the background (cheaper ones often do) used to bring it back to
// an empty board and a loader until it had reconnected and fetched the list
// again, which on a slow network takes a while. Now the last board shows at
// once, under the freshness line's "updated … ago", and the first poll
// replaces it. Every other paired machine's is kept too (see otherHosts): one
// that is off at launch still shows its last rows, under its dot.

const KEY_PREFIX = "ao.board.v1.";
/** A board older than this is not shown: after a week it misleads more than it helps. */
export const BOARD_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Above this many bytes, a board is not saved: Android reads one stored value
 * back only under ~2 MB, counted in UTF-8 bytes, not characters (a name in
 * another script takes two or three bytes a character).
 */
export const BOARD_MAX_BYTES = 1_500_000;

export type SavedBoard = {
	v: 1;
	machine: string;
	savedAt: number;
	sessions: DashboardSession[];
	orchestrators: OrchestratorLink[];
	projects: ProjectInfo[] | null;
	archive: ArchiveSummary | null;
	stats: DashboardStats;
	notificationsUnread: number;
};

export function boardKey(machine: string): string {
	return `${KEY_PREFIX}${machine}`;
}

/** How many bytes `text` takes as UTF-8. */
export function utf8ByteLength(text: string): number {
	let bytes = 0;
	for (let index = 0; index < text.length; index++) {
		const unit = text.charCodeAt(index);
		if (unit < 0x80) bytes += 1;
		else if (unit < 0x800) bytes += 2;
		else if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < text.length && (text.charCodeAt(index + 1) & 0xfc00) === 0xdc00) {
			// A surrogate pair is one character outside the BMP: four bytes.
			bytes += 4;
			index++;
		} else bytes += 3;
	}
	return bytes;
}

/** The serialized board, or null when it is too large to keep. */
export function serializeBoard(board: Omit<SavedBoard, "v">): string | null {
	const text = JSON.stringify({ v: 1, ...board });
	return utf8ByteLength(text) > BOARD_MAX_BYTES ? null : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Rows the board keys by id: each one an object with a string id. */
function isRowList(value: unknown): value is Array<{ id: string }> {
	return Array.isArray(value) && value.every((row) => isRecord(row) && typeof row.id === "string");
}

function isArchiveSummary(value: unknown): value is ArchiveSummary {
	return isRecord(value) && typeof value.total === "number" && isRecord(value.byProject)
		&& Object.values(value.byProject).every((count) => typeof count === "number");
}

/** A saved board read back, or null when it is missing, another machine's, too old or unreadable. */
export function parseBoard(raw: string | null, machine: string, now = Date.now()): SavedBoard | null {
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!isRecord(parsed)) return null;
		const board = parsed as Partial<SavedBoard>;
		if (board.v !== 1 || board.machine !== machine || typeof board.savedAt !== "number") return null;
		if (now - board.savedAt >= BOARD_KEEP_MS) return null;
		// Read the way a live answer is: every row keyed by its id, and an archive
		// count per project. A board that is not shaped so is dropped whole,
		// rather than handed to code that would crash on it.
		if (!isRowList(board.sessions) || !isRowList(board.orchestrators)) return null;
		if (board.projects != null && !(isRowList(board.projects) && board.projects.every((project) => typeof project.name === "string"))) return null;
		if (board.archive != null && !isArchiveSummary(board.archive)) return null;
		return {
			v: 1,
			machine,
			savedAt: board.savedAt,
			sessions: board.sessions,
			orchestrators: board.orchestrators,
			projects: board.projects ?? null,
			archive: board.archive ?? null,
			stats: isRecord(board.stats) ? board.stats : {},
			notificationsUnread: typeof board.notificationsUnread === "number" ? board.notificationsUnread : 0,
		};
	} catch {
		return null;
	}
}

/**
 * Forgets a machine's saved board (the machine was forgotten). A save still
 * waiting for it, or queued behind another, is dropped first, and one already
 * writing finishes before the board is deleted: none can put it back after.
 */
const forgottenEpochs = new Map<string, number>();
const activeForgets = new Map<string, number>();
const writeEpochs = new Map<string, number>();

export async function forgetBoard(machine: string): Promise<void> {
	activeForgets.set(machine, (activeForgets.get(machine) ?? 0) + 1);
	forgottenEpochs.set(machine, (forgottenEpochs.get(machine) ?? 0) + 1);
	try {
		await Promise.all([...boardSavers].map((saver) => saver.forget(machine)));
		await AsyncStorage.removeItem(boardKey(machine));
		removeSyncItem(boardKey(machine));
	} finally {
		forgottenEpochs.set(machine, (forgottenEpochs.get(machine) ?? 0) + 1);
		const remaining = (activeForgets.get(machine) ?? 1) - 1;
		if (remaining <= 0) activeForgets.delete(machine);
		else activeForgets.set(machine, remaining);
	}
}

type BoardSaver = { forget(machine: string): Promise<void> };
/** Every saver made, so forgetting a machine reaches the saves they hold. */
const boardSavers = new Set<BoardSaver>();

export function loadBoardSync(machine: string): SavedBoard | null {
	if (activeForgets.has(machine)) return null;
	const raw = getSyncItem(boardKey(machine));
	if (raw === undefined || raw === null) return null;
	return parseBoard(raw, machine);
}

export async function loadBoard(machine: string): Promise<SavedBoard | null> {
	if (activeForgets.has(machine)) return null;
	const syncRaw = getSyncItem(boardKey(machine));
	if (syncRaw != null) return parseBoard(syncRaw, machine);
	const epoch = forgottenEpochs.get(machine) ?? 0;
	const writeEpoch = writeEpochs.get(machine) ?? 0;
	try {
		const raw = await AsyncStorage.getItem(boardKey(machine));
		if (activeForgets.has(machine) || (forgottenEpochs.get(machine) ?? 0) !== epoch) return null;
		if (raw != null && (writeEpochs.get(machine) ?? 0) === writeEpoch) {
			setSyncItem(boardKey(machine), raw);
		}
		return parseBoard(raw, machine);
	} catch {
		return null;
	}
}

/**
 * Saves each machine's newest board at most every `everyMs`, and at once when
 * asked (leaving the app). Kept per machine: a poll of another machine inside
 * the window never takes the place of one still waiting to be saved.
 */
export function createBoardSaver(
	write: (key: string, text: string) => Promise<void> = async (key, text) => {
		setSyncItem(key, text);
		await AsyncStorage.setItem(key, text);
	},
	everyMs = 15_000,
) {
	const pending = new Map<string, Omit<SavedBoard, "v">>();
	let lastWrite = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let chain = Promise.resolve();
	// Bumped when a machine is forgotten: a write queued before then is skipped.
	const forgotten = new Map<string, number>();
	const flush = () => {
		clearTimeout(timer);
		timer = undefined;
		if (!pending.size) return chain;
		const boards = [...pending.values()];
		pending.clear();
		lastWrite = Date.now();
		for (const board of boards) {
			const text = serializeBoard(board);
			const epoch = forgotten.get(board.machine) ?? 0;
			if (text) {
				chain = chain.then(() => {
					if ((forgotten.get(board.machine) ?? 0) !== epoch) return undefined;
					writeEpochs.set(board.machine, (writeEpochs.get(board.machine) ?? 0) + 1);
					return write(boardKey(board.machine), text);
				}).catch(() => {});
			}
		}
		return chain;
	};
	const saver = {
		schedule(board: Omit<SavedBoard, "v">) {
			pending.set(board.machine, board);
			if (timer) return;
			timer = setTimeout(() => void flush(), Math.max(0, lastWrite + everyMs - Date.now()));
		},
		flush,
		/** Drops what is waiting to be saved for `machine`; resolves once a write already running is done. */
		forget(machine: string) {
			forgotten.set(machine, (forgotten.get(machine) ?? 0) + 1);
			if (pending.delete(machine) && !pending.size) {
				clearTimeout(timer);
				timer = undefined;
			}
			return chain;
		},
	};
	boardSavers.add(saver);
	return saver;
}
