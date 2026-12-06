import { useRef } from "react";
import { Platform, StyleSheet, Text, TextInput, View } from "react-native";
import { KeyboardStickyView, useKeyboardState } from "react-native-keyboard-controller";
import type { BrowserCommand } from "../browserTransport";
import { textSelectionColors } from "../textSelection";
import { useTheme, useThemedStyles, useThemeState } from "../ThemeProvider";
import type { Theme } from "../theme";
import { space, type } from "../tokens";
import { Button } from "../ui";
import { textChunks } from "./pageTyping";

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
 * nothing typed is kept or shown. The hidden input is emptied after every
 * change, so it never holds more than the keystroke on its way to the page.
 */
export function PageKeyboardFallback({ send, onClose }: PageKeyboardFallbackProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const styles = useThemedStyles(makeStyles);
	const input = useRef<TextInput>(null);
	const keyboardShown = useKeyboardState((state) => state.isVisible);
	const press = (key: "Enter" | "Backspace") => {
		send({ type: "input", payload: { kind: "key", phase: "down", key, code: key } });
		send({ type: "input", payload: { kind: "key", phase: "up", key, code: key } });
	};
	const typed = (next: string) => {
		input.current?.clear();
		next.split("\n").forEach((line, index) => {
			if (index > 0) press("Enter");
			// In pieces a host takes: an older desktop rejects text over 16 KiB whole.
			for (const chunk of textChunks(line)) send({ type: "input", payload: { kind: "text", value: chunk } });
		});
	};
	return <>
		<TextInput
			ref={input}
			autoFocus
			defaultValue=""
			onChangeText={typed}
			// The input is always empty, so Backspace reports no change: it is sent as a key.
			onKeyPress={({ nativeEvent }) => { if (nativeEvent.key === "Backspace") press("Backspace"); }}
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
