import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { mergeStripOrder } from "./stripOrder";

const ORDER_KEY = "ao.machineOrder";

export function orderMachines<T extends { id: string }>(machines: readonly T[], saved: readonly string[] | null): T[] {
	if (!saved?.length) return [...machines];
	const byId = new Map(machines.map((machine) => [machine.id, machine]));
	const kept = saved.flatMap((id) => byId.get(id) ?? []);
	const placed = new Set(kept.map((machine) => machine.id));
	return [...kept, ...machines.filter((machine) => !placed.has(machine.id))];
}

/** SwiftUI's and an array's move: `to` counts slots before the moved one is taken out. */
export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
	const next = [...items];
	const [moved] = next.splice(from, 1);
	if (moved === undefined) return next;
	next.splice(to > from ? to - 1 : to, 0, moved);
	return next;
}

let saved: string[] | null = null;
let load: Promise<void> | null = null;
const listeners = new Set<() => void>();

function publish(next: string[] | null) {
	saved = next;
	for (const listener of listeners) listener();
}

export function preloadMachineOrder(): Promise<void> {
	load ??= AsyncStorage.getItem(ORDER_KEY)
		.then((raw) => {
			const parsed: unknown = raw ? JSON.parse(raw) : null;
			// A move made before the read landed is the newer order.
			if (saved === null && Array.isArray(parsed)) publish(parsed.filter((id): id is string => typeof id === "string"));
		})
		.catch(() => {});
	return load;
}

void preloadMachineOrder();

/** Saves the machines' new order; ones not shown now (signed out of Cloud) keep their slots. */
export function saveMachineOrder(ids: readonly string[]): void {
	publish(mergeStripOrder(ids, saved));
	void AsyncStorage.setItem(ORDER_KEY, JSON.stringify(saved)).catch(() => {});
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

export function useMachineOrder<T extends { id: string }>(machines: readonly T[]): T[] {
	const order = useSyncExternalStore(subscribe, () => saved, () => null);
	useEffect(() => { void preloadMachineOrder(); }, []);
	return useMemo(() => orderMachines(machines, order), [machines, order]);
}
