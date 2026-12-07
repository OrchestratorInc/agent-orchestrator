import type { ReactNode } from "react";
import { useState } from "react";
import { Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { accountInitials } from "../AccountAvatar";
import { AppSymbol } from "../AppSymbol";
import { Spinner } from "../Spinner";
import { textSelectionColors } from "../textSelection";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { font, radius, space, touchTarget, type } from "../tokens";
import { SHARE_COPY, TEAM_COPY } from "./shareCopy";
import type { ShareOption } from "./sharePeople";

// The rows, cards and people field the Share page and the New team page share.

const AVATAR = 32;
const makeStyles = (t: Theme) => makeShareStyles(t);

/** The people field: what's typed asks Cloud who matches. */
export function PeopleSearchField({ value, onChange, placeholder, loading, autoFocus = false, editable = true, testID }: {
	value: string;
	onChange: (text: string) => void;
	placeholder: string;
	loading: boolean;
	autoFocus?: boolean;
	/** False while what was picked is on its way to Cloud. */
	editable?: boolean;
	testID?: string;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={styles.field}>
			<AppSymbol name="search" size={16} color={t.textTertiary} />
			<TextInput
				value={value}
				onChangeText={onChange}
				placeholder={placeholder}
				placeholderTextColor={t.textFaint}
				accessibilityLabel={placeholder}
				{...textSelectionColors(t)}
				autoCapitalize="none"
				autoCorrect={false}
				spellCheck={false}
				autoFocus={autoFocus}
				editable={editable}
				keyboardType="email-address"
				returnKeyType="done"
				style={styles.input}
				testID={testID}
			/>
			{loading ? <Spinner size="small" /> : null}
		</View>
	);
}

/** The last suggestion under the people field: make a team of the people picked. */
export function NewTeamRow({ first, onPress, testID = "share-new-team" }: { first: boolean; onPress: () => void; testID?: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	return (
		<Pressable
			accessibilityRole="button"
			onPress={onPress}
			style={({ pressed }) => [styles.row, !first && styles.divided, pressed && styles.pressed]}
			testID={testID}
		>
			<View style={styles.teamTile}><AppSymbol name="add" size={16} color={t.textSecondary} /></View>
			<View style={styles.rowText}>
				<Text style={[styles.rowTitle, styles.quiet]} numberOfLines={1}>{TEAM_COPY.newTeam}</Text>
			</View>
		</Pressable>
	);
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={styles.section}>
			<Text accessibilityRole="header" style={styles.sectionTitle}>{title}</Text>
			{children}
		</View>
	);
}

export function Card({ children }: { children: ReactNode }) {
	const styles = useThemedStyles(makeStyles);
	return <View style={styles.card}>{children}</View>;
}

export function Row({ leading, title, subtitle, detail, trailing, first = false, dimmed = false, testID }: {
	leading?: ReactNode;
	title: string;
	subtitle?: string;
	/** Said after the subtitle and never shortened: only the subtitle (an email) gives way. */
	detail?: string;
	trailing?: ReactNode;
	first?: boolean;
	dimmed?: boolean;
	testID?: string;
}) {
	const styles = useThemedStyles(makeStyles);
	// The width the subtitle line gets, which changes with the trailing control as well as the window.
	const [room, setRoom] = useState(0);
	const fitted = Boolean(subtitle && detail) && Platform.OS === "android";
	return (
		<View style={[styles.row, !first && styles.divided, dimmed && styles.dimmed]} testID={testID}>
			{leading}
			<View style={styles.rowText}>
				<Text style={styles.rowTitle} numberOfLines={1}>{title}</Text>
				{subtitle || detail ? (
					<View style={styles.subtitleLine} onLayout={fitted ? (event) => setRoom(Math.round(event.nativeEvent.layout.width)) : undefined}>
						{subtitle ? <ShrinkingSubtitle text={subtitle} fitted={fitted} room={room} /> : null}
						{detail ? <Text style={styles.rowSubtitle} numberOfLines={1}>{subtitle ? ` · ${detail}` : detail}</Text> : null}
					</View>
				) : null}
			</View>
			{trailing}
		</View>
	);
}

/**
 * A subtitle that gives way to the detail after it. Android shortens a line a
 * whole character at a time and adds "…", but the text keeps all the width it
 * was given, so the unused part showed as a gap before the detail; narrowing
 * the text only made Android shorten it again. There, with `fitted`, it draws
 * the shortened line it measured as plain text, which fits without a second
 * "…" and takes only its own width. A new text, or a new width for the line
 * (a window resize, or a shorter or longer control beside the row), starts over.
 */
function ShrinkingSubtitle({ text, fitted, room }: { text: string; fitted: boolean; room: number }) {
	const styles = useThemedStyles(makeStyles);
	const [cut, setCut] = useState<{ text: string; room: number; shown: string }>();
	const measure = fitted;
	const shown = measure && cut?.text === text && cut.room === room ? cut.shown : text;
	return (
		<Text
			style={[styles.rowSubtitle, styles.shrink]}
			numberOfLines={1}
			accessibilityLabel={shown === text ? undefined : text}
			onTextLayout={measure ? (event) => {
				// Android pads a shortened line with zero-width characters.
				const drawn = event.nativeEvent.lines[0]?.text.replace(/[\u200B\uFEFF]/g, "");
				if (!drawn || drawn === shown) return;
				// The shortened text no longer fits: measure the whole text again.
				if (shown !== text) setCut(undefined);
				else if (drawn.endsWith("…")) setCut({ text, room, shown: drawn });
			} : undefined}
		>
			{shown}
		</Text>
	);
}

/** A person's initials on a disc a step above the card, as the desktop's people list draws them. */
export function PersonAvatar({ account }: { account: { name?: string; email: string } }) {
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={styles.avatar} accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
			<Text allowFontScaling={false} style={styles.initials}>{accountInitials(account)}</Text>
		</View>
	);
}

