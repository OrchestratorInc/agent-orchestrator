import { FieldGroup, ListItem } from "@expo/ui";
import { Text as SwiftUIText } from "@expo/ui/swift-ui";
import { accessibilityAddTraits, disabled as disabledModifier, font, foregroundStyle, refreshable, scrollContentBackground, scrollIndicators } from "@expo/ui/swift-ui/modifiers";
import { memo, type ReactElement, type ReactNode } from "react";
import { FlatList, Platform, Pressable, RefreshControl, StyleSheet, Text, View } from "react-native";
import { AppSymbol } from "./AppSymbol";
import { keyboardClearance } from "./keyboardClearance";
import { refreshControlColors } from "./refreshControlColors";
import { secondaryForeground } from "./swiftUIStyles";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles, useThemeState } from "./ThemeProvider";
import { duration, iconSize, sheetInset, space, stateOpacity, type } from "./tokens";
import { ScreenHost } from "./native-host";
import { usePressFeedback } from "./pressFeedback";
import { useRefreshActions } from "./useRefreshActions";

export type PickerOption = {
	id: string;
	title: string;
	/** A second line under the title. */
	detail?: string;
	/** Draws the detail in amber: something the user can act on. */
	warn?: boolean;
	/** Shown, with its detail, but not choosable. */
	disabled?: boolean;
	/** A React Native mark beside the title, such as an agent's logo. */
	mark?: ReactElement;
	/** Titles the group this option starts or continues; consecutive options sharing it are one group. */
	section?: string;
};

/** Consecutive options with the same `section`, in order. */
export function pickerSections(options: readonly PickerOption[]): { title?: string; options: PickerOption[] }[] {
	const sections: { title?: string; options: PickerOption[] }[] = [];
	for (const option of options) {
		const last = sections.at(-1);
		if (last && last.title === option.section) last.options.push(option);
		else sections.push({ title: option.section, options: [option] });
	}
	return sections;
}

/**
 * A single choice in a sheet, as each platform draws one: on iOS a Form whose
 * current row carries a checkmark, on Android a list of rows led by a
 * radio button. Pull down on either to refresh.
 *
 * `header` is React Native and sits above the rows. `footer` follows them as
 * SwiftUI `FieldGroup.Section`s on iOS or a React Native element on Android.
 */
export function NativePickerList({ header, options, selected, onSelect, onRefresh, empty, footer }: {
	header: ReactNode;
	options: PickerOption[];
	selected: string;
	onSelect(id: string): void;
	/** Settles once the list has been fetched again; a pull's spinner holds until then, for at most PULL_HOLD_MS. */
	onRefresh(): Promise<void>;
	/** Said in place of the rows when there are none. */
	empty?: string;
	footer?: ReactNode;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const { scheme } = useThemeState();
	const pull = useRefreshActions(onRefresh);
	if (Platform.OS === "ios") {
		return (
			<View style={styles.screen}>
				<View style={styles.header}>{header}</View>
				<ScreenHost style={styles.form} colorScheme={scheme}>
					<FieldGroup modifiers={[scrollContentBackground("hidden"), scrollIndicators("hidden"), refreshable(pull.onRefresh), keyboardClearance()]}>
						{options.length === 0 ? (
							<FieldGroup.Section>
								{empty ? <SwiftUIText modifiers={[secondaryForeground]}>{empty}</SwiftUIText> : null}
							</FieldGroup.Section>
						) : pickerSections(options).map((section, index) => (
							<FieldGroup.Section key={`${index}:${section.title ?? ""}`} title={section.title}>
								{section.options.map((option) => <IOSOption key={option.id} option={option} selected={option.id === selected} onSelect={onSelect} />)}
							</FieldGroup.Section>
						))}
						{footer}
					</FieldGroup>
				</ScreenHost>
			</View>
		);
	}
	return (
		<FlatList
			style={styles.list}
			data={options}
			// Prefixed, so a choice whose id is empty (the model picker's Auto) has a key.
			keyExtractor={(option) => `option:${option.id}`}
			// Keeps an Android drag with the list; without it the sheet's own pan
			// takes the gesture and dismisses instead of scrolling back up.
			nestedScrollEnabled
			// A row under the custom-model field must take the first tap while the
			// keyboard is up, rather than spend it on dismissing the keyboard.
			keyboardShouldPersistTaps="handled"
			contentContainerStyle={styles.content}
			refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} {...refreshControlColors(t)} />}
			ListHeaderComponent={<View style={styles.header}>{header}</View>}
			ListEmptyComponent={empty ? <Text style={styles.empty}>{empty}</Text> : undefined}
			ListFooterComponent={footer ? <View style={styles.footer}>{footer}</View> : undefined}
			renderItem={({ item, index }) => {
				const row = <AndroidOption option={item} selected={item.id === selected} onSelect={onSelect} />;
				// A group's title rides on its first row.
				if (!item.section || options[index - 1]?.section === item.section) return row;
				return (
					<View>
						<Text accessibilityRole="header" style={styles.section}>{item.section}</Text>
						{row}
					</View>
				);
			}}
		/>
	);
}

