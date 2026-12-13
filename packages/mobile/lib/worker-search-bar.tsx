import { Stack } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { Platform } from "react-native";
import type { SearchBarCommands } from "react-native-screens";
import { useTheme } from "./ThemeProvider";

export function useWorkerSearch() {
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const bar = useRef<SearchBarCommands>(null);
	const start = useCallback(() => {
		setOpen(true);
		bar.current?.focus();
	}, []);
	const end = useCallback(() => {
		setQuery("");
		setOpen(false);
	}, []);
	const onChangeText = useCallback((event: { nativeEvent: { text: string } }) => setQuery(event.nativeEvent.text), []);
	return { open, query, bar, start, end, onChangeText };
}

export type WorkerSearch = ReturnType<typeof useWorkerSearch>;

export function WorkerSearchBar({ search }: { search: WorkerSearch }) {
	const t = useTheme();
	// iOS stays mounted, tucked under the title: removing an active UIKit search controller breaks the header.
	if (Platform.OS !== "ios" && !search.open) return null;
	return (
		<Stack.SearchBar
			ref={search.bar}
			placeholder="Search workers"
			placement="stacked"
			hideWhenScrolling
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
