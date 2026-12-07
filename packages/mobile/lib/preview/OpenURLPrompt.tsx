import { useRef, useState } from "react";
import { Modal, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { textSelectionColors } from "../textSelection";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { font, type } from "../tokens";
import { openURLPromptCopy as copy, type OpenURLPromptProps } from "./OpenURLPrompt.types";

export type { OpenURLPromptProps } from "./OpenURLPrompt.types";

/**
 * "Open URL…" as a small card over the page, drawn by React Native rather
 * than the system's text prompt, which can't start with its text selected.
 * The field starts on the page's address, all of it selected, so typing
 * replaces it as in Safari's address bar; Go opens it.
 */
export function OpenURLPrompt({ visible, ...props }: OpenURLPromptProps) {
	// Mounted only while up, so each opening starts from the page's address.
	return visible ? <OpenURLCard {...props} /> : null;
}

function OpenURLCard({ onSubmit, onDismiss, defaultValue: pageAddress = "" }: Omit<OpenURLPromptProps, "visible">) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	// The address the card opened on, kept while it's up: if the page moves on
	// meanwhile, the field and what Open sends stay the same address.
	const defaultValue = useRef(pageAddress).current;
	const typed = useRef(defaultValue);
	const input = useRef<TextInput>(null);
	// The address is selected once, when the prompt opens and the field first
	// takes focus, so typing replaces it. Never again: after an edit, leaving the
	// field and tapping it again must keep the edit (selectTextOnFocus selected
	// it all, and the next key wiped it). `autoFocus` skips selectTextOnFocus
	// anyway (found on the Simulator: the caret sat at the end).
	const selected = useRef(false);
	const selectAddress = () => {
		if (selected.current) return;
		selected.current = true;
		if (typed.current !== defaultValue || !defaultValue) return;
		setTimeout(() => input.current?.setSelection(0, defaultValue.length), 0);
	};
	const [canOpen, setCanOpen] = useState(defaultValue.trim().length > 0);
	const submit = () => {
		const url = typed.current.trim();
		if (!url) return;
		onDismiss();
		onSubmit(url);
	};
	return (
		<Modal visible transparent animationType="fade" onRequestClose={onDismiss}>
			<KeyboardAvoidingView behavior="padding" style={styles.scrim}>
				<View accessibilityViewIsModal style={styles.card}>
					<Text accessibilityRole="header" style={styles.title}>{copy.title}</Text>
					<Text style={styles.message}>{copy.message}</Text>
					<TextInput
						ref={input}
						testID="open-url-input"
						onFocus={selectAddress}
						accessibilityLabel={copy.label}
						autoFocus
						defaultValue={defaultValue}
						placeholder={copy.placeholder}
						placeholderTextColor={t.textTertiary}
						keyboardType="url"
						textContentType="URL"
						autoCapitalize="none"
						autoCorrect={false}
						clearButtonMode="while-editing"
						returnKeyType="go"
						onChangeText={(next) => { typed.current = next; setCanOpen(next.trim().length > 0); }}
						onSubmitEditing={submit}
						style={styles.field}
						{...textSelectionColors(t)}
					/>
					<View style={styles.actions}>
						<Pressable accessibilityRole="button" testID="open-url-cancel" onPress={onDismiss} style={styles.action}>
							<Text style={styles.actionLabel}>{copy.cancel}</Text>
						</Pressable>
						<Pressable accessibilityRole="button" accessibilityState={{ disabled: !canOpen }} disabled={!canOpen} testID="open-url-open" onPress={submit} style={styles.action}>
							<Text style={[styles.actionLabel, styles.primary, !canOpen && styles.disabled]}>{copy.open}</Text>
						</Pressable>
					</View>
				</View>
			</KeyboardAvoidingView>
		</Modal>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	scrim: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24, backgroundColor: "rgba(0, 0, 0, 0.4)" },
	card: { width: "100%", maxWidth: 320, borderRadius: 14, padding: 16, gap: 10, backgroundColor: t.bgElevated },
	title: { fontFamily: font.semibold, fontSize: type.headline.fontSize, color: t.textPrimary, textAlign: "center" },
	message: { fontFamily: font.regular, fontSize: type.footnote.fontSize, color: t.textSecondary, textAlign: "center" },
	field: { fontFamily: font.regular, fontSize: type.body.fontSize, color: t.textPrimary, backgroundColor: t.bgSubtle, borderColor: t.borderDefault, borderWidth: StyleSheet.hairlineWidth, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8 },
	actions: { flexDirection: "row", justifyContent: "flex-end", gap: 8, marginTop: 4 },
	action: { paddingHorizontal: 12, paddingVertical: 8 },
	actionLabel: { fontFamily: font.regular, fontSize: type.body.fontSize, color: t.textPrimary },
	primary: { fontFamily: font.semibold },
	disabled: { color: t.textFaint },
});
