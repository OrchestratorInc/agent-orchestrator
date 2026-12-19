import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { BackHandler, Keyboard, Platform, Pressable, StyleSheet, Text, TextInput, View, type TextInputInstance } from "react-native";
import { AppSymbol } from "./AppSymbol";
import { textSelectionColors } from "./textSelection";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles, useThemeState } from "./ThemeProvider";
import { font, iconSize, radius, space, type } from "./tokens";

/** The field's height, as the model search's. */
const FIELD = 40;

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
	const field = useRef<TextInputInstance>(null);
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

/** The open search's field and Cancel, at the top of the board; `onShown` once it has laid out. */
export function WorkerSearchField({ search, onShown }: { search: WorkerSearch; onShown: () => void }) {
	return search.open ? <OpenSearchField search={search} onShown={onShown} /> : null;
}

function OpenSearchField({ search, onShown }: { search: WorkerSearch; onShown: () => void }) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const styles = useThemedStyles(makeStyles);
	const shown = useRef(false);
	const laidOut = () => {
		if (shown.current) return;
		shown.current = true;
		onShown();
	};
	return (
		<View style={styles.bar} onLayout={laidOut} testID="worker-search">
			<View style={styles.field}>
				<AppSymbol name="search" size={iconSize.sm} color={t.textTertiary} />
				<TextInput
					ref={search.field}
					autoFocus={Platform.OS !== "android"}
					value={search.query}
					onChangeText={search.setQuery}
					placeholder="Search workers"
					placeholderTextColor={t.textTertiary}
					{...textSelectionColors(t)}
					keyboardAppearance={scheme}
					autoCapitalize="none"
					autoCorrect={false}
					spellCheck={false}
					clearButtonMode="while-editing"
					returnKeyType="search"
					accessibilityLabel="Search workers"
					testID="worker-search-field"
					style={styles.input}
				/>
			</View>
			<Pressable onPress={search.end} hitSlop={space.sm} accessibilityRole="button" testID="worker-search-cancel">
				<Text style={styles.cancel}>Cancel</Text>
			</Pressable>
		</View>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		bar: { flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.sm },
		field: {
			flex: 1,
			flexDirection: "row",
			alignItems: "center",
			gap: space.xs,
			height: FIELD,
			paddingHorizontal: space.md,
			borderRadius: radius.md,
			borderCurve: "continuous",
			backgroundColor: t.bgElevated,
		},
		input: { flex: 1, height: FIELD, padding: 0, fontFamily: font.regular, fontSize: 17, color: t.textPrimary },
		cancel: { ...type.body, color: t.textPrimary },
	});
