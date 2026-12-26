import type { ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { OrchestratorFace } from "../orchestrator/OrchestratorFace";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { space, type } from "../tokens";
import { ReplyBubble } from "./ReplyBubbles";

const FACE = 20;

/** What an orchestrator said in a chat that is not its own: a bubble under its face and name, which open its chat. `plain` leaves out the bubble and face. */
export function OrchestratorBubble({ look, name, note, urgent = false, plain = false, onOpen, testID, children }: { look: string; name: string; note?: string; urgent?: boolean; plain?: boolean; onOpen?(): void; testID: string; children: ReactNode }) {
	const styles = useThemedStyles(makeStyles);
	const content = (
		<>
			<Pressable accessibilityRole="button" accessibilityLabel={`Open the chat with ${name}`} disabled={!onOpen} hitSlop={space.sm} onPress={onOpen} style={styles.header}>
				{plain ? null : <OrchestratorFace look={look} size={FACE} />}
				<Text numberOfLines={1} style={styles.name}>{name}</Text>
				{note ? <Text style={[styles.note, urgent && styles.urgent]}>{note}</Text> : null}
			</Pressable>
			{children}
		</>
	);
	return (
		<View style={styles.row} testID={testID}>
			{plain ? <View style={styles.plain}>{content}</View> : <ReplyBubble>{content}</ReplyBubble>}
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	row: { paddingTop: space.sm, paddingBottom: space.xs, alignItems: "flex-start" },
	plain: { alignSelf: "stretch" },
	header: { flexDirection: "row", alignItems: "center", gap: space.sm, marginBottom: space.xs },
	name: { flexShrink: 1, fontFamily: "DMSans_600SemiBold", fontWeight: "600", color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
	note: { fontFamily: type.footnote.fontFamily, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	urgent: { color: t.amber },
});
