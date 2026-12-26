import { useMemo, type ReactNode } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import { replyBubbleParts } from "../../../shared/chat/reply-bubble-parts";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { radius, space } from "../tokens";
import { ChatMarkdown } from "./ChatMarkdown";
import type { ChatExcerpt } from "./types";

/** An image takes its bubble's width, so the bubble has to have one of its own. */
const HAS_IMAGE = /!\[[^\]]*\]\(/;

function useReplyBubbleWidth(): number {
	const { width } = useWindowDimensions();
	return Math.floor((width - 2 * space.xl) * 0.88);
}

/**
 * An orchestrator's reply as the desktop draws it: a few small bubbles rather
 * than one tall one, a table in a bubble of its own, and code as its card.
 */
export function ReplyBubbles({ text, streaming, selectionSource }: { text: string; streaming: boolean; selectionSource?: Omit<ChatExcerpt, "text"> }) {
	const styles = useThemedStyles(makeStyles);
	const width = useReplyBubbleWidth();
	const parts = useMemo(() => replyBubbleParts(text, streaming), [text, streaming]);
	if (!text.trim()) return null;
	const inBubble = (index: number) => parts[index]?.kind === "text" || parts[index]?.kind === "table";
	return (
		<View style={styles.parts}>
			{parts.map((part, index) => {
				const markdown = <ChatMarkdown text={part.text} streaming={streaming && index === parts.length - 1} continuousSelection fitsText selectionSource={selectionSource} />;
				if (!inBubble(index)) return <View key={part.start} style={{ width }}>{markdown}</View>;
				const fills = part.kind === "table" || HAS_IMAGE.test(part.text);
				return (
					<View key={part.start} testID="reply-bubble" style={[styles.bubble, fills ? { width, maxWidth: "100%" } : { maxWidth: width }, inBubble(index - 1) && styles.joinAbove, inBubble(index + 1) && styles.joinBelow]}>
						{markdown}
					</View>
				);
			})}
		</View>
	);
}

/** One bubble on the orchestrator's side, for what is not a plain reply. A list `fills` it: in a box as wide as its text, its lines wrap past the box. */
export function ReplyBubble({ children, fills = false, widest = Infinity }: { children: ReactNode; fills?: boolean; widest?: number }) {
	const styles = useThemedStyles(makeStyles);
	const width = Math.min(useReplyBubbleWidth(), widest);
	return <View style={[styles.bubble, fills ? { width, maxWidth: "100%" } : { maxWidth: width }]}>{children}</View>;
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		parts: { alignItems: "flex-start", gap: space.xxs },
		bubble: { alignSelf: "flex-start", backgroundColor: t.bgElevated, borderRadius: radius.xl, borderCurve: "continuous", paddingHorizontal: space.lg, paddingVertical: space.md },
		joinAbove: { borderTopLeftRadius: radius.xs },
		joinBelow: { borderBottomLeftRadius: radius.xs },
	});