export function TeamTile() {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	return <View style={styles.teamTile}><AppSymbol name="shared" size={16} color={t.textSecondary} /></View>;
}

export function OptionRow({ option, first, onPress, listedLabel = SHARE_COPY.alreadyHere }: {
	option: ShareOption;
	first: boolean;
	onPress: () => void;
	/** What a pick already listed says: "Already has access" on the Share page, "In the team" on a team's. */
	listedLabel?: string;
}) {
	const styles = useThemedStyles(makeStyles);
	const blocked = option.blocked === "you" ? SHARE_COPY.you.replace(/[()]/g, "")
		: option.blocked === "workspace" ? SHARE_COPY.workspaceMember
			: option.blocked === "listed" ? listedLabel
				: undefined;
	const recipient = option.recipient;
	const title = option.blocked === undefined && recipient.kind === "person" && !recipient.name && option.subtitle === undefined ? SHARE_COPY.addEmail(option.title) : option.title;
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityState={{ disabled: Boolean(option.blocked) }}
			disabled={Boolean(option.blocked)}
			onPress={onPress}
			style={({ pressed }) => [styles.row, !first && styles.divided, pressed && styles.pressed, option.blocked ? styles.dimmed : null]}
			testID={`share-option-${option.key}`}
		>
			{recipient.kind === "team" ? <TeamTile /> : <PersonAvatar account={{ name: recipient.name, email: recipient.email }} />}
			<View style={styles.rowText}>
				<Text style={styles.rowTitle} numberOfLines={1}>{title}</Text>
				{blocked || option.subtitle ? <Text style={styles.rowSubtitle} numberOfLines={1}>{blocked ?? option.subtitle}</Text> : null}
			</View>
		</Pressable>
	);
}

export const makeShareStyles = (t: Theme) => StyleSheet.create({
	screen: { flex: 1, backgroundColor: t.bgBase },
	center: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: t.bgBase },
	content: { padding: space.lg, gap: space.md, paddingBottom: space.huge },
	field: {
		flexDirection: "row",
		alignItems: "center",
		gap: space.sm,
		minHeight: touchTarget,
		paddingHorizontal: space.md,
		borderRadius: radius.md,
		borderCurve: "continuous",
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: t.borderDefault,
		backgroundColor: t.bgElevated,
	},
	input: { flex: 1, minHeight: touchTarget, color: t.textPrimary, fontFamily: font.regular, fontSize: type.body.fontSize },
	section: { gap: space.xs, marginTop: space.sm },
	sectionTitle: { ...type.footnote, color: t.textSecondary, paddingHorizontal: space.xxs },
	card: { borderRadius: radius.md, borderCurve: "continuous", backgroundColor: t.bgSurface, overflow: "hidden" },
	row: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 56, paddingLeft: space.md, paddingRight: space.sm, paddingVertical: space.xs },
	divided: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: t.borderDefault },
	pressed: { backgroundColor: t.bgElevated },
	dimmed: { opacity: 0.55 },
	rowText: { flex: 1, minWidth: 0 },
	rowTitle: { ...type.callout, color: t.textPrimary },
	rowSubtitle: { ...type.footnote, color: t.textSecondary },
	value: { ...type.subheadline, color: t.textTertiary, paddingHorizontal: space.xs },
	avatar: { width: AVATAR, height: AVATAR, borderRadius: AVATAR / 2, backgroundColor: t.bgElevated, alignItems: "center", justifyContent: "center" },
	initials: { fontFamily: font.semibold, fontSize: 13, color: t.textSecondary },
	subtitleLine: { flexDirection: "row", minWidth: 0 },
	shrink: { flexShrink: 1 },
	teamTile: { width: AVATAR, height: AVATAR, borderRadius: radius.sm, borderCurve: "continuous", backgroundColor: t.bgElevated, alignItems: "center", justifyContent: "center" },
	remove: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
	stagedFooter: { gap: space.sm, padding: space.md, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: t.borderDefault, alignItems: "flex-start" },
	actions: { flexDirection: "row", gap: space.sm, alignSelf: "flex-end" },
	general: { flexDirection: "row", alignItems: "flex-start", gap: space.md, padding: space.md },
	busy: { opacity: 0.7 },
	generalIcon: { width: AVATAR, height: AVATAR, borderRadius: AVATAR / 2, backgroundColor: t.bgElevated, alignItems: "center", justifyContent: "center", marginTop: space.xs },
	generalBody: { flex: 1, minWidth: 0, gap: space.xxs },
	generalTop: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginLeft: -space.xs },
	footnote: { ...type.footnote, color: t.textSecondary },
	meta: { ...type.footnote, color: t.textTertiary },
	error: { ...type.footnote, color: t.red },
	/** Lines outside a card line up with the section titles. */
	inset: { paddingHorizontal: space.xxs },
	shareButton: { alignSelf: "stretch" },
	more: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
	quiet: { color: t.textSecondary },
});
