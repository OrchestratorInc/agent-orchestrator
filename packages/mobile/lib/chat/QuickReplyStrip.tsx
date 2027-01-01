import { createContext, useCallback, useContext, useRef } from "react";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { userFacingError } from "../connectionError";
import { haptics } from "../haptics";
import { usePressFeedback } from "../pressFeedback";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { radius, space, stateOpacity, type } from "../tokens";
import { useOrchestratorChat } from "./orchestratorChatContext";
import { deliveryUncertain } from "./pendingSend";
import type { OfferedReplies } from "./quickReplies";

/** What a chat does with a pick, and whether it can take one now. `unresolved` is a failed message that may have arrived: only it can go again. */
export type QuickReplyActions = { disabled: boolean; unresolved?: string; onPick(text: string, offer: OfferedReplies): void };

/** The offer the chat shows, and the message it sits under. */
export const QuickRepliesContext = createContext<(QuickReplyActions & { offer: OfferedReplies }) | undefined>(undefined);

/** Sends one pick at a time. One that fails says why, unless the chat's own banner does. */
export function useQuickReplyPick(send: (text: string, offer: OfferedReplies) => Promise<void>): QuickReplyActions["onPick"] {
	const latest = useRef(send);
	latest.current = send;
	const sending = useRef(false);
	return useCallback((text, offer) => {
		if (sending.current) return;
		sending.current = true;
		haptics.tap();
		void latest.current(text, offer).catch((cause: unknown) => {
			haptics.error();
			if (!deliveryUncertain(cause)) Alert.alert("Couldn’t send your reply", userFacingError(cause));
		}).finally(() => { sending.current = false; });
	}, []);
}

/** The replies an orchestrator offers, under the message that asks. */
export function QuickReplyStrip({ messageId }: { messageId: string }) {
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button");
	const { tint } = useOrchestratorChat();
	const shown = useContext(QuickRepliesContext);
	if (shown?.offer.messageId !== messageId) return null;
	const { offer, unresolved, onPick } = shown;
	return (
		<View style={styles.strip} testID="quick-replies">
			{offer.replies.map(({ label, text, recommended }) => {
				const tinted = recommended && tint;
				const disabled = shown.disabled || (unresolved !== undefined && unresolved !== text);
				return (
					<Pressable
						key={label}
						accessibilityRole="button"
						accessibilityLabel={recommended ? `${label}, recommended` : label}
						accessibilityHint={text === label ? undefined : `Sends “${text}”`}
						accessibilityState={{ disabled }}
						disabled={disabled}
						hitSlop={space.xxs}
						onPress={() => onPick(text, offer)}
						android_ripple={feedback.android_ripple}
						style={({ pressed }) => [styles.pill, tinted ? { backgroundColor: tint } : null, disabled && styles.disabled, pressed && feedback.pressed]}
					>
						<Text style={[styles.label, tinted ? styles.onTint : null]}>{label}</Text>
					</Pressable>
				);
			})}
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	strip: { alignSelf: "stretch", flexDirection: "row", flexWrap: "wrap", gap: space.sm, paddingTop: space.sm },
	disabled: { opacity: stateOpacity.disabled },
	// The corner is half the height of one line, so a label on more lines keeps it.
	pill: { maxWidth: "100%", minHeight: 2 * radius.xl, justifyContent: "center", borderRadius: radius.xl, borderCurve: "continuous", overflow: "hidden", backgroundColor: t.bgElevatedHover, paddingHorizontal: space.lg, paddingVertical: space.sm },
	label: { fontFamily: "DMSans_400Regular", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
	onTint: { color: "#ffffff" },
});
