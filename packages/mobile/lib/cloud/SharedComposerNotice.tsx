import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { AppSymbol } from "../AppSymbol";
import { rowDividerWidth } from "../divider";
import { usePressFeedback } from "../pressFeedback";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { iconSize, radius, space, touchTarget, type } from "../tokens";
import { SOMEONE, sharedNoticeModel } from "./sessionPeople";
import type { CloudSessionLive } from "./types";
import type { ComposerLeaseState } from "./useComposerLease";

const ACTION_TITLES = { requestTurn: "Request turn", leaveLine: "Leave line", takeOver: "Take over" } as const;
/** The notice's line when the owner's settings didn't reach the session and the lease has nothing to say. */
export const SETTINGS_NOT_SHARED = "Couldn't share settings";

/**
 * The strip above a shared Cloud session's composer, as the desktop's
 * SharedComposerNotice: who else is here, who is writing to the agent, the
 * reader's place in line with the actions that change it, and the holder's
 * draft as they type it. Nothing shows while nobody else has the session open,
 * unless the owner's settings didn't reach it: an owner changes the model
 * without typing, when the lease has nothing to say.
 */
export function SharedComposerNotice({ live, lease, me, settingsError }: {
	live: CloudSessionLive; lease: ComposerLeaseState; me: string;
	/** Why the owner's model and settings haven't reached everyone else yet. */
	settingsError?: string;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const model = sharedNoticeModel(live, lease, me);
	if (!model && !settingsError) return null;
	const actions = { requestTurn: lease.requestTurn, leaveLine: lease.leaveLine, takeOver: lease.takeOver };
	return (
		<View style={styles.card} testID="shared-composer-notice">
			<View accessibilityRole="text" accessibilityLiveRegion="polite" style={styles.row}>
				<AppSymbol name="shared" size={iconSize.sm} color={t.textTertiary} />
				<Text numberOfLines={2} style={styles.text}>
					<Text style={styles.status}>{model?.status ?? SETTINGS_NOT_SHARED}</Text>
					{model?.detail ? <Text style={styles.detail}> · {model.detail}</Text> : null}
					{lease.error || settingsError ? <Text style={styles.error}> · {lease.error || settingsError}</Text> : null}
				</Text>
				{(model?.actions ?? []).map((action) => <NoticeAction key={action} title={ACTION_TITLES[action]} onPress={actions[action]} />)}
			</View>
			{lease.remoteDraft ? <RemoteDraft text={lease.remoteDraft.text} cursor={lease.remoteDraft.cursor} name={lease.remoteDraft.holder.name || SOMEONE} /> : null}
		</View>
	);
}

function NoticeAction({ title, onPress }: { title: string; onPress(): void }) {
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("icon");
	return (
		<Pressable accessibilityRole="button" accessibilityLabel={title} onPress={onPress} android_ripple={feedback.android_ripple} style={({ pressed }) => [styles.action, pressed && feedback.pressed]}>
			<Text style={styles.actionText}>{title}</Text>
		</Pressable>
	);
}

/**
 * The lease holder's draft as they type it, read-only, with their caret and
 * name where they are typing, the way a document editor shows a collaborator.
 */
export function RemoteDraft({ text, cursor, name }: { text: string; cursor: number; name: string }) {
	const styles = useThemedStyles(makeStyles);
	const at = Math.min(Math.max(cursor, 0), text.length);
	return (
		<ScrollView accessibilityLabel={`${name}'s draft`} style={styles.draftScroll} contentContainerStyle={styles.draft} testID="remote-draft">
			<Text style={styles.draftText}>
				{text.slice(0, at)}
				<Text style={styles.caretName}>{` ${name} `}</Text>
				<Text style={styles.caret}>|</Text>
				{text.slice(at)}
			</Text>
		</ScrollView>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	card: { overflow: "hidden", backgroundColor: t.bgElevated, borderWidth: rowDividerWidth, borderColor: t.borderDefault, borderRadius: radius.lg, borderCurve: "continuous" },
	row: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.md, paddingRight: space.xxs },
	text: { flex: 1, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	status: { fontFamily: "DMSans_500Medium", fontWeight: "500", color: t.textPrimary },
	detail: { fontFamily: "DMSans_400Regular", color: t.textTertiary },
	error: { fontFamily: "DMSans_400Regular", color: t.red },
	action: { minHeight: touchTarget, justifyContent: "center", paddingHorizontal: space.sm, borderRadius: radius.md },
	actionText: { fontFamily: "DMSans_600SemiBold", fontWeight: "600", color: t.textPrimary, fontSize: type.footnote.fontSize },
	draftScroll: { maxHeight: 120, borderTopWidth: rowDividerWidth, borderTopColor: t.borderSubtle },
	draft: { paddingHorizontal: space.md, paddingVertical: space.sm },
	draftText: { fontFamily: "DMSans_400Regular", color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
	caretName: { fontFamily: "DMSans_600SemiBold", fontWeight: "600", fontSize: type.caption2.fontSize, color: t.bgBase, backgroundColor: t.textPrimary },
	caret: { fontFamily: "DMSans_600SemiBold", fontWeight: "600", color: t.textPrimary },
});
