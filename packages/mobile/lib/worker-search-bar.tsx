import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { BackHandler, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { AppSymbol } from "./AppSymbol";
import { textSelectionColors } from "./textSelection";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles, useThemeState } from "./ThemeProvider";
import { font, iconSize, radius, space, type } from "./tokens";

/** The field's height, as the model search's. */
const FIELD = 40;

/**
 * Searching the Workers board. Nothing of it is on the page until Search is
 * chosen from the filter menu: a field in the page, not the header's native
 * search, which UIKit reveals on a pull and Android keeps as an icon.
 * Cancel, or Android's Back, takes the field away with its query.
 */
export function useWorkerSearch() {
	const [query, setQuery] = useState("");
	const [open, setOpen] = useState(false);
	const field = useRef<TextInput>(null);
	const start = useCallback(() => {
		setOpen(true);
		// Already open: the field is there to take the keys again. A new one
		// takes them as it mounts (autoFocus).
		field.current?.focus();
	}, []);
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

/** The open search's field and Cancel, at the top of the board. None while closed. */
export function WorkerSearchField({ search }: { search: WorkerSearch }) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const styles = useThemedStyles(makeStyles);
	if (!search.open) return null;
	return (
		<View style={styles.bar}>
			<View style={styles.field}>
				<AppSymbol name="search" size={iconSize.sm} color={t.textTertiary} />
				<TextInput
					ref={search.field}
					autoFocus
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
