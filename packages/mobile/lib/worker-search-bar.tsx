import { Stack } from "expo-router";
import { useCallback, useRef, useState } from "react";
import type { SearchBarCommands } from "react-native-screens";
import { useTheme } from "./ThemeProvider";

export function useWorkerSearch() {
	const [query, setQuery] = useState("");
	const bar = useRef<SearchBarCommands>(null);
	const start = useCallback(() => bar.current?.focus(), []);
	const end = useCallback(() => setQuery(""), []);
	const onChangeText = useCallback((event: { nativeEvent: { text: string } }) => setQuery(event.nativeEvent.text), []);
	return { query, bar, start, end, onChangeText };
}

export type WorkerSearch = ReturnType<typeof useWorkerSearch>;

// Always mounted: removing an active UIKit search, or re-adding an Android bar, breaks the header's search.
export function WorkerSearchBar({ search }: { search: WorkerSearch }) {
	const t = useTheme();
	return (
		<Stack.SearchBar
			ref={search.bar}
			placeholder="Search workers"
			placement="stacked"
			hideWhenScrolling
			obscureBackground={false}
			autoCapitalize="none"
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
