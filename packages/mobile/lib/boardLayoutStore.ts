import AsyncStorage from "@react-native-async-storage/async-storage";
import { useSyncExternalStore } from "react";
import type { BoardLayout } from "./agentsView";
import { getSyncItem, setSyncItem } from "./syncStorage";

const BOARD_LAYOUT_KEY = "ao.boardLayout";

const savedSynchronously = getSyncItem(BOARD_LAYOUT_KEY);
let layout: BoardLayout = parse(savedSynchronously);
let changedSinceLoad = false;
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();

function parse(raw: string | null | undefined): BoardLayout {
	return raw === "lanes" ? "lanes" : "list";
}

function emit(): void {
	listeners.forEach((listener) => listener());
}

async function loadBoardLayout(): Promise<void> {
	if (typeof savedSynchronously === "string") return;
	let raw: string | null;
	try {
		raw = await AsyncStorage.getItem(BOARD_LAYOUT_KEY);
	} catch {
		return;
	}
	if (changedSinceLoad) return;
	if (raw != null) setSyncItem(BOARD_LAYOUT_KEY, raw);
	const saved = parse(raw);
	if (saved === layout) return;
	layout = saved;
	emit();
}

function boardLayout(): BoardLayout {
	return layout;
}

export function setBoardLayout(next: BoardLayout): void {
	changedSinceLoad = true;
	if (next !== layout) {
		layout = next;
		emit();
	}
	setSyncItem(BOARD_LAYOUT_KEY, next);
	AsyncStorage.setItem(BOARD_LAYOUT_KEY, next).catch(() => undefined);
}

function subscribe(listener: () => void): () => void {
	loading ??= loadBoardLayout();
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function useBoardLayout(): BoardLayout {
	return useSyncExternalStore(subscribe, boardLayout);
}
