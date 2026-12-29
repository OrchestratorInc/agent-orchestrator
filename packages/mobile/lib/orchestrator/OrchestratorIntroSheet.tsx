import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { space, type } from "../tokens";
import { Button, SheetScreen } from "../ui";
import { OrchestratorFace } from "./OrchestratorFace";

const SAMPLE_LOOKS = ["violet.listener", "teal.tuner", "orange.drummer"] as const;

/**
 * Asks before Orchestrator V2 turns on: offered once by itself
 * (useOrchestratorIntro), and again each time the Settings switch is turned on.
 * Closing it any other way is Not now.
 */
export function OrchestratorIntroSheet({ onTurnOn, onNotNow }: { onTurnOn(): Promise<void>; onNotNow(): void }) {
	const styles = useThemedStyles(makeStyles);
	const [saving, setSaving] = useState(false);
	const [failed, setFailed] = useState(false);
	const turnOn = async () => {
		setSaving(true);
		setFailed(false);
		try {
			await onTurnOn();
		} catch {
			setFailed(true);
		} finally {
			setSaving(false);
		}
	};
	return (
		<SheetScreen>
			<View style={styles.faces} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
				{SAMPLE_LOOKS.map((look) => <OrchestratorFace key={look} look={look} size={56} />)}
			</View>
			<Text style={styles.title} accessibilityRole="header">Try Orchestrator V2</Text>
			<Text style={styles.body}>Message an orchestrator like a teammate. It starts workers in your repos, runs routines on a schedule, watches PRs, and tells you when it needs you. You can switch back anytime in Settings.</Text>
			<Text style={styles.body}>This only changes what this phone shows. Your computers and Cloud projects keep their own setting, and their orchestrators show this way once V2 is on there.</Text>
			{failed ? <Text style={styles.error} accessibilityRole="alert">Couldn’t turn on Orchestrator V2. Try again.</Text> : null}
			<View style={styles.actions}>
				<Button title="Turn on V2" loading={saving} onPress={() => void turnOn()} />
				<Button title="Not now" variant="secondary" disabled={saving} onPress={onNotNow} />
			</View>
		</SheetScreen>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	faces: { flexDirection: "row", justifyContent: "center", gap: space.md, marginTop: space.md },
	title: { marginTop: space.lg, textAlign: "center", fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.title3.fontSize, lineHeight: type.title3.lineHeight },
	body: { marginTop: space.md, fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
	error: { marginTop: space.md, fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
	actions: { marginTop: space.xl, gap: space.sm },
});
