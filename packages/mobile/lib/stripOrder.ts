import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useEffect, useState } from "react";

// The order of the orchestrator strip's squares: the user's, set by dragging,
// never the orchestrators' state, so a square stays where the thumb learned
// it while its dot follows the state.

const ORDER_KEY = "ao.orchestratorStripOrder";

export type StripOrderItem = { key: string; cloud: boolean; hostName: string; name: string };

/**
 * The squares' order: the saved order for the projects it knows, then the
 * rest in a fixed default (machines before Cloud, each by machine then project
 * name), so a new project joins at the end.
 */
export function orderStripKeys(saved: readonly string[] | null, items: readonly StripOrderItem[]): string[] {
	const defaults = [...items]
		.sort((a, b) => Number(a.cloud) - Number(b.cloud) || a.hostName.localeCompare(b.hostName) || a.name.localeCompare(b.name))
		.map((item) => item.key);
	if (!saved?.length) return defaults;
	const present = new Set(defaults);
	const kept = saved.filter((key) => present.has(key));
	const known = new Set(kept);
	return [...kept, ...defaults.filter((key) => !known.has(key))];
}

/**
 * The order to save after a drag: the new order of the squares shown, then
 * the saved ones not shown now (an offline machine's), so they keep their
 * place for when they come back.
 */
export function mergeStripOrder(shown: readonly string[], saved: readonly string[] | null): string[] {
	const visible = new Set(shown);
	return [...shown, ...(saved ?? []).filter((key) => !visible.has(key))];
}

let saved: string[] | null = null;
let loaded = false;
let load: Promise<void> | null = null;
const listeners = new Set<() => void>();

function loadSaved(): Promise<void> {
	load ??= AsyncStorage.getItem(ORDER_KEY)
		.then((raw) => {
			const parsed: unknown = raw ? JSON.parse(raw) : null;
			saved = Array.isArray(parsed) ? parsed.filter((key): key is string => typeof key === "string") : null;
		})
		.catch(() => { saved = null; })
		.finally(() => {
			loaded = true;
			listeners.forEach((listener) => listener());
		});
	return load;
}

/** Starts reading the saved order early (the app's start), so the strip's first frame has it. */
export function preloadStripOrder(): void {
	void loadSaved();
}

/**
 * The strip's order, and a way to save a new one from a drag. `loaded` is
 * false until the saved order is read: drawn before, the squares would take
 * the default order and then move.
 */
export function useStripOrder(items: readonly StripOrderItem[]): { keys: string[]; loaded: boolean; save: (keys: readonly string[]) => void } {
	const [, setVersion] = useState(0);
	useEffect(() => {
		const listener = () => setVersion((version) => version + 1);
		listeners.add(listener);
		void loadSaved();
		return () => { listeners.delete(listener); };
	}, []);
	const save = useCallback((keys: readonly string[]) => {
		saved = mergeStripOrder(keys, saved);
		void AsyncStorage.setItem(ORDER_KEY, JSON.stringify(saved)).catch(() => {});
		listeners.forEach((listener) => listener());
	}, []);
	return { keys: orderStripKeys(saved, items), loaded, save };
}
