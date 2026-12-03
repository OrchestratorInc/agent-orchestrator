import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { AppSymbol } from "./AppSymbol";
import { textSelectionColors } from "./textSelection";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles, useThemeState } from "./ThemeProvider";
import { iconSize, radius, space, type } from "./tokens";

/**
 * The Workers board's search, opened from the header's search button: a field
 * over the rows, focused as it opens, narrowing the board (and its archive) to
 * what is typed. Cancel clears it and puts it away, as iOS's own search does.
 */
export function WorkerSearchField({ query, onQuery, onCancel }: { query: string; onQuery(query: string): void; onCancel(): void }) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={styles.row} testID="worker-search">
			<View style={styles.field}>
				<AppSymbol name="search" size={iconSize.sm} color={t.textTertiary} />
				<TextInput
					autoFocus
					value={query}
					onChangeText={onQuery}
					placeholder="Search workers"
					placeholderTextColor={t.textTertiary}
					{...textSelectionColors(t)}
					keyboardAppearance={scheme}
					autoCapitalize="none"
					autoCorrect={false}
					clearButtonMode="while-editing"
					returnKeyType="search"
					accessibilityLabel="Search workers"
					testID="worker-search-field"
					style={styles.input}
				/>
			</View>
			<Pressable onPress={onCancel} hitSlop={space.sm} accessibilityRole="button" testID="worker-search-cancel">
				<Text style={styles.cancel}>Cancel</Text>
			</Pressable>
		</View>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		row: { flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.lg, paddingTop: space.xs, paddingBottom: space.sm },
		field: { flex: 1, flexDirection: "row", alignItems: "center", gap: space.xs, height: 38, paddingHorizontal: space.md, borderRadius: radius.md, borderCurve: "continuous", backgroundColor: t.bgElevated },
		input: { flex: 1, height: 38, padding: 0, ...type.body, fontSize: 17, color: t.textPrimary },
		cancel: { ...type.body, fontSize: 17, color: t.accent },
	});
