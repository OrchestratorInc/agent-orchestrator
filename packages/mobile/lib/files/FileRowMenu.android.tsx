import { Pressable, View } from "react-native";
import { AndroidRowMenu, useAndroidRowMenu } from "../AndroidRowMenu";
import { haptics } from "../haptics";
import { usePressFeedback } from "../pressFeedback";
import { useTheme, useThemeState } from "../ThemeProvider";
import { fileIcon } from "./fileIcons";
import { fileRowAccessibility, fileRowActionIcon, fileRowActionTitle, type FileRowAction, type FileRowMenuProps } from "./FileRowMenu.types";

export { fileRowAccessibility, fileRowActionTitle, type FileRowAction, type FileRowMenuProps } from "./FileRowMenu.types";

export function FileRowMenu({ actions, onAction, onPress, accessibilityLabel, accessibilityHint, style, children }: FileRowMenuProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const feedback = usePressFeedback("row");
	const menu = useAndroidRowMenu();
	return (
		<View>
			<Pressable
				accessibilityRole="button"
				accessibilityLabel={accessibilityLabel}
				accessibilityHint={accessibilityHint}
				{...fileRowAccessibility(actions, onAction)}
				onPress={onPress}
				onPressIn={menu.onPressIn}
				onLongPress={() => {
					haptics.press();
					menu.open();
				}}
				android_ripple={feedback.android_ripple}
				style={style}
			>
				{children}
			</Pressable>
			{menu.anchor ? <AndroidRowMenu
				anchor={menu.anchor}
				close={menu.close}
				colorScheme={scheme}
				actions={actions.map((action) => ({
					id: action,
					title: fileRowActionTitle[action],
					image: fileIcon(fileRowActionIcon[action]),
					imageColor: t.textSecondary,
					titleColor: t.textPrimary,
				}))}
				onPressAction={(event) => onAction(event.nativeEvent.event as FileRowAction)}
			/> : null}
		</View>
	);
}
