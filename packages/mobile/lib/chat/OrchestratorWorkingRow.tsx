import { StyleSheet, View } from "react-native";
import { WorkingOrchestratorFace } from "../orchestrator/WorkingOrchestratorFace";
import { useScreenActive } from "../screenActivity";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { space, type } from "../tokens";
import { useForeground } from "../useForeground";
import { useOrchestratorChat } from "./orchestratorChatContext";
import { ShimmerText } from "./ShimmerText";

const FACE = 28;

/**
 * The live edge of an orchestrator's turn: its face, moving while it works, and
 * what it is doing in a few plain words. One line for the whole turn, so new
 * words replace the old ones without moving the chat.
 */
export function OrchestratorWorkingRow({ text, resting: atRest = false }: { text: string; resting?: boolean }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const { face, resting: machineAway = false } = useOrchestratorChat();
	const resting = atRest || machineAway;
	const seen = useScreenActive();
	const foreground = useForeground();
	return (
		<View testID="orchestrator-working" accessible accessibilityLiveRegion="polite" accessibilityLabel={text} style={styles.row}>
			{face ? <WorkingOrchestratorFace look={face.look} character={face.character} size={FACE} working={seen && foreground && !resting} /> : null}
			<ShimmerText text={text} style={styles.text} color={t.textTertiary} highlight={t.textPrimary} active={!resting} />
		</View>
	);
}

const makeStyles = (_t: Theme) =>
	StyleSheet.create({
		row: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 40, paddingTop: space.xs },
		text: { fontFamily: "DMSans_400Regular", fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
	});
