import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { Platform, Pressable, StyleSheet, type LayoutChangeEvent, type TextInput, type View, type TextInputInstance, type ViewInstance } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { AppSymbol } from "../AppSymbol";
import { haptics } from "../haptics";
import { usePressFeedback } from "../pressFeedback";
import { useTheme } from "../ThemeProvider";
import { iconSize, radius, touchTarget } from "../tokens";
import { WindowOverlay } from "../WindowOverlay";
import { ComposerEditorHost, type ComposerEditorOpening, type ComposerFrame } from "./ComposerEditor";
import { composerDraftIsLong } from "./composerLayout";
import { COMPOSER_FIELD_FRAMED, COMPOSER_FIELD_HEIGHT, COMPOSER_FIELD_PADDING, COMPOSER_LINE_HEIGHT } from "./composerStyles";

/** What a composer hands the editor as it opens: its draft and what a send does. */
export type ComposerEditorDraft = Pick<ComposerEditorOpening, "initialText" | "placeholder" | "fieldLabel" | "sendLabel" | "onChange" | "onSend">;

/**
 * A composer's full-screen editor (see `ComposerEditor`), drawn over the whole
 * window rather than on a page of its own (see `WindowOverlay`), so it closes
 * whenever the composer may not hold it (`allowed`): a page opened over the
 * composer's must not open under it.
 *
 * It grows out of the pill (`pillRef`) and collapses back into it, and hands
 * the caret back to the composer's field (`inputRef`) when it was typing.
 */
export function useComposerEditor({ inputRef, pillRef, allowed, onCursor }: {
	inputRef: RefObject<Pick<TextInputInstance, "focus" | "isFocused" | "setSelection"> | null>;
	pillRef: RefObject<ViewInstance | null>;
	allowed: boolean;
	/** The caret the editor leaves the draft at, as it types and as it closes. */
	onCursor?: (cursor: number) => void;
}) {
	const [editor, setEditor] = useState<ComposerEditorOpening | null>(null);
	// While the editor is open its caret is the draft's: the composer's own field,
	// hidden under it, still reports a caret as the editor's typing updates its text.
	const open = useRef(false);
	open.current = editor != null;
	// Read after the pill is measured: the composer may have lost its place meanwhile.
	const allowedNow = useRef(allowed);
	allowedNow.current = allowed;
	useEffect(() => {
		if (!allowed) setEditor(null);
	}, [allowed]);
	const cursorChange = useRef(onCursor);
	cursorChange.current = onCursor;
	// The pill's frame on screen, for the editor to grow out of and collapse into.
	const measurePill = useCallback(() => new Promise<ComposerFrame | null>((resolve) => {
		const pill = pillRef.current;
		if (!pill) { resolve(null); return; }
		pill.measureInWindow((x, y, width, height) => resolve(width > 0 && height > 0 ? { x, y, width, height } : null));
	}), [pillRef]);
	const openEditor = async (draft: ComposerEditorDraft) => {
		haptics.tap();
		// Android's back key hides the keyboard but leaves the field focused:
		// the editor only takes the keyboard when it is up.
		const typing = (inputRef.current?.isFocused() ?? false) && (Platform.OS !== "android" || KeyboardController.isVisible());
		const origin = await measurePill();
		if (!allowedNow.current) return;
		setEditor({
			...draft,
			origin,
			typing,
			measureOrigin: measurePill,
			focusComposer: (at) => {
				inputRef.current?.focus();
				inputRef.current?.setSelection(at, at);
				cursorChange.current?.(at);
			},
			onCursor: (at) => cursorChange.current?.(at),
			onClosed: (at) => cursorChange.current?.(at),
		});
	};
	/** The open editor, given the composer's live draft and whether it can send now. */
	const overlay = ({ text, sendBlocked, canSendEmpty }: { text: string; sendBlocked: boolean; canSendEmpty: boolean }) => editor
		? <WindowOverlay><ComposerEditorHost editor={editor} sendBlocked={sendBlocked} text={text} canSendEmpty={canSendEmpty} onDismissed={() => setEditor(null)} /></WindowOverlay>
		: null;
	return { editorOpen: open, openEditor, overlay };
}

/**
 * Whether the composer's field holds three lines or more, when it offers the
 * full-screen editor: read from the field's own height as its text grows it,
 * never to size the field. `minHeight` is the field's resting height at the
 * reader's text size (`useComposerFieldSize`).
 */
export function useComposerDraftLong(minHeight: number) {
	const [long, setLong] = useState(false);
	const onLayout = useCallback((event: LayoutChangeEvent) => {
		setLong(composerDraftIsLong(event.nativeEvent.layout.height, COMPOSER_FIELD_FRAMED ? 0 : COMPOSER_FIELD_PADDING, COMPOSER_LINE_HEIGHT * (minHeight / COMPOSER_FIELD_HEIGHT)));
	}, [minHeight]);
	return [long, onLayout] as const;
}

/**
 * Opens a long draft full screen, from the pill's top trailing corner over the
 * field's first line, where the eye already is; the field keeps that column
 * clear while it shows. Its place in the field's row is the caller's.
 */
export function ComposerExpandButton({ disabled, onPress }: { disabled?: boolean; onPress: () => void }) {
	const t = useTheme();
	const feedback = usePressFeedback("icon");
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel="Expand editor"
			disabled={disabled}
			android_ripple={feedback.android_ripple}
			onPress={onPress}
			style={({ pressed }) => [styles.expand, pressed && feedback.pressed]}
		>
			<AppSymbol name="expandPage" size={iconSize.sm} color={t.textSecondary} />
		</Pressable>
	);
}

const styles = StyleSheet.create({
	// The pill's top trailing corner, in the round button's column: centred on
	// the field's first line. Clipped so the Android ripple keeps to the circle.
	expand: { position: "absolute", top: 0, right: 0, width: touchTarget, height: touchTarget, borderRadius: radius.pill, overflow: "hidden", alignItems: "center", justifyContent: "center" },
});
