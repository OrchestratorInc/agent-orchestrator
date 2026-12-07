import { useEffect, useRef, useState } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import { KeyboardStickyView, useKeyboardState } from "react-native-keyboard-controller";
import type { BrowserControl, FocusedEditable } from "../browserTransport";
import { textSelectionColors } from "../textSelection";
import { useTheme, useThemedStyles, useThemeState } from "../ThemeProvider";
import type { Theme } from "../theme";
import { space, type } from "../tokens";
import { Button } from "../ui";
import { canType, keyboardTraits, type PageTyping } from "./pageTyping";

export type PageKeyboardProps = {
	typing: PageTyping;
	focused: FocusedEditable;
	control: BrowserControl;
	/** Changes with each new stream, which starts the field again from the page. */
	connection: number;
	/** Changes with each tap on the page, which opens a dismissed keyboard again. */
	openRequest: number;
	/** Says something in passing, above the browser's toolbar: who has the page now. */
	onNotice?(text: string): void;
};

const FIELD_NAMES: Record<NonNullable<FocusedEditable>["kind"], string> = {
	text: "text field",
	password: "password field",
	email: "email field",
	number: "number field",
	url: "address field",
	search: "search field",
	tel: "phone number field",
	textarea: "text area",
	contenteditable: "text area",
};

/**
 * The phone's keyboard for the browser page's focused field (the desktop's or
 * a Cloud sandbox's): a hidden field
 * whose changes are typed into the page, with a bar above the keyboard to put
 * it away. What is typed is never logged or shown, a password least of all.
 */
export function PageKeyboard({ typing, focused, control, connection, openRequest, onNotice }: PageKeyboardProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const styles = useThemedStyles(makeStyles);
	const input = useRef<TextInput>(null);
	// The text belongs to one field. A field the input hasn't shown yet starts
	// from its own value on its very first render: the keyboard takes that
	// render's text as its buffer, so the last field's (a password's) must
	// never reach it.
	const fieldKey = focused ? `${focused.kind}:${focused.field ?? ""}` : "";
	const [shown, setShown] = useState({ key: fieldKey, text: "" });
	const text = shown.key === fieldKey ? shown.text : focused?.value ?? "";
	const setText = (next: string) => setShown({ key: fieldKey, text: next });
	const [dismissed, setDismissed] = useState(false);

	// The page changed the field itself (a mask) while the phone was idle.
	const fieldKeyRef = useRef(fieldKey);
	fieldKeyRef.current = fieldKey;
	useEffect(() => {
		typing.onResync = (next) => setShown({ key: fieldKeyRef.current, text: next });
		return () => { typing.onResync = undefined; };
	}, [typing]);
	useEffect(() => {
		const reset = typing.observe(focused, connection, control);
		if (reset !== null) setShown({ key: focused ? `${focused.kind}:${focused.field ?? ""}` : "", text: reset });
	}, [connection, control, focused, typing]);
	useEffect(() => {
		setDismissed(false);
		input.current?.focus();
	}, [openRequest]);
	// The bar sits on the keyboard: with the keyboard gone (Enter, or someone
	// else took the page), it must not stay over the browser's toolbar.
	const keyboardShown = useKeyboardState((state) => state.isVisible);
	// Android's Back (or a swipe down) hides the keyboard but leaves this input
	// focused, and focusing it again does nothing: the next tap on a page field
	// brought no keyboard back (Ronish's device test). Let go of it when the
	// keyboard goes, so that tap's focus opens it again.
	const keyboardWasShown = useRef(false);
	useEffect(() => {
		if (keyboardShown) keyboardWasShown.current = true;
		else if (keyboardWasShown.current) {
			keyboardWasShown.current = false;
			input.current?.blur();
		}
	}, [keyboardShown]);
	// Someone else has the page while one of its fields has focus: said once,
	// in passing, rather than a keyboard whose keys the desktop would refuse.
	const holder = control === "desktop" ? "desktop" : control === "agent" ? "agent" : null;
	const latestNotice = useRef(onNotice);
	latestNotice.current = onNotice;
	const hasField = focused !== null;
	useEffect(() => {
		if (holder && hasField) latestNotice.current?.(`The ${holder} is using this page.`);
	}, [holder, hasField]);

	if (!focused || dismissed || holder || !canType(focused, control)) return null;
	const traits = keyboardTraits(focused.kind);
	const field = FIELD_NAMES[focused.kind];
	return <>
		<TextInput
			// iOS keeps a focused field's keyboard as it was, so another field is
			// a new input: a password then gets a secure one, starting empty.
			key={fieldKey}
			ref={input}
			autoFocus
			value={text}
			onChangeText={(next) => setText(typing.change(next))}
			// An empty field reports no change for Backspace, but the page's may hold text.
			onKeyPress={({ nativeEvent }) => { if (nativeEvent.key === "Backspace" && text === "") typing.key("Backspace"); }}
			onSubmitEditing={() => typing.key("Enter")}
			submitBehavior={traits.multiline ? "newline" : "submit"}
			{...traits}
			{...textSelectionColors(t)}
			// The keyboard in the app's theme, never a white one on a dark app.
			keyboardAppearance={scheme}
			accessibilityLabel={`The page's ${field}`}
			style={styles.hidden}
		/>
		{keyboardShown ? <KeyboardStickyView style={styles.sticky}>
			<View style={styles.bar}>
				<Text style={styles.label} numberOfLines={1}>Typing into the page's {field}</Text>
				<Button title="Done" variant="ghost" onPress={() => { input.current?.blur(); setDismissed(true); }} />
			</View>
		</KeyboardStickyView> : null}
	</>;
}

const makeStyles = (t: Theme) => StyleSheet.create({
	// Off screen in all but name: the frame shows what is typed, as the page draws it.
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
