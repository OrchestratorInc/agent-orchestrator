import { Box, DropdownMenu, Host, Icon } from "@expo/ui/jetpack-compose";
import { fillMaxSize } from "@expo/ui/jetpack-compose/modifiers";
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { AppSymbol } from "../AppSymbol";
import { KEEP_KEYBOARD, MenuRow, useCloseMenuOnBack, useMenuTriggers } from "../composeMenu.android";
import { useTheme, useThemeState } from "../ThemeProvider";
import { materialDrawable } from "../toolbarIcon.android";
import { iconSize, radius, space, stateOpacity, touchTarget } from "../tokens";
import { useStableFunctionProps } from "../useStableFunctionProps";
import { chatMenuSymbols } from "./chatMenuIcons.types";
import type { ChatAttachmentMenuProps } from "./ChatAttachmentMenu.types";
import { COMPOSER_DISC } from "./composerStyles";

/** The space between the composer and a menu opened from it, in dp. */
export const COMPOSER_MENU_GAP = space.sm;

// The anchor's one menu, by its trigger.
const ANCHOR_MENU = "attach";

type MenuAnchor = {
	/**
	 * Opens the menu with these rows, or closes it while it is open (see
	 * useMenuTriggers). `touchedAt` is when the press's touch landed, if it had one.
	 */
	toggle(items: ReactNode, touchedAt?: number): void;
	close(): void;
	choose(pick: () => void): void;
};
const AnchorContext = createContext<MenuAnchor | null>(null);

/**
 * Where a menu opened from inside the composer is anchored on Android: the
 * composer's whole panel, reaching COMPOSER_MENU_GAP above its top edge.
 *
 * Compose places a menu below its anchor when there is room and otherwise just
 * above it. Anchored to the plus, which sits inside the panel, the menu opened
 * over the composer's top edge with the keyboard down, and over its field with
 * the keyboard up. The panel always ends at the keyboard or the screen's foot,
 * so there is no room below it and the menu opens above, clear of the composer
 * by the gap and aligned with its leading edge. Being inside the panel, the
 * anchor follows it as the keyboard opens and closes and as the field grows.
 *
 * Wrap the panel's contents in it; the anchor draws nothing and takes no touches.
 */
export function ComposerMenuAnchor({ children }: { children: ReactNode }) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const [items, setItems] = useState<ReactNode | null>(null);
	// Compose keeps the popup until its exit has run, so the rows stay with it
	// rather than emptying while it fades.
	const shown = useRef<ReactNode>(null);
	if (items) shown.current = items;
	const isOpen = useRef(false);
	const close = useCallback(() => {
		isOpen.current = false;
		setItems(null);
	}, []);
	const triggers = useMenuTriggers();
	const dismiss = useMemo(() => triggers.onDismiss(ANCHOR_MENU, close), [triggers, close]);
	const anchor = useMemo<MenuAnchor>(() => ({
		toggle: (next, touchedAt) => triggers.onTrigger(ANCHOR_MENU, isOpen.current, () => {
			isOpen.current = true;
			setItems(next);
		}, close, touchedAt)(),
		close,
		// A row picked once the menu has closed, while it fades out, opens nothing.
		choose: (pick) => {
			if (!isOpen.current) return;
			close();
			pick();
		},
	}), [close, triggers]);
	useCloseMenuOnBack(items !== null, close);
	return (
		<AnchorContext.Provider value={anchor}>
			<View pointerEvents="none" style={styles.anchor} testID="composer-menu-anchor">
				<Host colorScheme={scheme} style={styles.anchorHost}>
					<DropdownMenu expanded={items !== null} properties={KEEP_KEYBOARD} onDismissRequest={dismiss} color={t.bgElevated} modifiers={[fillMaxSize()]}>
						<DropdownMenu.Trigger>
							<Box modifiers={[fillMaxSize()]} />
						</DropdownMenu.Trigger>
						<DropdownMenu.Items>{shown.current}</DropdownMenu.Items>
					</DropdownMenu>
				</Host>
			</View>
			{children}
		</AnchorContext.Provider>
	);
}

/**
 * The composer's way to attach a new photo, a saved one or a file on Android: Compose's
 * dropdown, opened over the composer (see ComposerMenuAnchor). Like the
 * model's and the approval mode's menus, the popup does not take focus, so the
 * prompt keeps it and the keyboard stays up while the menu is open.
 */
