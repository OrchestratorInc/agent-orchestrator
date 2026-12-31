import { Pressable, StyleSheet, Text, View } from "react-native";
import { OrchestratorFace } from "../orchestrator/OrchestratorFace";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { space, type } from "../tokens";
import type { BotReply } from "./botMentions";
import { ChatMarkdown, useOpenChatLink } from "./ChatMarkdown";
import { useOrchestratorChat } from "./orchestratorChatContext";
import { OrchestratorBubble } from "./OrchestratorBubble";
import { formatReplyTime } from "./replyTime";
import { ShimmerText } from "./ShimmerText";

const FACE = 20;

const failedLine = ({ name, reason, private: hidden }: BotReply) =>
	hidden ? `${name} answered in its own chat, which not everyone here can open` : reason === "not_delivered" ? `Not delivered to ${name}` : reason === "unconfirmed" ? `${name} may not have got this` : `${name} didn't answer`;

/** An orchestrator mentioned in this chat: what it said in a bubble under its name and face, or one line when nothing came. */
export function BotReplyRow({ reply, createdAt }: { reply: BotReply; createdAt: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const open = useOpenChatLink();
	const { lookOf, hidesWakes, v2 } = useOrchestratorChat();
	const plain = Boolean(hidesWakes) && !v2;
	const look = lookOf?.(reply.projectId) ?? "";
	const openChat = () => open(`ao://sessions/${encodeURIComponent(reply.projectId)}/${encodeURIComponent(reply.sessionId)}`);
	if (reply.status === "failed" || reply.private) {
		const action = reply.reason ? "Check chat" : "Open chat";
		return (
			<View style={styles.failed} testID="bot-reply-failed">
				{plain ? null : <OrchestratorFace look={look} size={FACE} />}
				<Text style={styles.failedText}>{failedLine(reply)}</Text>
				{reply.sessionId ? <Pressable accessibilityRole="button" accessibilityLabel={`${action} with ${reply.name}`} hitSlop={space.md} onPress={openChat}>
					<Text style={styles.action}>{action}</Text>
				</Pressable> : null}
			</View>
		);
	}
	const working = reply.status === "working";
	const needsInput = reply.status === "needs_input";
	return (
		<OrchestratorBubble testID="bot-reply" plain={plain} look={look} name={reply.name} note={needsInput ? "Needs your answer" : working ? undefined : formatReplyTime(createdAt)} urgent={needsInput} onOpen={openChat}>
			{working
				? <ShimmerText text="Working on it…" style={styles.working} color={t.textTertiary} highlight={t.textPrimary} active />
				: <ChatMarkdown text={reply.text} fitsText />}
		</OrchestratorBubble>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	working: { fontFamily: "DMSans_400Regular", fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
	failed: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "center", gap: space.sm, paddingVertical: space.md },
	failedText: { flexShrink: 1, fontFamily: type.footnote.fontFamily, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	action: { fontFamily: "DMSans_600SemiBold", fontWeight: "600", color: t.textPrimary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
});