type OptionProps = { option: PickerOption; selected: boolean; onSelect(id: string): void };

function IOSOption({ option, selected, onSelect }: OptionProps) {
	const t = useTheme();
	// Every detail at one size: a bare string falls back to body size, and a
	// sheet mixing it with an amber one (accounts with their usage) read uneven.
	const detail = option.detail
		? <SwiftUIText modifiers={[font({ textStyle: "footnote" }), foregroundStyle(option.warn ? t.amber : { type: "color", color: "secondaryLabel" })]}>{option.detail}</SwiftUIText>
		: undefined;
	return (
		<ListItem
			onPress={option.disabled ? undefined : () => onSelect(option.id)}
			leading={option.mark}
			trailing={selected ? <AppSymbol name="checkmark" size={iconSize.md} color={t.accent} /> : undefined}
			supportingText={detail}
			modifiers={[
				...(selected ? [accessibilityAddTraits(["isSelected"])] : []),
				...(option.disabled ? [disabledModifier(true)] : []),
			]}
		>
			{option.title}
		</ListItem>
	);
}

const AndroidOption = memo(function AndroidOption({ option, selected, onSelect }: OptionProps) {
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	return (
		<Pressable
			accessibilityRole="radio"
			accessibilityLabel={option.detail ? `${option.title}, ${option.detail}` : option.title}
			accessibilityState={{ checked: selected, disabled: Boolean(option.disabled) }}
			disabled={option.disabled}
			onPress={option.disabled ? undefined : () => onSelect(option.id)}
			android_ripple={feedback.android_ripple}
			unstable_pressDelay={duration.fast}
			style={[styles.row, !!option.detail && styles.twoLines, option.disabled && styles.disabled]}
		>
			<View style={[styles.radio, selected && styles.checked]}>
				{selected ? <View style={styles.dot} /> : null}
			</View>
			<View style={styles.labels}>
				<Text style={styles.label}>{option.title}</Text>
				{option.detail ? <Text style={[styles.label, option.warn ? styles.warn : styles.detail]}>{option.detail}</Text> : null}
			</View>
			{option.mark}
		</Pressable>
	);
});

const makeStyles = (t: Theme) => StyleSheet.create({
	// iOS sets the form's rows on the grouped background they are drawn for.
	screen: { flex: 1, backgroundColor: t.bgBase },
	header: { paddingHorizontal: sheetInset.horizontal, paddingTop: sheetInset.top, gap: space.sm },
	form: { flex: 1 },
	list: { flex: 1, backgroundColor: t.bgSurface },
	content: { paddingBottom: sheetInset.bottom },
	row: { flexDirection: "row", alignItems: "center", minHeight: 56, gap: space.lg, paddingVertical: space.sm, paddingHorizontal: space.lg },
	twoLines: { minHeight: 72 },
	disabled: { opacity: stateOpacity.disabled },
	radio: { marginHorizontal: 2, width: iconSize.lg, height: iconSize.lg, borderRadius: 10, borderWidth: 2, borderColor: t.textSecondary, alignItems: "center", justifyContent: "center" },
	checked: { borderColor: t.accent },
	dot: { height: 10, width: 10, borderRadius: 5, backgroundColor: t.accent },
	labels: { flex: 1 },
	label: { ...type.subheadline, includeFontPadding: false, lineHeight: type.callout.lineHeight, color: t.textPrimary },
	detail: { color: t.textSecondary },
	warn: { color: t.amber },
	footer: { paddingHorizontal: sheetInset.horizontal, paddingTop: space.lg },
	section: { fontFamily: type.footnote.fontFamily, color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, paddingHorizontal: sheetInset.horizontal, paddingTop: space.lg, paddingBottom: space.xs },
	empty: { fontFamily: type.footnote.fontFamily, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, paddingHorizontal: sheetInset.horizontal, paddingVertical: space.md },
});
