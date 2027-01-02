import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { BackHandler, Keyboard, Platform, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { Frost, FROST_TAIL, frostStops } from "./frost";
import { OpenSearchField } from "./worker-search-field";
import { WORKER_SEARCH_BAR_HEIGHT, type SearchFieldHandle } from "./worker-search-field.types";

export { WORKER_SEARCH_BAR_HEIGHT } from "./worker-search-field.types";

/** When Android asks for the keyboard: the filter menu's popup drops any ask made before it has gone. */
export const SEARCH_KEYBOARD_RETRY_MS = [200, 800] as const;

/**
 * Searching the Workers board. Nothing of it is on the page until Search is
 * chosen from the filter menu: a field in the page, not the header's native
 * search, which UIKit reveals on a pull and Android keeps as an icon.
 * Cancel, or Android's Back, takes the field away with its query.
 */
export function useWorkerSearch() {
	const [query, setQuery] = useState("");
	const [open, setOpen] = useState(false);
	// The open field, whichever platform's: React Native's, SwiftUI's or Compose's.
	const field = useRef<SearchFieldHandle>(null);
	const raising = useRef<ReturnType<typeof setTimeout>[]>([]);
	const stopRaising = useCallback(() => {
		raising.current.forEach(clearTimeout);
		raising.current = [];
	}, []);
	useEffect(() => stopRaising, [stopRaising]);
	const start = useCallback(() => {
		setOpen(true);
		if (Platform.OS !== "android") {
			// Already open: the field is there to take the keys again. A new one
			// takes them as it mounts (autoFocus).
			field.current?.focus();
			return;
		}
		stopRaising();
		// A field React Native thinks focused ignores focus(), so it lets go first.
		raising.current = SEARCH_KEYBOARD_RETRY_MS.map((ms) => setTimeout(() => {
			if (Keyboard.isVisible() || !field.current) return;
			field.current.blur();
			field.current.focus();
		}, ms));
	}, [stopRaising]);
	const end = useCallback(() => {
		setOpen(false);
		setQuery("");
	}, []);
	// Back closes the search, only while the board is the screen in front: a
	// worker opened from the results keeps Back for itself.
	useFocusEffect(useCallback(() => {
		if (!open || Platform.OS !== "android") return;
		const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
			end();
			return true;
		});
		return () => subscription.remove();
	}, [open, end]));
	return { query, open, field, start, end, setQuery };
}

export type WorkerSearch = ReturnType<typeof useWorkerSearch>;

/**
 * The open search's field and Cancel, pinned under the bar by the page (`style`)
 * so it stays in view however far the results scroll: a field that scrolled
 * away with the rows left a filtered board looking like the whole one. Each
 * platform draws its own native field (see worker-search-field).
 */
export function WorkerSearchField({ search, style }: { search: WorkerSearch; style?: StyleProp<ViewStyle> }) {
	return search.open ? <OpenSearchField search={search} style={style} /> : null;
}

/**
 * What the pinned field floats on: the page's colour, dissolving into the rows
 * below it, so results pass under the field and fade rather than meet a cut.
 *
 * One cover from the screen's top edge, under the header, through the field:
 * starting it at the field left a hard line where the header's own cover gave
 * way to it, with rows showing between the header and the field.
 */
export function WorkerSearchBackdrop({ search, top }: { search: WorkerSearch; top: number }) {
	if (!search.open) return null;
	const bar = top + WORKER_SEARCH_BAR_HEIGHT;
	return <Frost from="top" stops={frostStops(bar)} style={[styles.backdrop, { top: 0, height: bar + FROST_TAIL }]} />;
}

/** Holds the pinned field's place at the top of the list; `onShown` once it has laid out. */
export function WorkerSearchSpacer({ search, onShown }: { search: WorkerSearch; onShown: () => void }) {
	return search.open ? <SearchSpacer onShown={onShown} /> : null;
}

function SearchSpacer({ onShown }: { onShown: () => void }) {
	const shown = useRef(false);
	const laidOut = () => {
		if (shown.current) return;
		shown.current = true;
		onShown();
	};
	return <View style={{ height: WORKER_SEARCH_BAR_HEIGHT }} onLayout={laidOut} testID="worker-search-spacer" />;
}

const styles = StyleSheet.create({
	backdrop: { position: "absolute", left: 0, right: 0 },
});
