// An Orchestrator V2 orchestrator's message to the user (a tell or a digest),
// and the line where its chat became an orchestrator's or went back. See
// orchestratorChat.ts for which items reach the timeline.
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { radius, space, type } from "../tokens";
import { ChatMarkdown } from "./ChatMarkdown";
import { orchestratorMessageOf } from "./orchestratorChat";
import type { ConversationActivity } from "./types";
import { useOrchestratorChat } from "./orchestratorChatContext";

/** A tell or digest, drawn as the orchestrator's reply: its headline, then the rest behind "Show more". */
export function OrchestratorMessageRow({ activity }: { activity: ConversationActivity }) {
	const styles = useThemedStyles(makeStyles);
	const { tint } = useOrchestratorChat();
	const [open, setOpen] = useState(false);
	const message = orchestratorMessageOf(activity);
	if (!message) return null;
	const list = message.items.length > 0 ? message.items.map((line) => `- ${line.replace(/\n+/g, " ")}`).join("\n") : "";
	const body = [message.text, list].filter(Boolean).join("\n\n");
	return (
		<View style={styles.row} testID="orchestrator-message">
			<View style={[styles.bubble, tint ? [styles.tinted, { backgroundColor: tint }] : null]}>
				<ChatMarkdown text={body} />
				{message.detail ? (
					open ? <View style={styles.detail}><ChatMarkdown text={message.detail} /></View> : (
						<Pressable accessibilityRole="button" hitSlop={space.sm} onPress={() => setOpen(true)} style={styles.more}>
							<Text style={styles.moreText}>Show more</Text>
						</Pressable>
					)
				) : null}
			</View>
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
		// Without a tint the message reads as the agent's reply does: on the page, not in a bubble.
		bubble: { alignSelf: "stretch" },
		tinted: { alignSelf: "flex-start", maxWidth: "88%", borderRadius: radius.lg, borderBottomLeftRadius: radius.sm, paddingHorizontal: space.md, paddingVertical: space.sm },
		detail: { marginTop: space.sm },
		more: { alignSelf: "flex-start", marginTop: space.xs },
		moreText: { fontFamily: "DMSans_600SemiBold", fontWeight: "600", color: t.textSecondary, fontSize: type.footnote.fontSize },
		marker: { alignSelf: "center", marginVertical: space.sm, paddingHorizontal: space.sm, paddingVertical: space.xs, borderRadius: radius.pill, backgroundColor: t.bgSubtle },
		markerText: { fontFamily: "DMSans_400Regular", color: t.textFaint, fontSize: type.footnote.fontSize },
	});
}
