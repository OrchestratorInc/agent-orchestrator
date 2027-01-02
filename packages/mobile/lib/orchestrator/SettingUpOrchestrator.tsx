import { StyleSheet, Text, View } from "react-native";
import type { BotCharacter } from "../../../shared/orchestrator/bot-look";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { gutter, space, type } from "../tokens";
import { WorkingOrchestratorFace } from "./WorkingOrchestratorFace";

/** A new orchestrator in the middle of its page, from its creation until its hello. */
export function SettingUpOrchestrator({ name, look, character, status }: { name: string; look: string; character?: BotCharacter; status?: string }) {
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={styles.center} accessibilityLiveRegion="polite">
			<WorkingOrchestratorFace look={look} character={character} size={128} working />
			<Text style={styles.heading}>{status ?? `Setting up ${name}…`}</Text>
		</View>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		center: { flex: 1, alignItems: "center", justifyContent: "center", gap: space.lg, padding: gutter },
		heading: { fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.title3.fontSize, lineHeight: type.title3.lineHeight, fontWeight: "600", textAlign: "center" },
	});
