import AsyncStorage from "@react-native-async-storage/async-storage";
import { useSyncExternalStore } from "react";
import { getSyncItem, setSyncItem } from "./syncStorage";

// Which Workers board sections the user folded, kept across launches. One choice
// for the whole phone, like desktop's sidebar sections: every board (the Workers
// tab and each project's page) folds the same sections. It belongs to the phone,
// not to a machine or an account, so forgetting either leaves it alone, like
// the theme.
//
// It is read under the splash (see app/_layout.tsx), so a board's first frame
// is already folded rather than opening and then snapping shut.
//
// Nothing here is a secret, so AsyncStorage (plaintext app sandbox) is right.

export const BOARD_SECTIONS_KEY = "ao.boardSections";

export type FoldedSections = Readonly<Record<string, true>>;

const NOTHING_FOLDED: FoldedSections = Object.freeze({});

let folded: FoldedSections = NOTHING_FOLDED;
// Set by the first fold or unfold, so a read that finishes later cannot undo it.
let changedSinceLoad = false;
const listeners = new Set<() => void>();

function fromZones(zones: readonly string[]): FoldedSections {
	return zones.length ? Object.freeze(Object.fromEntries(zones.map((zone) => [zone, true] as const))) : NOTHING_FOLDED;
}

/** Saved as a list of folded zones. Anything else (corrupt, or another build's shape) reads as nothing folded. */
function parse(raw: string | null): FoldedSections {
	if (!raw) return NOTHING_FOLDED;
	try {
		const value: unknown = JSON.parse(raw);
		return Array.isArray(value) && value.every((zone) => typeof zone === "string") ? fromZones(value) : NOTHING_FOLDED;
	} catch {
		return NOTHING_FOLDED;
	}
}

/**
 * Hydrates folded sections synchronously from native KV storage when present.
 * Returns true if sync storage already held a value (so cold start can skip
 * awaiting AsyncStorage under the splash).
 */
export function hydrateBoardSectionsSync(): boolean {
	if (changedSinceLoad) return true;
	const raw = getSyncItem(BOARD_SECTIONS_KEY);
	if (raw === undefined || raw === null) return false;
	const saved = parse(raw);
	if (saved !== folded) {
		folded = saved;
		listeners.forEach((listener) => listener());
	}
	return true;
}

/** Reads the saved folds into memory. Never throws: a failed read leaves every section open. */
export async function loadBoardSections(): Promise<void> {
	if (hydrateBoardSectionsSync()) return;
	let raw: string | null;
	try {
		raw = await AsyncStorage.getItem(BOARD_SECTIONS_KEY);
	} catch {
		return;
	}
	if (changedSinceLoad) return;
	if (raw != null) setSyncItem(BOARD_SECTIONS_KEY, raw);
	const saved = parse(raw);
	if (saved === folded) return;
	folded = saved;
	listeners.forEach((listener) => listener());
}

export function foldedSections(): FoldedSections {
	return folded;
}

export function subscribeBoardSections(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Folds or opens a section on every board, and saves the choice. */
export function setSectionFolded(zone: string, fold: boolean): void {
	if (Boolean(folded[zone]) === fold) return;
	changedSinceLoad = true;
	const zones = Object.keys(folded).filter((other) => other !== zone);
	if (fold) zones.push(zone);
	folded = fromZones(zones);
	listeners.forEach((listener) => listener());
	const encoded = JSON.stringify(zones);
	setSyncItem(BOARD_SECTIONS_KEY, encoded);
	AsyncStorage.setItem(BOARD_SECTIONS_KEY, encoded).catch(() => {
		/* a lost save only means the section opens again next launch */
	});
}

export function useFoldedSections(): FoldedSections {
	return useSyncExternalStore(subscribeBoardSections, foldedSections);
}
