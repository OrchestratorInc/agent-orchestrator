import { useContext, useState } from "react";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { AppSymbol } from "../AppSymbol";
import { haptics } from "../haptics";
import { type FollowUp, followUpLine, isReminder } from "../orchestrator/followUps";
import { FollowUpsContext } from "../orchestrator/useFollowUps";
import { usePressFeedback } from "../pressFeedback";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { iconSize, space, type } from "../tokens";
import { useSession } from "./AutomationMessage";

/** Under an orchestrator's reply: whether a reminder or a watch woke it, then each open one the reply set up. */
export function TurnFollowUps({ turnId }: { turnId: string }) {
	const styles = useThemedStyles(makeStyles);
	const list = useContext(FollowUpsContext)?.list ?? [];
	const fired = list.filter((followUp) => followUp.firedTurnId === turnId);
	const open = list.filter((followUp) => followUp.status === "open" && followUp.createdTurnId === turnId);
	if (!fired.length && !open.length) return null;
	return (
		<View testID="turn-follow-ups" style={styles.lines}>
			{fired.some(isReminder) ? <Line reminder text="Reminder you asked for" /> : null}
			{fired.some((followUp) => !isReminder(followUp)) ? <Line reminder={false} text="Update from a watch" /> : null}
			{open.map((followUp) => <OpenFollowUp key={followUp.id} followUp={followUp} />)}
		</View>
	);
}

function Line({ reminder, text, children }: { reminder: boolean; text: string; children?: React.ReactNode }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={styles.line}>
			<AppSymbol name={reminder ? "history" : "canWatch"} size={iconSize.xs} color={t.textTertiary} />
			<Text numberOfLines={2} style={styles.text}>{text}</Text>
			{children}
		</View>
	);
}

/** A reminder can be undone here; a watch is managed in the orchestrator's details. Neither where it can't be changed. */
function OpenFollowUp({ followUp }: { followUp: FollowUp }) {
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button");
	const followUps = useContext(FollowUpsContext);
	const worker = useSession(followUp.workerSessionId);
	const [removing, setRemoving] = useState(false);
	const reminder = isReminder(followUp);
	const text = followUpLine(followUp, worker?.displayName ?? undefined);
	const remove = followUps?.remove;
	const undo = remove && (() => {
		haptics.tap();
		setRemoving(true);
		void remove(followUp.id).catch((cause: Error) => {
			setRemoving(false);
			Alert.alert("Couldn't undo it", cause.message);
		});
	});
	const act = reminder ? undo : remove && followUps.onManage;
	const action = reminder ? "Undo" : "Manage";
	return (
		<Line reminder={reminder} text={text}>
			{act ? (
				<Pressable accessibilityRole="button" accessibilityLabel={`${action}. ${text}`} accessibilityState={{ disabled: removing }} disabled={removing} hitSlop={space.md} onPress={act} android_ripple={feedback.android_ripple} style={({ pressed }) => pressed && feedback.pressed}>
					<Text style={[styles.action, removing && styles.removing]}>{action}</Text>
				</Pressable>
			) : null}
		</Line>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	lines: { paddingBottom: space.sm },
	line: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 28 },
	text: { flexShrink: 1, fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	action: { fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	removing: { color: t.textFaint },
});
