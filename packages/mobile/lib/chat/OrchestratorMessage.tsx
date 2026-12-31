// An Orchestrator V2 orchestrator's message to the user (a tell or a digest),
// and the line where its chat became an orchestrator's or went back. See
// orchestratorChat.ts for which items reach the timeline.
import { StyleSheet, Text, View } from "react-native";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { radius, space, type } from "../tokens";
import { ChatMarkdown } from "./ChatMarkdown";
import type { Joins } from "./bubbleRuns";
import { orchestratorMessageOf, orchestratorMessageText } from "./orchestratorChat";
import { useOrchestratorChat } from "./orchestratorChatContext";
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
		</View>
	);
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
		markerText: { fontFamily: "DMSans_400Regular", color: t.textFaint, fontSize: type.footnote.fontSize },
	});
}
