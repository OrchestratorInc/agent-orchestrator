import { DropdownMenu, Host, Icon, RNHostView } from "@expo/ui/jetpack-compose";
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { AppSymbol } from "../AppSymbol";
import { KEEP_KEYBOARD, MenuRow, useCloseMenuOnBack } from "../composeMenu.android";
import { usePressFeedback } from "../pressFeedback";
import { useTheme, useThemeState } from "../ThemeProvider";
import { materialDrawable } from "../toolbarIcon.android";
import { iconSize, radius, stateOpacity, touchTarget } from "../tokens";
import { chatMenuSymbols } from "./chatMenuIcons.types";
import type { ChatAttachmentMenuProps } from "./ChatAttachmentMenu.types";
import { COMPOSER_DISC } from "./composerStyles";

/**
 * The composer's way to attach a photo or a file on Android: Compose's
 * dropdown, anchored to the plus. Like the model's and the approval mode's
 * menus beside it, the popup does not take focus, so the prompt keeps it and
 * the keyboard stays up while the menu is open; the menu opens just above the
 * composer, wherever the keyboard has put it.
 */
export function ChatAttachmentMenu({ disabled, canAttachFile, onChoosePhoto, onChooseFile }: ChatAttachmentMenuProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const feedback = usePressFeedback("icon");
	const [open, setOpen] = useState(false);
	const close = () => setOpen(false);
	useCloseMenuOnBack(open, close);
	const button = { accessibilityRole: "button", accessibilityLabel: "Attach", accessibilityState: { disabled } } as const;
	// A plus, not a paperclip: the composer is one row of three controls, and the
	// clip read as an attachment badge on the field rather than a way in.
	// The plus in a filled circle, the height of the model's capsule beside it,
	// inside a full touch target.
	const glyph = <View style={[styles.disc, { backgroundColor: t.bgElevated }]}><AppSymbol name="add" size={iconSize.lg} color={t.textSecondary} /></View>;

	if (disabled) return <View accessible {...button} style={[styles.trigger, styles.disabled]}>{glyph}</View>;

	// No haptic: choosing opens the system picker, a move to another screen.
	const choose = (pick: () => void) => {
		close();
		pick();
	};
	const mark = (name: "photo" | "file") => <Icon source={materialDrawable(chatMenuSymbols[name].android)} size={iconSize.xl} tint={t.textSecondary} />;

	return (
		<View testID="chat-attachment-menu">
			<Host matchContents colorScheme={scheme}>
				<DropdownMenu expanded={open} properties={KEEP_KEYBOARD} onDismissRequest={close} color={t.bgElevated}>
					<DropdownMenu.Trigger>
						<RNHostView matchContents>
							{/* Compose's trigger is no accessibility node and draws no ripple, so
							    the plus is a button of its own that opens the menu. */}
							<Pressable {...button} android_ripple={feedback.android_ripple} onPress={() => setOpen(true)} style={styles.trigger}>
								{glyph}
							</Pressable>
						</RNHostView>
					</DropdownMenu.Trigger>
					<DropdownMenu.Items>
						<MenuRow label="Choose Photo" leading={mark("photo")} onClick={() => choose(onChoosePhoto)} />
						{canAttachFile ? <MenuRow label="Choose File" leading={mark("file")} onClick={() => choose(onChooseFile)} /> : null}
					</DropdownMenu.Items>
				</DropdownMenu>
			</Host>
		</View>
	);
}

const styles = StyleSheet.create({
	trigger: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
	disc: { width: COMPOSER_DISC, height: COMPOSER_DISC, borderRadius: radius.pill, alignItems: "center", justifyContent: "center" },
	disabled: { opacity: stateOpacity.disabled },
});
