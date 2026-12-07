import { useEffect, useRef } from "react";
import { Platform, StyleSheet, Text, TextInput, View } from "react-native";
import { KeyboardStickyView, useKeyboardState } from "react-native-keyboard-controller";
import type { BrowserCommand } from "../browserTransport";
import { textSelectionColors } from "../textSelection";
import { useTheme, useThemedStyles, useThemeState } from "../ThemeProvider";
import type { Theme } from "../theme";
import { space, type } from "../tokens";
import { Button } from "../ui";
import { textChunks } from "./pageTyping";
import { textEdits } from "./textDiff";

export type PageKeyboardFallbackProps = {
	/** Carries what is typed to the page. */
	send(command: BrowserCommand): void;
	/** The keyboard was put away: Done, or the system's own dismissal. */
	onClose(): void;
};

/**
 * The phone's keyboard for a page whose host doesn't say which field has
 * focus (a Cloud host before ao-control-plane #214), opened from the browser's
 * Keyboard button. What is typed goes to whatever the page has focused.
 *
 * The field might be a password, so the keyboard behaves as one for every
 * field: no suggestions, no learning, no autofill and no offer to save it, and
 * nothing typed is shown: the input it is typed into is hidden, and only the
 * difference each keystroke makes is sent.
 */
export function PageKeyboardFallback({ send, onClose }: PageKeyboardFallbackProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const styles = useThemedStyles(makeStyles);
	const input = useRef<TextInput>(null);
	const keyboardShown = useKeyboardState((state) => state.isVisible);
	// Android's back hides the keyboard but leaves the input focused, so no blur
	// comes: the keyboard going away is the close. Unmounted then, the next tap
	// on Keyboard mounts it afresh, and autoFocus opens the keyboard again.
	const wasShown = useRef(false);
	const latestClose = useRef(onClose);
	latestClose.current = onClose;
	useEffect(() => {
		if (keyboardShown) wasShown.current = true;
		else if (wasShown.current) {
			wasShown.current = false;
			latestClose.current();
		}
	}, [keyboardShown]);
	const press = (key: "Enter" | "Backspace" | "ArrowLeft" | "ArrowRight") => {
		send({ type: "input", payload: { kind: "key", phase: "down", key, code: key } });
		send({ type: "input", payload: { kind: "key", phase: "up", key, code: key } });
	};
	const sendText = (value: string) => {
		value.split("\n").forEach((line, index) => {
			if (index > 0) press("Enter");
			// In pieces a host takes: an older desktop rejects text over 16 KiB whole.
			for (const chunk of textChunks(line)) send({ type: "input", payload: { kind: "text", value: chunk } });
		});
	};
	// What the hidden input holds. Each change reports the input's whole value
	// (emptying it after each keystroke did not hold on iOS: the page got "a",
	// "ad", "ada"… in full), so only the difference is sent, as PageTyping does.
	const shown = useRef("");
	const typed = (next: string) => {
		const edits = textEdits(shown.current, next);
		shown.current = next;
		for (const edit of edits) {
			if (edit.kind === "text") sendText(edit.value);
			else press(edit.key);
		}
	};
	return <>
		<TextInput
			ref={input}
			autoFocus
			defaultValue=""
			onChangeText={typed}
			// Backspace in an empty input reports no change, though the page's field
			// may still hold text: it is sent as a key. In a non-empty one the
			// change carries it.
			onKeyPress={({ nativeEvent }) => { if (nativeEvent.key === "Backspace" && shown.current === "") press("Backspace"); }}
			onSubmitEditing={() => press("Enter")}
			submitBehavior="submit"
			onBlur={onClose}
			// Android's password keyboard: no suggestions and no learning, with
			// the letters still shown on its keys. iOS has no such type; the
			// flags below do the same, and a one-time code is never saved.
			keyboardType={Platform.OS === "android" ? "visible-password" : "default"}
			autoCapitalize="none"
			autoCorrect={false}
			spellCheck={false}
			autoComplete="off"
			textContentType="oneTimeCode"
			importantForAutofill="no"
			contextMenuHidden
			{...textSelectionColors(t)}
			keyboardAppearance={scheme}
			accessibilityLabel="Type into the page"
			style={styles.hidden}
		/>
		{keyboardShown ? <KeyboardStickyView style={styles.sticky}>
			<View style={styles.bar}>
				<Text style={styles.label} numberOfLines={1}>Typing into the page</Text>
				<Button title="Done" variant="ghost" onPress={() => input.current?.blur()} />
			</View>
		</KeyboardStickyView> : null}
	</>;
}

const makeStyles = (t: Theme) => StyleSheet.create({
	// Off screen in all but name: the page shows what is typed, as it draws it.
	hidden: { position: "absolute", width: 1, height: 1, opacity: 0, left: -1, top: -1 },
	sticky: { position: "absolute", left: 0, right: 0, bottom: 0 },
	bar: {
		flexDirection: "row",
		alignItems: "center",
		gap: space.sm,
		paddingHorizontal: space.md,
		paddingVertical: space.sm,
		backgroundColor: t.bgElevated,
		borderTopWidth: StyleSheet.hairlineWidth,
		borderTopColor: t.borderSubtle,
	},
	label: { ...type.footnote, flex: 1, color: t.textSecondary },
});
