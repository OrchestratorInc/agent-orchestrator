import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useSyncExternalStore } from "react";

// Settings › Orchestrator V2: whether this phone shows V2 orchestrators with
// their own names and faces. The phone's own choice; each machine and Cloud
// project keeps its own mode (orchestratorMode.ts).

const STORAGE_KEY = "ao.orchestratorV2";
// It was an experiment before: on only with the master switch on too.
const EXPERIMENTS_KEY = "ao.experiments";
const EXPERIMENT_ID = "orchestrator-v2";

/** Undefined until read, so nothing is offered to someone whose choice is not known yet. */
let on: boolean | undefined;
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();

function publish(next: boolean) {
	on = next;
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

function experimentWasOn(raw: string | null): boolean {
	try {
		const saved = JSON.parse(raw ?? "null") as { enabled?: unknown; chosen?: Record<string, unknown> } | null;
		return saved?.enabled === true && saved.chosen?.[EXPERIMENT_ID] === true;
	} catch {
		return false;
	}
}

async function readSaved(): Promise<void> {
	const saved = await AsyncStorage.getItem(STORAGE_KEY);
	if (saved !== null) {
		if (on === undefined) publish(saved === "1");
		return;
	}
	if (on === undefined) publish(experimentWasOn(await AsyncStorage.getItem(EXPERIMENTS_KEY)));
	// The experiments store drops an id it no longer lists the next time it saves.
	await AsyncStorage.setItem(STORAGE_KEY, on ? "1" : "0");
}

/** Reads the saved choice once; a failed read, or a failed save of the old one, is tried again next time. */
export function loadOrchestratorV2(): Promise<void> {
	loading ??= readSaved().catch(() => { loading = undefined; });
	return loading;
}

/** Takes effect once it is saved, and rejects with nothing changed when it can't be. */
export async function setOrchestratorV2(next: boolean): Promise<void> {
	await loadOrchestratorV2();
	await AsyncStorage.setItem(STORAGE_KEY, next ? "1" : "0");
	publish(next);
}

/** Whether V2 is on, or undefined until the saved choice is read. */
export function useOrchestratorV2Choice(): boolean | undefined {
	const value = useSyncExternalStore(subscribe, () => on, () => on);
	useEffect(() => { void loadOrchestratorV2(); }, []);
	return value;
}

export function useOrchestratorV2(): boolean {
	return useOrchestratorV2Choice() === true;
}

/** Tests only. */
export function resetOrchestratorV2ForTest(): void {
	on = undefined;
	loading = undefined;
	listeners.clear();
}
