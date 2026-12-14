import { Stack, useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { BackHandler, Platform } from "react-native";
import type { SearchBarCommands } from "react-native-screens";
import { useTheme } from "./ThemeProvider";

export function useWorkerSearch() {
	const [query, setQuery] = useState("");
	const [open, setOpen] = useState(false);
	const bar = useRef<SearchBarCommands>(null);
	const start = useCallback(() => {
		setOpen(true);
		bar.current?.focus();
	}, []);
	const opened = useCallback(() => setOpen(true), []);
	const end = useCallback(() => {
		setOpen(false);
		setQuery("");
	}, []);
	const onChangeText = useCallback((event: { nativeEvent: { text: string } }) => setQuery(event.nativeEvent.text), []);
	// rn-screens only takes Back for a search opened from its own icon, not one opened by focus().
	useFocusEffect(useCallback(() => {
		if (!open || Platform.OS !== "android") return;
		const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
			bar.current?.cancelSearch();
			end();
			return true;
		});
		return () => subscription.remove();
	}, [open, end]));
	return { query, bar, start, opened, end, onChangeText };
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
			disableBackButtonOverride
			tintColor={t.highlight}
			textColor={t.textPrimary}
			hintTextColor={t.textTertiary}
			headerIconColor={t.accent}
			onChangeText={search.onChangeText}
			onOpen={search.opened}
			onCancelButtonPress={search.end}
			onClose={search.end}
		/>
	);
}
