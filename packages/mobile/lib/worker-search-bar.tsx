import { Stack } from "expo-router";
import { useCallback, useRef, useState, type RefObject } from "react";
import { Platform } from "react-native";
import type { SearchBarCommands } from "react-native-screens";
import { useTheme } from "./ThemeProvider";

export function useWorkerSearch() {
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const focusPending = useRef(false);
	// Android re-adds the bar on each open, but autoFocus only acts on its first.
	const [bar] = useState(() => focusOnAttach(focusPending));
	const start = useCallback(() => {
		setOpen(true);
		if (bar.current) bar.current.focus();
		else focusPending.current = true;
	}, [bar]);
	const end = useCallback(() => {
		focusPending.current = false;
		setQuery("");
		setOpen(false);
	}, []);
	const onChangeText = useCallback((event: { nativeEvent: { text: string } }) => setQuery(event.nativeEvent.text), []);
	return { open, query, bar, start, end, onChangeText };
}

export type WorkerSearch = ReturnType<typeof useWorkerSearch>;

function focusOnAttach(pending: RefObject<boolean>): RefObject<SearchBarCommands | null> {
	let current: SearchBarCommands | null = null;
	return {
		get current() {
			return current;
		},
		set current(commands) {
			current = commands;
			if (commands && pending.current) {
				pending.current = false;
				commands.focus();
			}
		},
	};
}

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
