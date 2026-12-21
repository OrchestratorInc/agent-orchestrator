import { Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { AppSymbol } from "./AppSymbol";
import { textSelectionColors } from "./textSelection";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles, useThemeState } from "./ThemeProvider";
import { font, gutter, iconSize, radius, space, type } from "./tokens";
import { WORKER_SEARCH_BAR_HEIGHT, WORKER_SEARCH_FIELD_HEIGHT, type OpenSearchFieldProps } from "./worker-search-field.types";

/**
 * The open search's field and Cancel where neither native field is drawn (iOS
 * and Android have their own, in the platform files beside this one).
 */
export function OpenSearchField({ search, style }: OpenSearchFieldProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={[styles.bar, style]} testID="worker-search">
			<View style={styles.field}>
				<AppSymbol name="search" size={iconSize.sm} color={t.textTertiary} />
				<TextInput
					ref={(node) => { search.field.current = node; }}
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
		bar: { flexDirection: "row", alignItems: "center", gap: space.md, height: WORKER_SEARCH_BAR_HEIGHT, paddingHorizontal: gutter },
		field: {
			flex: 1,
			flexDirection: "row",
			alignItems: "center",
			gap: space.xs,
			height: WORKER_SEARCH_FIELD_HEIGHT,
			paddingHorizontal: space.md,
			borderRadius: radius.md,
			borderCurve: "continuous",
			backgroundColor: t.bgElevated,
		},
		input: { flex: 1, height: WORKER_SEARCH_FIELD_HEIGHT, padding: 0, fontFamily: font.regular, fontSize: 17, color: t.textPrimary },
		cancel: { ...type.body, color: t.textPrimary },
	});
