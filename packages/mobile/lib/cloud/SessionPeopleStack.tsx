import { Image } from "expo-image";
import { useState } from "react";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { useTheme } from "../ThemeProvider";
import { orderSessionPeople, personInitials, personName, personStateLabel, SESSION_PEOPLE_SHOWN, sessionPeopleLabel, type SessionPerson } from "./sessionPeople";
import { font } from "../tokens";

const RING = 2;
const OVERLAP = 6;
const DEFAULT_SIZE = 22;

/** How wide the circles draw for this many people: what a header leaves them. */
export function sessionPeopleStackWidth(count: number, size = DEFAULT_SIZE): number {
	const circles = Math.min(count, SESSION_PEOPLE_SHOWN + 1);
	const outer = size + RING * 2;
	return circles * outer - Math.max(0, circles - 1) * OVERLAP;
}

/**
 * The people in a shared Cloud session as overlapping circles, at most two
 * then "+N", whoever is writing to the agent ringed in the working color, as
 * the desktop's SessionPeopleStack draws them. A tap lists everyone and what
 * they are doing (the desktop's hover card).
 */
/** Lists everyone in the session and what they are doing (the desktop's hover card). */
export function showSessionPeople(list: readonly SessionPerson[], me: string | undefined): void {
	Alert.alert("People in this session", orderSessionPeople(list).map((person) => `${personName(person, me)} · ${personStateLabel(person.state)}`).join("\n"));
}

export function SessionPeopleStack({ people, list = people, me, size = DEFAULT_SIZE, ringColor, interactive = true }: {
	/** Who the circles show. */
	people: readonly SessionPerson[];
	/** Who the list names; the circles' people by default. */
	list?: readonly SessionPerson[];
	me?: string;
	size?: number;
	/** The ring between overlapping circles, matched to the surface behind them. */
	ringColor?: string;
	/** Off inside a control that lists the people itself (the composer's chip). */
	interactive?: boolean;
}) {
	const t = useTheme();
	const ordered = orderSessionPeople(people);
	const shown = ordered.slice(0, SESSION_PEOPLE_SHOWN);
	const more = ordered.length - shown.length;
	const listed = orderSessionPeople(list);
	const label = sessionPeopleLabel(listed, me);
	const outer = size + RING * 2;
	const ring = ringColor ?? t.bgBase;
	const width = sessionPeopleStackWidth(ordered.length, size);
	const circles = (
		<>
			{shown.map((person, index) => (
				<View
					key={person.userId}
					style={[styles.circle, { width: outer, height: outer, borderRadius: outer / 2, borderWidth: RING, borderColor: person.state === "working" ? t.blue : ring, backgroundColor: t.bgElevated }, index > 0 && { marginLeft: -OVERLAP }]}
				>
					<PersonFace person={person} size={size} />
				</View>
			))}
			{more > 0 ? (
				<View style={[styles.circle, { width: outer, height: outer, borderRadius: outer / 2, borderWidth: RING, borderColor: ring, backgroundColor: t.bgElevated, marginLeft: -OVERLAP }]}>
					<Text allowFontScaling={false} style={[styles.initials, { color: t.textSecondary, fontSize: Math.round(size * 0.42) }]}>+{more}</Text>
				</View>
			) : null}
		</>
	);
	if (!interactive) return <View style={[styles.row, { width, height: outer }]} testID="session-people">{circles}</View>;
	return (
		<Pressable accessibilityRole="button" accessibilityLabel={label} onPress={() => showSessionPeople(listed, me)} hitSlop={8} style={[styles.row, { width, height: outer }]} testID="session-people">
			{circles}
		</Pressable>
	);
}

/** The sign-in photo, with initials under it for when it is absent or cannot load. */
function PersonFace({ person, size }: { person: SessionPerson; size: number }) {
	const t = useTheme();
	const [broken, setBroken] = useState(false);
	const shape = { width: size, height: size, borderRadius: size / 2 };
	return (
		<View style={[shape, styles.face]}>
			<Text allowFontScaling={false} style={[styles.initials, { color: t.textSecondary, fontSize: Math.round(size * 0.42) }]}>{personInitials(person.name)}</Text>
			{person.avatarUrl && !broken ? <Image source={{ uri: person.avatarUrl }} contentFit="cover" cachePolicy="memory" recyclingKey={person.avatarUrl} style={[StyleSheet.absoluteFill, shape]} onError={() => setBroken(true)} /> : null}
		</View>
	);
}

const styles = StyleSheet.create({
	row: { flexDirection: "row", alignItems: "center" },
	circle: { alignItems: "center", justifyContent: "center", overflow: "hidden" },
	face: { alignItems: "center", justifyContent: "center", overflow: "hidden" },
	initials: { fontFamily: font.semibold, fontWeight: "600" },
});