export function ChatAttachmentMenu(props: ChatAttachmentMenuProps) {
	const anchor = useContext(AnchorContext);
	// Outside a composer the plus anchors its own menu, still clear of it.
	if (!anchor) return <View><ComposerMenuAnchor><AttachButton {...props} /></ComposerMenuAnchor></View>;
	return <AttachButton {...props} />;
}

function AttachButton({ disabled, canAttachFile, onTakePhoto, onChoosePhoto, onChooseFile }: ChatAttachmentMenuProps) {
	const t = useTheme();
	const anchor = useContext(AnchorContext);
	// The rows outlive the render that opened them, and the composer's
	// attachment key can change while they are up: they call the latest pickers.
	const pickers = useStableFunctionProps({ onTakePhoto, onChoosePhoto, onChooseFile });
	// Attachments turning off (a reviewer that stopped), files coming or going
	// with the agent's capabilities, or the plus going away closes the menu it
	// opened: its rows no longer match what may be attached. A layout effect, so
	// the menu is shut in the same commit, before a row tapped just then is heard.
	useLayoutEffect(() => {
		if (disabled || !anchor) return undefined;
		return () => anchor.close();
	}, [disabled, canAttachFile, anchor]);
	// When this press's touch landed: a tap elsewhere that closed the menu just
	// before is not this one (see useMenuTriggers). TalkBack presses with none.
	// Taken as the finger lands rather than on press-in, which fires again when
	// a finger slides off the plus and back on.
	const touchedAt = useRef<number | undefined>(undefined);
	// A touch that ends without a press (the finger slid away) leaves no time
	// for a later TalkBack press. A tick later, since the touch's end and its
	// press arrive in either order.
	const touchEnded = () => {
		const at = touchedAt.current;
		setTimeout(() => { if (touchedAt.current === at) touchedAt.current = undefined; }, 0);
	};
	const button = { accessibilityRole: "button", accessibilityLabel: "Attach", accessibilityState: { disabled } } as const;
	// A plus, not a paperclip: the composer is one row of three controls, and the
	// clip read as an attachment badge on the field rather than a way in.
	// The plus in a filled circle, the height of the model's capsule beside it,
	// inside a full touch target.
	const glyph = <View style={[styles.disc, { backgroundColor: t.bgElevated }]}><AppSymbol name="add" size={iconSize.lg} color={t.textSecondary} /></View>;

	if (disabled || !anchor) return <View accessible {...button} style={[styles.trigger, styles.disabled]}>{glyph}</View>;

	// No haptic: choosing opens the system picker, a move to another screen.
	const mark = (name: "camera" | "photo" | "file") => <Icon source={materialDrawable(chatMenuSymbols[name].android)} size={iconSize.xl} tint={t.textSecondary} />;
	const rows = (
		<>
			<MenuRow label="Take Photo" leading={mark("camera")} onClick={() => anchor.choose(pickers.onTakePhoto)} />
			<MenuRow label="Choose Photo" leading={mark("photo")} onClick={() => anchor.choose(pickers.onChoosePhoto)} />
			{canAttachFile ? <MenuRow label="Choose File" leading={mark("file")} onClick={() => anchor.choose(pickers.onChooseFile)} /> : null}
		</>
	);

	// No ripple: the menu opening is the answer to the tap, and a ripple
	// spreading out of the disc under it read as a stray click effect. A second
	// tap closes the menu again.
	return (
		<Pressable
			{...button}
			onTouchStart={() => { touchedAt.current = Date.now(); }}
			onTouchEnd={touchEnded}
			onTouchCancel={touchEnded}
			onPress={() => {
				const at = touchedAt.current;
				touchedAt.current = undefined;
				anchor.toggle(rows, at);
			}}
			style={styles.trigger}
			testID="chat-attachment-menu"
		>
			{glyph}
		</Pressable>
	);
}

const styles = StyleSheet.create({
	anchor: { position: "absolute", top: -COMPOSER_MENU_GAP, left: 0, right: 0, bottom: 0 },
	anchorHost: { flex: 1 },
	trigger: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
	disc: { width: COMPOSER_DISC, height: COMPOSER_DISC, borderRadius: radius.pill, alignItems: "center", justifyContent: "center" },
	disabled: { opacity: stateOpacity.disabled },
});
