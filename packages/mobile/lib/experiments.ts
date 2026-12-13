import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useSyncExternalStore } from "react";

export type Experiment = "modelPicker";

const STORAGE_PREFIX = "ao.experiment.";

const values: Record<Experiment, boolean> = { modelPicker: false };
const loaded = new Set<Experiment>();
const changed = new Set<Experiment>();
const listeners = new Set<() => void>();

function publish(name: Experiment, next: boolean) {
	if (values[name] === next) return;
	values[name] = next;
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

function load(name: Experiment) {
	if (loaded.has(name)) return;
	loaded.add(name);
	void AsyncStorage.getItem(STORAGE_PREFIX + name)
		// A switch flipped before the read lands wins over it.
		.then((stored) => { if (!changed.has(name)) publish(name, stored === "1"); })
		.catch(() => {});
}

export function setExperiment(name: Experiment, on: boolean): void {
	changed.add(name);
	publish(name, on);
	void (on ? AsyncStorage.setItem(STORAGE_PREFIX + name, "1") : AsyncStorage.removeItem(STORAGE_PREFIX + name)).catch(() => {});
}

export function useExperiment(name: Experiment): boolean {
	const value = useSyncExternalStore(subscribe, () => values[name], () => false);
	useEffect(() => { load(name); }, [name]);
	return value;
}

export function resetExperimentsForTest(): void {
	for (const name of Object.keys(values) as Experiment[]) values[name] = false;
	loaded.clear();
	changed.clear();
}
