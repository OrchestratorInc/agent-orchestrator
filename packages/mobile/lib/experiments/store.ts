import AsyncStorage from "@react-native-async-storage/async-storage";
import { requireOptionalNativeModule } from "expo";
import { useEffect, useSyncExternalStore } from "react";
import { NativeModules, Platform } from "react-native";
import {
	activeExperimentIds,
	availableExperiments,
	INITIAL_EXPERIMENTS,
	isExperimentOn,
	parseExperimentsState,
	serializeExperimentsState,
	withExperiment,
	withMasterSwitch,
	type ExperimentsState,
} from "./model";
import { EXPERIMENT_IDS, EXPERIMENTS, type ExperimentDefinition } from "./registry";

// Settings › Experimental's switches, kept on the phone. Everything starts off
// and stays off until loaded, so an experiment never runs on a guess. The one
// exception is a switch the person flips themselves before then: it takes
// effect at once, and is saved on top of the stored switches once they're read.

const STORAGE_KEY = "ao.experiments";
// Where builds between #13724 and its revert (#13786) kept the V2 switch.
const MOVED_V2_KEY = "ao.orchestratorV2";
const V2_ID = "orchestrator-v2";
// Read this way so a test environment without the global still loads the module.
const DEV = typeof __DEV__ !== "undefined" && __DEV__;

let available: readonly ExperimentDefinition[] | null = null;
let state: ExperimentsState = INITIAL_EXPERIMENTS;
let loading: Promise<void> | null = null;
let loaded = false;
type Edit = (state: ExperimentsState) => ExperimentsState;
// Switches flipped before the saved state arrives, replayed on top of it so
// the saved choices they didn't touch survive.
let editsBeforeLoad: Edit[] = [];
const listeners = new Set<() => void>();

/** What this phone can run; worked out once, as a build's native modules never change. */
export function experimentsAvailable(): readonly ExperimentDefinition[] {
	available ??= availableExperiments(EXPERIMENTS, {
		platform: Platform.OS === "ios" ? "ios" : "android",
		dev: DEV,
		hasNativeModule: (name) => requireOptionalNativeModule(name) != null || NativeModules[name] != null,
	});
	return available;
}

function publish(next: ExperimentsState) {
	state = next;
	for (const listener of listeners) listener();
}

function persist() {
	void AsyncStorage.setItem(STORAGE_KEY, serializeExperimentsState(state)).catch(() => {});
}

function change(edit: Edit) {
	publish(edit(state));
	if (loaded) {
		persist();
		return;
	}
	// Saved once the stored switches are in, so this doesn't overwrite them.
	editsBeforeLoad.push(edit);
	void loadExperiments();
}

export function subscribeExperiments(listener: () => void): () => void {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

/** The saved switches, with a V2 choice only a #13724 build saved brought back once. */
async function readSaved(): Promise<ExperimentsState> {
	const saved = parseExperimentsState(await AsyncStorage.getItem(STORAGE_KEY), EXPERIMENT_IDS);
	if (!EXPERIMENT_IDS.includes(V2_ID)) return saved;
	const moved = await AsyncStorage.getItem(MOVED_V2_KEY).catch(() => null);
	if (moved === null) return saved;
	const next = moved === "1" && !(V2_ID in saved.chosen) ? { enabled: true, chosen: { ...(saved.enabled ? saved.chosen : {}), [V2_ID]: true } } : saved;
	try {
		if (next !== saved) await AsyncStorage.setItem(STORAGE_KEY, serializeExperimentsState(next));
		await AsyncStorage.removeItem(MOVED_V2_KEY);
	} catch { /* Tried again next launch. */ }
	return next;
}

/** Reads the saved switches once; later calls share the first read, unless it failed. */
export function loadExperiments(): Promise<void> {
	loading ??= readSaved()
		.then(
			(saved) => {
				loaded = true;
				const edits = editsBeforeLoad;
				editsBeforeLoad = [];
				publish(edits.reduce((next, edit) => edit(next), saved));
				if (edits.length > 0) persist();
			},
			() => {
				// Unreadable isn't the same as nothing saved: save nothing over
				// switches we couldn't see, keep the edits, and read again next time.
				loading = null;
			},
		)
		.catch(() => {});
	return loading;
}

/** The master switch. Turning it off keeps every experiment's own switch. */
export function setExperimentsEnabled(enabled: boolean): void {
	change((current) => withMasterSwitch(current, enabled));
}

export function setExperiment(id: string, on: boolean): void {
	change((current) => withExperiment(current, id, on));
}

/**
 * For code outside React: whether an experiment is running now. Reads off
 * until the saved switches arrive (unless the person flipped it on in Settings
 * meanwhile), so code that runs at start-up uses
 * experimentOnWhenLoaded instead. Read it each time, not once: the switches can
 * change at any moment.
 */
export function experimentOn(id: string): boolean {
	return isExperimentOn(state, id, experimentsAvailable());
}

/**
 * Whether an experiment is running, once the saved switches have arrived or
 * the read has failed (then only a switch flipped since counts). For code that
 * runs at start-up.
 */
export async function experimentOnWhenLoaded(id: string): Promise<boolean> {
	await loadExperiments();
	return experimentOn(id);
}

/** The ids of the experiments running now, for telemetry. */
export function activeExperiments(): string[] {
	return activeExperimentIds(state, experimentsAvailable());
}

export function useExperimentsState(): ExperimentsState {
	const value = useSyncExternalStore(subscribeExperiments, () => state, () => INITIAL_EXPERIMENTS);
	useEffect(() => { void loadExperiments(); }, []);
	return value;
}

/** Whether an experiment is running: its switch and the master switch are on, and this phone can run it. */
export function useExperiment(id: string): boolean {
	return isExperimentOn(useExperimentsState(), id, experimentsAvailable());
}
