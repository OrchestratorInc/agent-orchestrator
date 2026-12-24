import { Pressable, StyleSheet, Text, View } from "react-native";
import { OrchestratorFace } from "../orchestrator/OrchestratorFace";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { space, type } from "../tokens";
import type { BotReply } from "./botMentions";
import { ChatMarkdown, useOpenChatLink } from "./ChatMarkdown";
import { useOrchestratorChat } from "./orchestratorChatContext";
import { ReplyBubble } from "./ReplyBubbles";
import { formatReplyTime } from "./replyTime";
import { ShimmerText } from "./ShimmerText";

const FACE = 20;

const failedLine = ({ name, reason }: BotReply) =>
	reason === "not_delivered" ? `Not delivered to ${name}` : reason === "unconfirmed" ? `${name} may not have got this` : `${name} didn't answer`;

/** An orchestrator mentioned in this chat: what it said in a bubble under its name and face, or one line when nothing came. */
export function BotReplyRow({ reply, createdAt }: { reply: BotReply; createdAt: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const open = useOpenChatLink();
	const { lookOf } = useOrchestratorChat();
	const face = <OrchestratorFace look={lookOf?.(reply.projectId) ?? ""} size={FACE} />;
	const openChat = () => open(`ao://sessions/${encodeURIComponent(reply.projectId)}/${encodeURIComponent(reply.sessionId)}`);
	if (reply.status === "failed") {
		const action = reply.reason ? "Check chat" : "Open chat";
		return (
			<View style={styles.failed} testID="bot-reply-failed">
				{face}
				<Text style={styles.failedText}>{failedLine(reply)}</Text>
				<Pressable accessibilityRole="button" accessibilityLabel={`${action} with ${reply.name}`} hitSlop={space.md} onPress={openChat}>
					<Text style={styles.action}>{action}</Text>
				</Pressable>
			</View>
		);
	}
	const working = reply.status === "working";
	const time = formatReplyTime(createdAt);
	return (
		<View style={styles.row} testID="bot-reply">
			<ReplyBubble>
				<Pressable accessibilityRole="button" accessibilityLabel={`Open the chat with ${reply.name}`} hitSlop={space.sm} onPress={openChat} style={styles.header}>
					{face}
					<Text numberOfLines={1} style={styles.name}>{reply.name}</Text>
					{reply.status === "needs_input" ? <Text style={styles.needsInput}>Needs your answer</Text> : working ? null : <Text style={styles.time}>{time}</Text>}
				</Pressable>
				{working
					? <ShimmerText text="Working on it…" style={styles.working} color={t.textTertiary} highlight={t.textPrimary} active />
					: <ChatMarkdown text={reply.text} fitsText />}
			</ReplyBubble>
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	row: { paddingTop: space.sm, paddingBottom: space.xs, alignItems: "flex-start" },
	header: { flexDirection: "row", alignItems: "center", gap: space.sm, marginBottom: space.xs },
	name: { flexShrink: 1, fontFamily: "DMSans_600SemiBold", fontWeight: "600", color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
	time: { fontFamily: type.footnote.fontFamily, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	needsInput: { fontFamily: type.footnote.fontFamily, color: t.amber, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	working: { fontFamily: "DMSans_400Regular", fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
	failed: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "center", gap: space.sm, paddingVertical: space.md },
	failedText: { flexShrink: 1, fontFamily: type.footnote.fontFamily, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	action: { fontFamily: "DMSans_600SemiBold", fontWeight: "600", color: t.textPrimary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
});
