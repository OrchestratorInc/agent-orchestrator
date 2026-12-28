import { Host, Icon, IconButton, Shape, Text, TextField, useNativeState } from "@expo/ui/jetpack-compose";
import { fillMaxWidth, semantics, testID as testTag } from "@expo/ui/jetpack-compose/modifiers";
import { StyleSheet, View } from "react-native";
import { useTheme, useThemeState } from "./ThemeProvider";
import { materialDrawable } from "./toolbarIcon.android";
import { gutter } from "./tokens";
import { useNativeTextInput } from "./useNativeTextInput";
import { WORKER_SEARCH_BAR_HEIGHT, WORKER_SEARCH_FIELD_HEIGHT, type OpenSearchFieldProps } from "./worker-search-field.types";

/** Material's icon size inside a text field. */
const ICON = 24;

/**
 * Android: Material 3's active search bar. A filled pill text field with no
 * indicator line, Back at its start to leave the search (as the system's Back
 * does, see useWorkerSearch) and Clear at its end once there is text. Compose
 * gives it the platform's own cursor, selection handles and ripples.
 */
export function OpenSearchField({ search, style }: OpenSearchFieldProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const text = useNativeState(search.query);
	const change = useNativeTextInput<string>(search.query, text, search.setQuery);
	const hasText = search.query.length > 0;
	return (
		<View style={[styles.bar, style]} testID="worker-search">
			<Host style={styles.field} colorScheme={scheme}>
				<TextField
					ref={(node) => { search.field.current = node; }}
					value={text}
					onValueChange={(next) => change(next)}
					singleLine
					keyboardOptions={{ imeAction: "search", capitalization: "none", autoCorrectEnabled: false }}
					shape={Shape.Pill({})}
					colors={{
						focusedContainerColor: t.bgElevated,
						unfocusedContainerColor: t.bgElevated,
						focusedIndicatorColor: "transparent",
						unfocusedIndicatorColor: "transparent",
						cursorColor: t.accent,
						focusedTextColor: t.textPrimary,
						unfocusedTextColor: t.textPrimary,
					}}
					modifiers={[fillMaxWidth(), testTag("worker-search-field")]}
				>
					<TextField.Placeholder><Text>Search workers</Text></TextField.Placeholder>
					<TextField.LeadingIcon>
						<IconButton onClick={search.end} modifiers={[semantics({ contentDescription: "Cancel search" }), testTag("worker-search-cancel")]}>
							<Icon source={materialDrawable("arrow_back_ios_new")} size={ICON - 4} tint={t.textSecondary} />
						</IconButton>
					</TextField.LeadingIcon>
					{hasText ? (
						<TextField.TrailingIcon>
							<IconButton onClick={() => { change("", true); search.field.current?.focus(); }} modifiers={[semantics({ contentDescription: "Clear search" }), testTag("worker-search-clear")]}>
								<Icon source={materialDrawable("close")} size={ICON} tint={t.textSecondary} />
							</IconButton>
						</TextField.TrailingIcon>
					) : null}
				</TextField>
			</Host>
		</View>
	);
}

const styles = StyleSheet.create({
	bar: { flexDirection: "row", alignItems: "center", height: WORKER_SEARCH_BAR_HEIGHT, paddingHorizontal: gutter },
	field: { flex: 1, height: WORKER_SEARCH_FIELD_HEIGHT },
});
