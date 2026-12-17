import { MenuView, type MenuAction, type NativeActionEvent } from "@expo/ui/community/menu";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { AppSymbol } from "../AppSymbol";
import { useTheme, useThemeState } from "../ThemeProvider";
import { iconSize, radius, stateOpacity, touchTarget } from "../tokens";
import { chatMenuIcon } from "./chatMenuIcons";
import { COMPOSER_DISC } from "./composerStyles";
import type { ChatAttachmentMenuProps } from "./ChatAttachmentMenu.types";

/**
 * Android's anchor for menus opened from the composer (see ./ChatAttachmentMenu).
 * SwiftUI places its menu itself, so on iOS the panel's contents pass through.
 */
export function ComposerMenuAnchor({ children }: { children: ReactNode }) {
	return <>{children}</>;
}

/** The composer's way to attach a new photo, a saved one or a file: SwiftUI's pull-down menu. */
export function ChatAttachmentMenu({ disabled, canAttachFile, onTakePhoto, onChoosePhoto, onChooseFile }: ChatAttachmentMenuProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const actions: MenuAction[] = [
		{ id: "camera", title: "Take Photo", image: chatMenuIcon("camera") },
		{ id: "photo", title: "Choose Photo", image: chatMenuIcon("photo") },
		...(canAttachFile ? [{ id: "file", title: "Choose File", image: chatMenuIcon("file") } satisfies MenuAction] : []),
	];
	const button = { accessibilityRole: "button", accessibilityLabel: "Attach", accessibilityState: { disabled } } as const;
	// A plus, not a paperclip: the composer is one row of three controls, and the
	// clip read as an attachment badge on the field rather than a way in.
	// The plus in a filled circle, the height of the model's capsule beside it,
	// inside a full touch target.
	const glyph = <View style={[styles.disc, { backgroundColor: t.bgElevated }]}><AppSymbol name="add" size={iconSize.lg} color={t.textSecondary} /></View>;

	if (disabled) return <View accessible {...button} style={[styles.trigger, styles.disabled]}>{glyph}</View>;

	// No haptic: choosing opens the system picker, a move to another screen.
	const choose = (event: NativeActionEvent) => {
		if (event.nativeEvent.event === "camera") onTakePhoto();
		if (event.nativeEvent.event === "photo") onChoosePhoto();
		if (event.nativeEvent.event === "file") onChooseFile();
	};

	return (
		<MenuView title="Attach" colorScheme={scheme} actions={actions} onPressAction={choose} testID="chat-attachment-menu">
			{/* SwiftUI's Menu answers the tap on its label, so the trigger stays a plain view. */}
			<View accessible {...button} style={styles.trigger}>{glyph}</View>
		</MenuView>
	);
}

const styles = StyleSheet.create({
	trigger: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
	disc: { width: COMPOSER_DISC, height: COMPOSER_DISC, borderRadius: radius.pill, alignItems: "center", justifyContent: "center" },
	disabled: { opacity: stateOpacity.disabled },
});
