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
 * The order to save after a drag: the squares shown take the saved slots they
 * held, in their new order, and the saved ones not shown now (another
 * machine's chip, an offline machine's) keep theirs, so they come back where
 * they were. Shown ones the saved order never had go at the end.
 */
export function mergeStripOrder(shown: readonly string[], saved: readonly string[] | null): string[] {
	const visible = new Set(shown);
	const next = [...shown];
	const merged = (saved ?? []).map((key) => (visible.has(key) ? next.shift()! : key));
	return [...merged, ...next];
}

/**
 * A drag's order against the projects shown now, which a poll may have
 * changed while the finger held the square: the dropped order for those
 * still here, then the ones that came, in their shown order.
 */
export function reconcileDrop(dropped: readonly string[], shown: readonly string[]): string[] {
	const present = new Set(shown);
	const kept = dropped.filter((key) => present.has(key));
	const placed = new Set(kept);
	return [...kept, ...shown.filter((key) => !placed.has(key))];
}

/**
 * The saved order with the projects seen for the first time added at its
 * end, or null when it already has them all. Kept as they come, before any
 * drag, a project made later joins the end rather than its default place.
 */
export function observeStripKeys(saved: readonly string[] | null, shown: readonly string[]): string[] | null {
	const known = new Set(saved ?? []);
	const unseen = shown.filter((key) => !known.has(key));
	return unseen.length ? [...(saved ?? []), ...unseen] : null;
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
 * Whether the saved order is read, re-rendering when it is or changes. The
 * strip draws nothing before, so the page waits on it too before giving the
 * strip the title's place.
 */
export function useStripOrderLoaded(): boolean {
	const [, setVersion] = useState(0);
	useEffect(() => {
		const listener = () => setVersion((version) => version + 1);
		listeners.add(listener);
		void loadSaved();
		return () => { listeners.delete(listener); };
	}, []);
	return loaded;
}

/**
 * The strip's order, and a way to save a new one from a drag. `loaded` is
 * false until the saved order is read: drawn before, the squares would take
 * the default order and then move.
 */
export function useStripOrder(items: readonly StripOrderItem[]): { keys: string[]; loaded: boolean; save: (keys: readonly string[]) => void } {
	useStripOrderLoaded();
	const save = useCallback((keys: readonly string[]) => {
		saved = mergeStripOrder(keys, saved);
		void AsyncStorage.setItem(ORDER_KEY, JSON.stringify(saved)).catch(() => {});
		listeners.forEach((listener) => listener());
	}, []);
	const keys = orderStripKeys(saved, items);
	const order = keys.join("\n");
	// Once the saved order is read, the projects shown join it as they are
	// first seen. The order on screen stays as it is.
	useEffect(() => {
		if (!loaded || !order) return;
		const next = observeStripKeys(saved, order.split("\n"));
		if (!next) return;
		saved = next;
		void AsyncStorage.setItem(ORDER_KEY, JSON.stringify(saved)).catch(() => {});
	}, [loaded, order]);
	return { keys, loaded, save };
}
