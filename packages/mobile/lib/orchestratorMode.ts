import AsyncStorage from "@react-native-async-storage/async-storage";
import { useSyncExternalStore } from "react";
import { CLOUD_HOST_ID } from "./cloud/mapping";

// Which way each paired machine shows its projects: as projects ("v1") or as
// Orchestrator V2 orchestrators ("v2"). It is the machine's own setting, set on
// the computer; the phone follows it and never changes it. A machine whose
// settings name no mode predates V2 and is "v1".
//
// Kept here rather than in the board store: the board poll refreshes it about
// once a minute (see getSessions), and it is saved so a restart does not draw a
// V2 machine's orchestrators as projects until that first refresh lands.

export type OrchestratorMode = "v1" | "v2";

const STORAGE_KEY = "ao.orchestratorModes";
/** How often the board poll asks a machine for its mode. */
export const ORCHESTRATOR_MODE_REFRESH_MS = 60_000;

const modes = new Map<string, OrchestratorMode>();
const askedAt = new Map<string, number>();
const listeners = new Set<() => void>();
let loading: Promise<void> | undefined;

/** A settings payload's mode; undefined when it names none (a daemon before V2). */
export function parseOrchestratorMode(value: unknown): OrchestratorMode | undefined {
	return value === "v2" ? "v2" : value === "v1" ? "v1" : undefined;
}

/** Orchestrator Cloud sets the mode per project, and only its V2 projects carry an identity to show (cloud/mapping.ts). */
export function orchestratorModeFor(hostId: string | null | undefined): OrchestratorMode {
	if (hostId === CLOUD_HOST_ID) return "v2";
	return (hostId && modes.get(hostId)) || "v1";
}

/** Whether the board poll should ask this machine for its mode again. Marks it asked. */
export function claimOrchestratorModeRefresh(hostId: string, now = Date.now()): boolean {
	const last = askedAt.get(hostId);
	if (last !== undefined && now - last < ORCHESTRATOR_MODE_REFRESH_MS) return false;
	askedAt.set(hostId, now);
	return true;
}

/** Lets the next poll ask again, after a failed read. */
export function releaseOrchestratorModeRefresh(hostId: string): void {
	askedAt.delete(hostId);
}

export function setOrchestratorMode(hostId: string, mode: OrchestratorMode): void {
	if (modes.get(hostId) === mode) return;
	modes.set(hostId, mode);
	emit();
	persist();
}

/** Drops a forgotten machine. */
export function forgetOrchestratorMode(hostId: string): void {
	askedAt.delete(hostId);
	// After the saved modes are read, so a late read cannot bring it back.
	void loadOrchestratorModes().then(() => {
		if (!modes.delete(hostId)) return;
		emit();
		persist();
	});
}

/** Saves the modes once the saved ones are read, so a write cannot drop machines not yet read. */
function persist() {
	void loadOrchestratorModes()
		.then(() => AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(modes))))
		.catch(() => {});
}

function emit() {
	version += 1;
	modeReader = (hostId) => orchestratorModeFor(hostId);
	for (const listener of listeners) listener();
}

let version = 0;
/** A new function per change, so a memo keyed on it rebuilds. */
let modeReader = (hostId: string | null | undefined): OrchestratorMode => orchestratorModeFor(hostId);

function subscribe(listener: () => void) {
	listeners.add(listener);
	void loadOrchestratorModes();
	return () => listeners.delete(listener);
}

/** Reads the saved modes once. A mode the poll already set wins over the saved one. */
export function loadOrchestratorModes(): Promise<void> {
	loading ??= readSavedModes();
	return loading;
}

async function readSavedModes(): Promise<void> {
	try {
		const raw = await AsyncStorage.getItem(STORAGE_KEY);
		const saved = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
		let changed = false;
		for (const [hostId, value] of Object.entries(saved)) {
			const mode = parseOrchestratorMode(value);
			if (mode && !modes.has(hostId)) {
				modes.set(hostId, mode);
				changed = true;
			}
		}
		if (changed) emit();
	} catch {
		// Unreadable storage: the poll sets each mode within a minute.
	}
}

/** The machine's mode, re-rendering when it changes. "v1" for no machine. */
export function useOrchestratorMode(hostId: string | null | undefined): OrchestratorMode {
	useSyncExternalStore(subscribe, () => version, () => version);
	return orchestratorModeFor(hostId);
}

/** Every machine's mode, re-rendering when any changes. */
export function useOrchestratorModes(): (hostId: string | null | undefined) => OrchestratorMode {
	return useSyncExternalStore(subscribe, () => modeReader, () => modeReader);
}

/** Tests only. */
export function resetOrchestratorModesForTest(): void {
	modes.clear();
	askedAt.clear();
	listeners.clear();
	loading = undefined;
	version = 0;
}
