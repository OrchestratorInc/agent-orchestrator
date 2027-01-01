// An Orchestrator V2 orchestrator's message to the user (a tell or a digest),
// and the line where its chat became an orchestrator's or went back. See
// orchestratorChat.ts for which items reach the timeline.
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { SlackSent } from "../../../shared/chat/slack";
import { usePressFeedback } from "../pressFeedback";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { radius, space, touchTarget, type } from "../tokens";
import { ChatMarkdown } from "./ChatMarkdown";
import type { Joins } from "./bubbleRuns";
import { orchestratorMessageOf, orchestratorMessageText } from "./orchestratorChat";
import { useOrchestratorChat } from "./orchestratorChatContext";
import { QuickReplyStrip } from "./QuickReplyStrip";
import { ReplyBubbles } from "./ReplyBubbles";
import type { ConversationActivity } from "./types";

/** A tell or digest, drawn in full as the orchestrator's own replies are. */
export function OrchestratorMessageRow({ activity, conversationId, above, below }: { activity: ConversationActivity; conversationId: string } & Joins) {
	const styles = useThemedStyles(makeStyles);
	const { face } = useOrchestratorChat();
	const message = orchestratorMessageOf(activity);
	if (!message) return null;
	const text = orchestratorMessageText(message);
	return (
		<View style={[styles.row, above && styles.closeAbove, below && styles.closeBelow]} testID="orchestrator-message">
			{face ? <ReplyBubbles text={text} streaming={false} selectionSource={{ conversationId, messageId: activity.id, revision: activity.revision }} turnId={activity.turnId} above={above} below={below} /> : <View style={styles.plain}><ChatMarkdown text={text} /></View>}
			<QuickReplyStrip messageId={activity.id} />
		</View>
	);
}

/** How much of a message sent in Slack shows before "Show more". */
const SENT_TEXT_HEIGHT = 160;

/** A message the orchestrator sent in Slack, and where. */
export function SlackSentMarker({ sent }: { sent: SlackSent }) {
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button");
	const [expanded, setExpanded] = useState(false);
	const [height, setHeight] = useState(0);
	const long = height > SENT_TEXT_HEIGHT;
	return (
		<View style={styles.sent} testID="slack-sent">
			<Text style={styles.markerText}>{sent.to === "me" ? "Sent to you in Slack" : `Sent to ${sent.to} in Slack`}</Text>
			{sent.text ? (
				<View style={styles.sentText}>
					<View style={expanded ? undefined : styles.sentClip}>
						<View onLayout={(event) => setHeight(event.nativeEvent.layout.height)} style={styles.sentWhole}><ChatMarkdown text={sent.text} /></View>
					</View>
					{long ? <Pressable accessibilityRole="button" accessibilityState={{ expanded }} android_ripple={feedback.android_ripple} onPress={() => setExpanded(!expanded)} style={({ pressed }) => [styles.sentMore, pressed && feedback.pressed]}><Text style={styles.markerText}>{expanded ? "Show less" : "Show more"}</Text></Pressable> : null}
				</View>
			) : null}
		</View>
	);
}

/** The user asked for Slack before the orchestrator was there. Only the desktop app adds it. */
export function SlackNeededMarker() {
	const styles = useThemedStyles(makeStyles);
	return <View style={styles.sent} testID="slack-needed"><Text style={styles.markerText}>This orchestrator wasn't in Slack. Its owner can add it in the desktop app.</Text></View>;
}

/** Where the chat became an orchestrator's, or went back to its project's. */
export function OrchestratorEraMarker({ era }: { era: "v1" | "v2" }) {
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={styles.marker} testID="orchestrator-era-marker">
			<Text style={styles.markerText}>{era === "v2" ? "Became an orchestrator" : "Back to the project"}</Text>
		</View>
	);
}

function makeStyles(t: Theme) {
	return StyleSheet.create({
		row: { paddingTop: space.sm, paddingBottom: space.xs, alignItems: "flex-start" },
		closeAbove: { paddingTop: 0 },
		closeBelow: { paddingBottom: space.xxs },
		// Without its face it reads as the agent's reply does: on the page, not in a bubble.
		plain: { alignSelf: "stretch" },
		marker: { alignSelf: "center", marginVertical: space.sm, paddingHorizontal: space.sm, paddingVertical: space.xs, borderRadius: radius.pill, backgroundColor: t.bgSubtle },
		sent: { alignSelf: "stretch", marginVertical: space.sm, gap: space.xs },
		sentText: { borderLeftWidth: 2, borderLeftColor: t.borderStrong, paddingLeft: space.md },
		sentClip: { maxHeight: SENT_TEXT_HEIGHT, overflow: "hidden" },
		// Keeps its own height inside the clip, so that can be measured.
		sentWhole: { flexShrink: 0 },
		sentMore: { alignSelf: "flex-start", minHeight: touchTarget, justifyContent: "center" },
		markerText: { fontFamily: "DMSans_400Regular", color: t.textFaint, fontSize: type.footnote.fontSize },
	});
}
