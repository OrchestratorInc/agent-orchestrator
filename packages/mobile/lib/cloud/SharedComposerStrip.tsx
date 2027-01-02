import { Image } from "expo-image";
import { Fragment, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { PASTED_MARK } from "../../../shared/chat/shared-draft";
import { AppSymbol } from "../AppSymbol";
import { rowDividerWidth } from "../divider";
import { Feather } from "../icons";
import { usePressFeedback } from "../pressFeedback";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { iconSize, radius, space, touchTarget, type } from "../tokens";
import { personInitials, SOMEONE } from "./sessionPeople";
import { presenceLabel, sharedStripShows, type SharedPerson } from "./sharedPeople";
import { ShareMenu } from "./ShareMenu";
import type { CloudSessionDraft } from "./types";
import type { SharedComposer } from "./useSharedComposer";

const CIRCLES_SHOWN = 3;
const CIRCLE = 24;
const MINE = "me";

/**
 * The strip above the composer of a session people write in together, as the
 * desktop's SharedComposerStrip: who is here or typing, whose draft to look
 * at, whether others may read this person's own, and requests to write.
 */
export function SharedComposerStrip({ together, canWrite, waitingFor, settingsError }: {
	together: SharedComposer;
	canWrite: boolean;
	/** Who may answer what the agent is asking, when this person may not. */
	waitingFor?: string;
	settingsError?: string;
}) {
	const styles = useThemedStyles(makeStyles);
	const { collaboration, people, decidingId, decide } = together;
	const error = together.error ?? settingsError;
	if (!collaboration || (!sharedStripShows({ people, collaboration, canWrite, waitingFor }) && !error)) return null;
	return (
		<View style={styles.card} testID="shared-composer-strip">
			{collaboration.writeRequests?.map((request) => {
				const name = request.requestedBy.name || SOMEONE;
				const busy = Boolean(decidingId);
				return (
					<View key={request.id} style={[styles.row, styles.ruled]}>
						<Text numberOfLines={2} accessibilityLiveRegion="polite" style={[styles.text, styles.grow]}>{`${name} asks to write`}</Text>
						<StripButton title="Decline" label={`Decline ${name}`} disabled={busy} onPress={() => decide(request, "decline")} />
						<StripButton title="Allow" label={`Allow ${name} to write in this session`} strong disabled={busy} onPress={() => decide(request, "approve")} />
					</View>
				);
			})}
			{waitingFor ? <Text accessibilityLiveRegion="polite" style={[styles.line, styles.quiet]}>{`Waiting for ${waitingFor}`}</Text> : null}
			{people.length > 0 || !canWrite ? (
				<View style={styles.row}>
					<Presence people={people} canWrite={canWrite} />
					{canWrite ? <WriterControls together={together} /> : <AskToWrite together={together} />}
				</View>
			) : null}
			{canWrite && offersVisibility(together) ? (
				<Text style={[styles.line, styles.hint]}>{together.draft.hidden ? "If you show your draft, short pasted text can be seen too" : "Short pasted text can be seen too"}</Text>
			) : null}
			{error ? <Text accessibilityRole="alert" style={[styles.line, styles.error]}>{error}</Text> : null}
		</View>
	);
}

function Presence({ people, canWrite }: { people: readonly SharedPerson[]; canWrite: boolean }) {
	const styles = useThemedStyles(makeStyles);
	const typing = people.filter((person) => person.typing);
	const shown = typing.length > 0 ? typing : people;
	if (!shown.length) return <Text numberOfLines={2} style={[styles.text, styles.quiet, styles.grow]}>{canWrite ? "" : "You can only watch"}</Text>;
	return (
		<View accessible accessibilityLiveRegion="polite" accessibilityLabel={presenceLabel(people)} style={styles.presence}>
			<View style={styles.circles}>
				{shown.slice(0, CIRCLES_SHOWN).map((person, index) => <PersonCircle key={person.userId} person={person} overlap={index > 0} />)}
			</View>
			<Text numberOfLines={1} style={[styles.text, styles.shrink, typing.length === 0 && styles.quiet]}>
				{shown.length > CIRCLES_SHOWN ? `+${shown.length - CIRCLES_SHOWN} ` : ""}{shown.length === 1 ? "is" : "are"} {typing.length > 0 ? "typing" : "here"}
			</Text>
		</View>
	);
}

function PersonCircle({ person, overlap = false }: { person: SharedPerson; overlap?: boolean }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const [broken, setBroken] = useState(false);
	return (
		<View style={[styles.circle, { backgroundColor: person.color ?? t.textTertiary }, overlap && styles.overlap]}>
			<Text allowFontScaling={false} style={styles.initials}>{personInitials(person.name)}</Text>
			{person.avatarUrl && !broken ? <Image source={{ uri: person.avatarUrl }} contentFit="cover" cachePolicy="memory" style={styles.photo} onError={() => setBroken(true)} /> : null}
		</View>
	);
}

/** Whether the switch shows, with the line that says what showing a draft can give away. */
function offersVisibility({ people, draft, lookingAt }: SharedComposer): boolean {
	return draft.writing && !lookingAt && people.some((person) => person.canWrite);
}

function WriterControls({ together }: { together: SharedComposer }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const { people, draft, lookingAt, lookAt } = together;
	const writers = people.filter((person) => person.canWrite || person.userId === lookingAt?.userId).sort((left, right) => left.name.localeCompare(right.name));
	if (!writers.length) return null;
	return (
		<>
			{offersVisibility(together) ? <StripButton title={draft.hidden ? "Only you" : "Visible to others"} label={draft.hidden ? "Only you can read your draft. Show it to others" : "Others can read your draft. Keep it to yourself"} icon={draft.hidden ? undefined : "eye"} onPress={() => draft.setHidden(!draft.hidden)} /> : null}
			<ShareMenu
				label={lookingAt?.name ?? "You"}
				accessibilityLabel={`Whose draft to show: ${lookingAt?.name ?? "yours"}`}
				groups={[{ items: [
					{ id: MINE, title: "You", checked: !lookingAt },
					...writers.map((person) => ({ id: person.userId, title: person.typing ? `${person.name} · typing` : person.name, checked: person.userId === lookingAt?.userId })),
				] }]}
				onSelect={(id) => lookAt(id === MINE ? undefined : id)}
				testID="shared-draft-picker"
			>
				<View style={styles.picker}>
					<Text numberOfLines={1} style={[styles.actionText, styles.pickerName]}>{lookingAt?.name ?? "You"}</Text>
					<AppSymbol name="chevronUpDown" size={iconSize.xs} color={t.textTertiary} />
				</View>
			</ShareMenu>
		</>
	);
}

function AskToWrite({ together }: { together: SharedComposer }) {
	const styles = useThemedStyles(makeStyles);
	const request = together.collaboration?.writeRequest;
	if (request?.status === "pending") return <Text style={[styles.text, styles.quiet, styles.end]}>Asked the owner</Text>;
	if (request?.status === "declined" && request.canAskAgainAt && Date.parse(request.canAskAgainAt) > Date.now()) {
		const from = new Date(request.canAskAgainAt);
		const time = from.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
		const day = from.toDateString() === new Date().toDateString() ? "" : "tomorrow ";
		return <Text style={[styles.text, styles.quiet, styles.end]}>{`Declined. Ask again ${day}at ${time}`}</Text>;
	}
	return <StripButton title="Ask to write" strong disabled={together.asking} onPress={together.askToWrite} />;
}

function StripButton({ title, label = title, icon, strong = false, disabled = false, onPress }: { title: string; label?: string; icon?: "eye"; strong?: boolean; disabled?: boolean; onPress(): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("icon");
	return (
		<Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} android_ripple={feedback.android_ripple} style={({ pressed }) => [styles.action, pressed && feedback.pressed, disabled && styles.disabled]}>
			{icon ? <Feather name={icon} size={iconSize.xs} color={t.textTertiary} /> : null}
			<Text style={[styles.actionText, !strong && styles.quiet]}>{title}</Text>
		</Pressable>
	);
}

/** Someone's draft in place of this person's field, read only, with that person's caret. */
export function SharedDraftReader({ person, draft, onBack }: { person: SharedPerson; draft: CloudSessionDraft | undefined; onBack(): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const color = person.color ?? t.textTertiary;
	const keptPrivate = draft?.hidden || person.draft === "hidden";
	const at = draft ? Math.min(Math.max(draft.cursor, 0), draft.text.length) : 0;
	return (
		<View style={styles.card} testID="shared-draft">
			<ScrollView accessibilityLabel={`${person.name}'s draft`} style={styles.draftScroll} contentContainerStyle={styles.draft}>
				{draft?.text && !keptPrivate ? (
					<Text style={styles.draftText}>
						<WithPastes text={draft.text.slice(0, at)} />
						<Text style={{ color }}>|</Text>
						<WithPastes text={draft.text.slice(at)} />
					</Text>
				) : <Text style={[styles.draftText, styles.quiet]}>{!draft ? "" : keptPrivate ? `${person.name} keeps this draft to themselves` : `${person.name} isn't writing right now`}</Text>}
			</ScrollView>
			<View style={styles.row}>
				<Text numberOfLines={1} style={[styles.text, styles.quiet, styles.grow]}>{`${person.name}'s draft, read only`}</Text>
				<StripButton title="Back to mine" strong onPress={onBack} />
			</View>
		</View>
	);
}

function WithPastes({ text }: { text: string }) {
	const styles = useThemedStyles(makeStyles);
	return text.split(PASTED_MARK).map((part, index) => (
		<Fragment key={index}>
			{index > 0 ? <Text style={styles.pasted}>{" Pasted text "}</Text> : null}
			{part}
		</Fragment>
	));
}

const makeStyles = (t: Theme) => StyleSheet.create({
	card: { overflow: "hidden", backgroundColor: t.bgElevated, borderWidth: rowDividerWidth, borderColor: t.borderDefault, borderRadius: radius.lg, borderCurve: "continuous" },
	row: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.xxs, paddingLeft: space.md, paddingRight: space.xxs },
	ruled: { borderBottomWidth: rowDividerWidth, borderBottomColor: t.borderSubtle },
	line: { paddingHorizontal: space.md, paddingVertical: space.sm, fontFamily: "DMSans_400Regular", fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	hint: { paddingTop: 0, color: t.textTertiary },
	grow: { flex: 1 },
	shrink: { flexShrink: 1 },
	end: { flexShrink: 1, paddingHorizontal: space.sm, textAlign: "right" },
	text: { fontFamily: "DMSans_400Regular", fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, color: t.textPrimary },
	quiet: { color: t.textTertiary },
	error: { color: t.red },
	presence: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.xs },
	circles: { flexDirection: "row" },
	circle: { width: CIRCLE, height: CIRCLE, borderRadius: CIRCLE / 2, alignItems: "center", justifyContent: "center" },
	overlap: { marginLeft: -space.xs, borderWidth: 1, borderColor: t.bgElevated },
	photo: { position: "absolute", left: 2, top: 2, right: 2, bottom: 2, borderRadius: CIRCLE / 2 },
	initials: { fontFamily: "DMSans_600SemiBold", fontWeight: "600", fontSize: 10, color: "#ffffff" },
	picker: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.xxs, paddingHorizontal: space.sm },
	pickerName: { maxWidth: 110 },
	action: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.xxs, paddingHorizontal: space.sm, borderRadius: radius.md },
	actionText: { fontFamily: "DMSans_600SemiBold", fontWeight: "600", color: t.textPrimary, fontSize: type.footnote.fontSize },
	disabled: { opacity: 0.5 },
	draftScroll: { maxHeight: 160 },
	draft: { paddingHorizontal: space.md, paddingTop: space.md, paddingBottom: space.xs },
	draftText: { fontFamily: "DMSans_400Regular", color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
	pasted: { color: t.textTertiary, backgroundColor: t.bgSubtle, fontSize: type.footnote.fontSize },
});
