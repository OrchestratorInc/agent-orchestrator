import { MenuView, type MenuComponentRef, type NativeActionEvent } from "@expo/ui/community/menu";
import { useRef, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { AppSymbol } from "../AppSymbol";
import { usePressFeedback } from "../pressFeedback";
import type { Theme } from "../theme";
import { useThemeState, useThemedStyles, useTheme } from "../ThemeProvider";
import { iconSize, space, touchTarget, type } from "../tokens";
import { shareMenuActions, type ShareMenuGroup } from "./shareMenuModel";

export type { ShareMenuGroup, ShareMenuItem } from "./shareMenuModel";

/**
 * A value that opens the system's pull-down menu: a SwiftUI menu on iOS, a
 * Material dropdown on Android. The trigger reads as the current choice with
 * a chevron, as the desktop's borderless access triggers do.
 */
export function ShareMenu({ label, groups, onSelect, accessibilityLabel, disabled = false, emphasized = false, children, style, testID }: {
	/** The current choice, shown in the trigger. */
	label: string;
	groups: readonly ShareMenuGroup[];
	onSelect: (id: string) => void;
	accessibilityLabel: string;
	disabled?: boolean;
	/** The trigger in the primary ink, for the section's own choice rather than a row's. */
	emphasized?: boolean;
	/** A trigger of the caller's own in place of the label and chevron. */
	children?: ReactNode;
	style?: StyleProp<ViewStyle>;
	testID?: string;
}) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const menu = useRef<MenuComponentRef>(null);
	const choose = ({ nativeEvent: { event } }: NativeActionEvent) => {
		if (!disabled) onSelect(event);
	};
	const ink = emphasized ? t.textPrimary : t.textSecondary;
	const trigger = children ?? (
		<View style={styles.trigger}>
			<Text style={[styles.label, { color: ink }, emphasized && styles.emphasized]} numberOfLines={1}>{label}</Text>
			<AppSymbol name="chevronUpDown" size={iconSize.sm} color={disabled ? t.textFaint : t.textTertiary} />
		</View>
	);
	const a11y = { accessibilityRole: "button" as const, accessibilityLabel, accessibilityState: { disabled } };
	if (disabled) return <View {...a11y} accessible style={[styles.slot, style, styles.disabled]} testID={testID}>{trigger}</View>;
	return (
		<MenuView ref={menu} actions={shareMenuActions(groups, { headings: Platform.OS === "android" })} colorScheme={scheme} onPressAction={choose} style={style} testID={testID}>
			{Platform.OS === "android" ? (
				// The trigger claims the touch on Android, so it ripples and opens the dropdown itself; on iOS the SwiftUI menu takes the tap.
				<Pressable {...a11y} android_ripple={feedback.android_ripple} onPress={() => menu.current?.show()} style={styles.slot}>
					{trigger}
				</Pressable>
			) : (
				<View {...a11y} accessible style={styles.slot}>{trigger}</View>
			)}
		</MenuView>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	slot: { minHeight: touchTarget, justifyContent: "center" },
	trigger: { flexDirection: "row", alignItems: "center", gap: space.xxs, paddingHorizontal: space.xs },
	label: { ...type.subheadline, color: t.textSecondary, flexShrink: 1 },
	emphasized: { ...type.headline },
	disabled: { opacity: 0.5 },
});
