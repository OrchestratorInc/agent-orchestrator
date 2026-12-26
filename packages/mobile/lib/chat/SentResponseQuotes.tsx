import { useContext } from "react";
import { Text, View } from "react-native";
import { rowDividerWidth } from "../divider";
import { useTheme } from "../ThemeProvider";
import { prose, space, type } from "../tokens";
import { MessageActionsContext } from "./messageActions";
import { sourceOfReply } from "./messageFinder";
import { replyOf } from "./messageReactions";
import { ReplyPreview } from "./ReplyPreview";
import type { ConversationContentSummary } from "./types";

/** Desktop uses an annotation chip; mobile keeps the referenced text readable. */
export function SentResponseQuotes({ content, onTint }: { content?: readonly ConversationContentSummary[]; onTint?: boolean }) {
	const t = useTheme();
	const finder = useContext(MessageActionsContext)?.finder;
	const reply = replyOf(content);
	const source = reply && sourceOfReply(reply);
	if (reply?.text) return <View style={{ marginBottom: space.sm }}><ReplyPreview id={reply.annotationId} text={reply.text} onTint={onTint} onPress={finder && source ? () => finder.show?.(source) : undefined} /></View>;
	const excerpts = content?.filter((item) => item.type === "excerpt" && item.text) ?? [];
	if (!excerpts.length) return null;
	return <View style={{ gap: space.md, marginBottom: space.md, paddingBottom: space.md, borderBottomWidth: rowDividerWidth, borderBottomColor: t.borderSubtle }}>
		{excerpts.map((excerpt, index) => <View key={index} style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
			<Text accessible={false} accessibilityElementsHidden importantForAccessibility="no" style={{ ...type.title2, lineHeight: prose.lineHeight, color: t.textTertiary }}>“</Text>
			<Text selectable accessibilityLabel={`Selected response: ${excerpt.text}`} style={{ ...prose, flex: 1, minWidth: 0, color: t.textSecondary }}>{excerpt.text}</Text>
		</View>)}
	</View>;
}
