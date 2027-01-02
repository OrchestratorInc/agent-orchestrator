import { useMemo, type ReactNode } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import { replyBubbleParts } from "../../../shared/chat/reply-bubble-parts";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { radius, space } from "../tokens";
import { ChatMarkdown } from "./ChatMarkdown";
import { MessageBubble } from "./MessageBubble";
import type { Joins } from "./bubbleRuns";
import type { MessageTarget } from "./messageReactions";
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
export function ReplyBubbles({ text, streaming, selectionSource, turnId, above, below }: { text: string; streaming: boolean; /** The finished message, which can be reacted to and answered. */ selectionSource?: Omit<ChatExcerpt, "text">; turnId?: string } & Joins) {
	const styles = useThemedStyles(makeStyles);
	const width = useReplyBubbleWidth();
	const parts = useMemo(() => replyBubbleParts(text, streaming), [text, streaming]);
	if (!text.trim()) return null;
	const wholeText = !streaming && parts.length > 1 ? text : undefined;
	const inBubble = (index: number) => index < 0 ? above === "bubble" : index >= parts.length ? below === "bubble" : parts[index].kind === "text" || parts[index].kind === "table";
	return (
		<View style={styles.parts}>
			{parts.map((part, index) => {
				const markdown = <ChatMarkdown text={part.text} streaming={streaming && index === parts.length - 1} continuousSelection fitsText />;
				const target = selectionSource && { ...selectionSource, role: "assistant" as const, turnId, text: part.text, start: part.start };
				if (!inBubble(index)) return <MessageBubble key={part.start} target={target} copyText={part.text} wholeText={wholeText} swipes={false} size={{ width }}>{markdown}</MessageBubble>;
				const fills = part.kind === "table" || HAS_IMAGE.test(part.text);
				return (
					<MessageBubble key={part.start} testID="reply-bubble" target={target} copyText={part.text} wholeText={wholeText} swipes={part.kind !== "table"} size={fills ? { width, maxWidth: "100%" } : { maxWidth: width }} bubble={[styles.surface, inBubble(index - 1) && styles.joinAbove, inBubble(index + 1) && styles.joinBelow]}>
						{markdown}
					</MessageBubble>
				);
			})}
		</View>
	);
}

/** One bubble on the orchestrator's side, for what is not a plain reply. A list `fills` it: in a box as wide as its text, its lines wrap past the box. */
export function ReplyBubble({ children, fills = false, widest = Infinity, target, copyText, above, below }: { children: ReactNode; fills?: boolean; widest?: number; /** The message it says, which can be reacted to, answered and copied. */ target?: MessageTarget; copyText?: string } & Joins) {
	const styles = useThemedStyles(makeStyles);
	const width = Math.min(useReplyBubbleWidth(), widest);
	const size = fills ? { width, maxWidth: "100%" as const } : { maxWidth: width };
	const surface = [styles.surface, above === "bubble" && styles.joinAbove, below === "bubble" && styles.joinBelow];
	if (target) return <MessageBubble target={target} copyText={copyText ?? target.text} size={size} bubble={surface}>{children}</MessageBubble>;
	return <View style={[surface, styles.place, size]}>{children}</View>;
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		parts: { alignItems: "flex-start", gap: space.xxs },
		place: { alignSelf: "flex-start" },
		surface: { backgroundColor: t.bgElevated, borderRadius: radius.xl, borderCurve: "continuous", paddingHorizontal: space.lg, paddingVertical: space.md },
		joinAbove: { borderTopLeftRadius: radius.xs },
		joinBelow: { borderBottomLeftRadius: radius.xs },
	});
