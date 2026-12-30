import { Button, HStack, Image, TextField, useNativeState } from "@expo/ui/swift-ui";
import {
	accessibilityIdentifier,
	accessibilityLabel,
	autocorrectionDisabled,
	buttonStyle,
	frame,
	labelStyle,
	padding,
	submitLabel,
	textFieldStyle,
	textInputAutocapitalization,
	tint,
} from "@expo/ui/swift-ui/modifiers";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { glassField } from "./glass";
import { NativeHeaderButton } from "./native-header-button";
import { InlineHost } from "./native-host";
import { useTheme, useThemeState } from "./ThemeProvider";
import { gutter, iconSize, space } from "./tokens";
import { useNativeTextInput } from "./useNativeTextInput";
import { WORKER_SEARCH_BAR_HEIGHT, WORKER_SEARCH_FIELD_HEIGHT, type OpenSearchFieldProps } from "./worker-search-field.types";

/**
 * iOS: the system's search field, as Liquid Glass. A SwiftUI text field in a
 * glass capsule, the magnifier before it and the clear glyph once there is
 * text, with Cancel as the round glass close button the bars use. The glass
 * floats over the rows (see WorkerSearchBackdrop), so it reads as glass rather
 * than a grey box.
 */
export function OpenSearchField({ search, style }: OpenSearchFieldProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const text = useNativeState(search.query);
	const change = useNativeTextInput<string>(search.query, text, search.setQuery);
	const hasText = search.query.length > 0;
	// SwiftUI applies autoFocus on every appear, so coming back from a worker
	// opened from the results raised the keyboard again. Only the first appear
	// takes the keys.
	const [autoFocus, setAutoFocus] = useState(true);
	return (
		<View style={[styles.bar, style]} testID="worker-search">
			<InlineHost style={styles.field} colorScheme={scheme}>
				<HStack
					spacing={space.xs}
					modifiers={[
						frame({ maxWidth: 2000, minHeight: WORKER_SEARCH_FIELD_HEIGHT, maxHeight: WORKER_SEARCH_FIELD_HEIGHT }),
						padding({ leading: space.md, trailing: space.xs }),
						glassField(WORKER_SEARCH_FIELD_HEIGHT),
					]}
				>
					<Image systemName="magnifyingglass" size={iconSize.sm} color={t.textTertiary} />
					<TextField
						ref={(node) => { search.field.current = node; }}
						text={text}
						autoFocus={autoFocus}
						placeholder="Search workers"
						onTextChange={(next) => change(next)}
						onFocusChange={(focused) => { if (focused) setAutoFocus(false); }}
						modifiers={[
							textFieldStyle("plain"),
							frame({ maxWidth: 2000, minHeight: WORKER_SEARCH_FIELD_HEIGHT, maxHeight: WORKER_SEARCH_FIELD_HEIGHT }),
							submitLabel("search"),
							autocorrectionDisabled(),
							textInputAutocapitalization("never"),
							accessibilityLabel("Search workers"),
							accessibilityIdentifier("worker-search-field"),
						]}
					/>
					{hasText ? (
						<Button
							label="Clear search"
							systemImage="xmark.circle.fill"
							// As the system field's clear does: the field takes the keys again.
							onPress={() => { change("", true); search.field.current?.focus(); }}
							modifiers={[
								buttonStyle("plain"),
								labelStyle("iconOnly"),
								tint(t.textTertiary),
								frame({ width: WORKER_SEARCH_FIELD_HEIGHT - space.sm, height: WORKER_SEARCH_FIELD_HEIGHT }),
								accessibilityIdentifier("worker-search-clear"),
							]}
						/>
					) : null}
				</HStack>
			</InlineHost>
			<NativeHeaderButton icon="close" label="Cancel search" onPress={search.end} />
		</View>
	);
}

const styles = StyleSheet.create({
	bar: { flexDirection: "row", alignItems: "center", gap: space.sm, height: WORKER_SEARCH_BAR_HEIGHT, paddingHorizontal: gutter },
	field: { flex: 1, height: WORKER_SEARCH_FIELD_HEIGHT },
});
