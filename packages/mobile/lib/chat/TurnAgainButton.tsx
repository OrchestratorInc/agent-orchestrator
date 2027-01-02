import { useState } from "react";
import { Alert, Pressable, StyleSheet, Text } from "react-native";
import { AppSymbol } from "../AppSymbol";
import { userFacingError } from "../connectionError";
import { haptics } from "../haptics";
import { usePressFeedback } from "../pressFeedback";
import { Spinner } from "../Spinner";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { font, fontScaleCap, iconSize, space, type } from "../tokens";
import { TURN_ACTION_SIZE, TURN_ACTION_SLOP } from "./TurnRollbackButton";
import { useTurnRecovery } from "./UsageLimitNotice";

/** Whether a turn's row offers to run it again: Retry when it failed, Continue when it was stopped. */
export function useTurnAgain(turnId: string | undefined): "retry" | "continue" | undefined {
	const recovery = useTurnRecovery();
	if (!recovery || !turnId) return undefined;
	if (recovery.again.continuableId === turnId) return "continue";
	return recovery.again.retryable.has(turnId) && recovery.limitedTurnId !== turnId ? "retry" : undefined;
}

export function TurnAgainButton({ turnId }: { turnId: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("icon");
	const recovery = useTurnRecovery();
	const kind = useTurnAgain(turnId);
	const [busy, setBusy] = useState(false);
	if (!recovery || !kind) return null;
	const label = kind === "retry" ? "Retry" : "Continue";
	const run = () => {
		haptics.tap();
		setBusy(true);
		void (kind === "retry" ? recovery.retry(turnId) : recovery.continueTurn(turnId))
			.catch((cause) => Alert.alert(kind === "retry" ? "Couldn't retry" : "Couldn't continue", userFacingError(cause)))
			.finally(() => setBusy(false));
	};
	return (
		<Pressable
			testID={`turn-${kind}`}
			accessibilityRole="button"
			accessibilityLabel={kind === "retry" ? "Retry this turn" : "Continue from where it stopped"}
			accessibilityState={{ disabled: busy, busy }}
			disabled={busy}
			onPress={run}
			hitSlop={TURN_ACTION_SLOP}
			android_ripple={feedback.android_ripple}
			style={({ pressed }) => [styles.button, pressed && feedback.pressed]}
		>
			{busy ? <Spinner size={iconSize.sm} color={t.textTertiary} /> : <AppSymbol name={kind === "retry" ? "refresh" : "play"} size={iconSize.sm} color={t.textSecondary} />}
			<Text style={styles.label} maxFontSizeMultiplier={fontScaleCap.chrome}>{label}</Text>
		</Pressable>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	button: { height: TURN_ACTION_SIZE, borderRadius: TURN_ACTION_SIZE / 2, flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: (TURN_ACTION_SIZE - iconSize.sm) / 2 },
	label: { fontFamily: font.medium, color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
});
