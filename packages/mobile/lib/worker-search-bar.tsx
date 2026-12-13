import { Stack } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import type { SearchBarCommands } from "react-native-screens";
import { useTheme } from "./ThemeProvider";

/**
 * Searching the Workers board, opened from its filter menu. The board has no
 * search field at rest: Search in the menu puts the header's own search on the
 * page, focused, and cancelling or closing it takes it away again with the
 * query, so the board is back as it was.
 */
export function useWorkerSearch() {
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const bar = useRef<SearchBarCommands>(null);
	const start = useCallback(() => setOpen(true), []);
	const end = useCallback(() => {
		setQuery("");
		setOpen(false);
	}, []);
	const onChangeText = useCallback((event: { nativeEvent: { text: string } }) => setQuery(event.nativeEvent.text), []);
	// iOS has no autoFocus: the bar is focused once it is in the header. Android
	// expands and focuses it on mount (autoFocus).
	useEffect(() => {
		if (!open) return;
		const timer = setTimeout(() => bar.current?.focus(), 0);
		return () => clearTimeout(timer);
	}, [open]);
	return { open, query, bar, start, end, onChangeText };
}

export type WorkerSearch = ReturnType<typeof useWorkerSearch>;

/**
 * The open search: under the title on iOS, the top app bar's search on Android.
 * Rendered only while open (see useWorkerSearch).
 */
export function WorkerSearchBar({ search }: { search: WorkerSearch }) {
	const t = useTheme();
	if (!search.open) return null;
	return (
		<Stack.SearchBar
			ref={search.bar}
			placeholder="Search workers"
			placement="stacked"
			hideWhenScrolling={false}
			obscureBackground={false}
			autoCapitalize="none"
			autoFocus
			tintColor={t.highlight}
			textColor={t.textPrimary}
			hintTextColor={t.textTertiary}
			headerIconColor={t.accent}
			onChangeText={search.onChangeText}
			onCancelButtonPress={search.end}
			onClose={search.end}
		/>
	);
}
