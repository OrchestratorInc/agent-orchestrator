import { StyleSheet, Text, View } from "react-native";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { space, type } from "../tokens";
import { Button, SheetScreen } from "../ui";
import { OrchestratorFace } from "./OrchestratorFace";

const SAMPLE_LOOKS = ["violet.listener", "teal.tuner", "orange.drummer"] as const;

export const ORCHESTRATOR_INTRO_POINTS = [
	{ title: "Chat with it", body: "Short replies in bubbles, with the steps behind them out of the way." },
	{ title: "It runs the work", body: "It starts workers for you and tells you when their PRs are ready." },
	{ title: "Pings only when needed", body: "A notification when it needs you, with its face on it." },
] as const;

/**
 * Shown once, the first time a machine that runs Orchestrator V2 is seen with
 * the experiment on: what changed about the orchestrators.
 */
export function OrchestratorIntroSheet({ onDone }: { onDone(): void }) {
	const styles = useThemedStyles(makeStyles);
	return (
		<SheetScreen>
			<View style={styles.faces} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
				{SAMPLE_LOOKS.map((look) => <OrchestratorFace key={look} look={look} size={56} />)}
			</View>
			<Text style={styles.title} accessibilityRole="header">Orchestrators are now bots</Text>
			<View style={styles.points}>
				{ORCHESTRATOR_INTRO_POINTS.map((point) => (
					<View key={point.title} style={styles.point} accessible>
						<Text style={styles.pointTitle}>{point.title}</Text>
						<Text style={styles.pointBody}>{point.body}</Text>
					</View>
				))}
			</View>
			<View style={styles.action} testID="orchestrator-intro-done">
				<Button title="Got it" onPress={onDone} />
			</View>
		</SheetScreen>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	faces: { flexDirection: "row", justifyContent: "center", gap: space.md, marginTop: space.md },
	title: { marginTop: space.lg, textAlign: "center", fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.title3.fontSize, lineHeight: type.title3.lineHeight },
	points: { marginTop: space.lg, gap: space.md },
	point: { gap: space.hair },
	pointTitle: { fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
	pointBody: { fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
	action: { marginTop: space.xl },
});
