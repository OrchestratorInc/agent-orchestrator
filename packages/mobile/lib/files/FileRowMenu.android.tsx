import { MenuView, type MenuAction } from "@expo/ui/community/menu";
import { Pressable, StyleSheet, View } from "react-native";
import { haptics } from "../haptics";
import { usePressFeedback } from "../pressFeedback";
import { useTheme, useThemeState } from "../ThemeProvider";
import { useMenuAtFinger } from "../useMenuAtFinger";
import { fileIcon } from "./fileIcons";
import { fileRowAccessibility, fileRowActionIcon, fileRowActionTitle, type FileRowAction, type FileRowMenuProps } from "./FileRowMenu.types";

export { fileRowAccessibility, fileRowActionTitle, type FileRowAction, type FileRowMenuProps } from "./FileRowMenu.types";

/**
 * A file row whose long press opens Material's menu under the finger, as a
 * worker row's does. The menu exists only while it is open (see useMenuAtFinger).
 */
export function FileRowMenu({ actions, onAction, onPress, accessibilityLabel, accessibilityHint, style, children }: FileRowMenuProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const feedback = usePressFeedback("row");
	const { row, menu, anchor, onPressIn, open, onCloseMenu } = useMenuAtFinger();
	const menuActions: MenuAction[] = actions.map((action) => ({
		id: action,
		title: fileRowActionTitle[action],
		image: fileIcon(fileRowActionIcon[action]),
		imageColor: t.textSecondary,
		titleColor: t.textPrimary,
	}));
	return (
		<View ref={row}>
			<Pressable
				accessibilityRole="button"
				accessibilityLabel={accessibilityLabel}
				accessibilityHint={accessibilityHint}
				{...fileRowAccessibility(actions, onAction)}
				onPress={onPress}
				onPressIn={onPressIn}
				onLongPress={() => {
					haptics.press();
					open();
				}}
				android_ripple={feedback.android_ripple}
				style={style}
			>
				{children}
			</Pressable>
			{anchor ? (
				<MenuView
					ref={menu}
					colorScheme={scheme}
					actions={menuActions}
					onPressAction={(event) => onAction(event.nativeEvent.event as FileRowAction)}
					onCloseMenu={onCloseMenu}
					style={[styles.anchor, { left: anchor.x, top: anchor.y }]}
					testID="file-row-menu"
				>
					<View pointerEvents="none" style={styles.point} />
				</MenuView>
			) : null}
		</View>
	);
}

const styles = StyleSheet.create({
	// Takes no touches: the row under it has them all.
	anchor: { position: "absolute", pointerEvents: "none" },
	point: { width: 1, height: 1 },
});
