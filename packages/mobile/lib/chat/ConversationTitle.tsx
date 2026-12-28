import { Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { agentLabel } from "../../../product-ui/src/agents";
import { AgentLogo } from "../AgentLogo";
import { OrchestratorFace } from "../orchestrator/OrchestratorFace";
import { WorkingOrchestratorFace } from "../orchestrator/WorkingOrchestratorFace";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { fontScaleCap, space, type } from "../tokens";

/**
 * What the bar leaves the title between its back button and actions menu: two
 * 44pt glass buttons, their 16pt margins and the gaps beside them. Another
 * button in the bar has to come out of this, or the title runs under it.
 */
const BAR_CHROME = 180;
const MAX_TITLE_WIDTH = 260;
const DOT = 7;
/** A V2 orchestrator's face: as tall as the title's two lines, so it reads as the chat's avatar. */
const FACE = 36;

/** The agent's state in a word: the dot shows it, screen readers hear this. */
export function conversationStateLabel(state: string): string {
	switch (state) {
		case "busy": return "Working";
		case "ready": return "Ready";
		case "stopped": return "Stopped";
		case "connecting": return "Connecting";
		case "recovering": return "Reconnecting";
		case "hibernated": return "Hibernated";
		default: return state ? state[0].toUpperCase() + state.slice(1) : state;
	}
}

/**
 * What screen readers hear for the header: the title, the project line, the
 * agent by name (the logo inside is not announced, and an unknown harness's
 * logo is only an initial) and the state the dot shows.
 */
export function conversationTitleAccessibilityLabel(title: string, subtitle: string, harness?: string | null, state?: string): string {
	return [title, subtitle, harness ? agentLabel(harness) : undefined, state ? conversationStateLabel(state) : undefined].filter(Boolean).join(", ");
}

export function ConversationTitle({
	title,
	subtitle,
	harness,
	state,
	away = false,
	face,
	working = false,
	owner,
}: {
	title: string;
	subtitle: string;
	harness?: string | null;
	state?: string;
	/** Its machine isn't answering: the state is only the last one heard, so its dot is quiet. */
	away?: boolean;
	/** A V2 orchestrator's look token: its face leads instead of the agent's logo. */
	face?: string;
	/** That orchestrator is at work, not waiting on the reader, and its chat is on screen: the face moves. */
	working?: boolean;
	/** The V2 orchestrator that started this worker: named under the title, which then opens its chat. */
	owner?: { name: string; look: string; onOpen(): void };
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	// Sized to the window, not fixed: a set width wider than the space between
	// the bar's buttons ran the title under the actions menu.
	const { width: windowWidth } = useWindowDimensions();
	const maxWidth = Math.min(MAX_TITLE_WIDTH, windowWidth - BAR_CHROME);
	const stateColor = away ? t.textFaint : state === "busy" ? t.orange : state === "ready" ? t.green : state === "stopped" ? t.red : t.amber;
	const stateLabel = state ? conversationStateLabel(state) : undefined;

	const shownSubtitle = owner ? `by ${owner.name}` : subtitle;
	const label = conversationTitleAccessibilityLabel(title, shownSubtitle, harness, away ? undefined : state);
	// The lead mark and the two lines, as the bar's direct children either way.
	const body = [
		face ? <WorkingOrchestratorFace key="mark" look={face} size={FACE} working={working} /> : <AgentLogo key="mark" harness={harness} size={22} />,
		<View key="copy" style={styles.copy}>
			{/* Capped: past them the title grew out of the bar into the status bar. */}
			<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.title} style={styles.title}>{title}</Text>
			{/* Always laid out, a line tall: a row that appeared with the first
			    state or project shifted the title up. */}
			<View style={styles.subtitleRow}>
				{stateLabel ? <View style={[styles.dot, { backgroundColor: stateColor }]} /> : null}
				{owner ? <OrchestratorFace look={owner.look} size={12} /> : null}
				{shownSubtitle ? <Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.subtitle}>{shownSubtitle}</Text> : null}
			</View>
		</View>,
	];
	if (owner) {
		return (
			<Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityHint={`Opens ${owner.name}`} onPress={owner.onOpen} style={({ pressed }) => [styles.header, { maxWidth }, pressed && styles.pressed]}>
				{body}
			</Pressable>
		);
	}
	return (
		<View accessible accessibilityRole="header" accessibilityLabel={label} style={[styles.header, { maxWidth }]}>
			{body}
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	header: { flexDirection: "row", alignItems: "center", gap: space.sm },
	pressed: { opacity: 0.6 },
	copy: { minWidth: 0, flexShrink: 1, alignItems: "flex-start", justifyContent: "center" },
	title: { fontFamily: "DMSans_600SemiBold", maxWidth: "100%", color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight, fontWeight: "600" },
	subtitleRow: { maxWidth: "100%", minHeight: type.footnote.lineHeight, flexDirection: "row", alignItems: "center", gap: space.xs },
	subtitle: { fontFamily: "DMSans_400Regular", flexShrink: 1, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	// A squircle, not a circle: a softened square with the continuous corner curve.
	dot: { flexShrink: 0, width: DOT, height: DOT, borderRadius: DOT * 0.32, borderCurve: "continuous" },
});
