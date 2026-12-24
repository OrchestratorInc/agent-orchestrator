import { Pressable, StyleSheet, Text, View } from "react-native";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { radius, space, type } from "../tokens";
import { OrchestratorFace } from "./OrchestratorFace";

/**
 * New task on a V2 machine: whether the text goes to the project's
 * orchestrator, which decides who does the work, or starts a worker directly.
 */
export function AskTargetSwitch({ name, look, asking, onChange, disabled }: {
	name: string;
	look: string;
	asking: boolean;
	onChange(asking: boolean): void;
	disabled?: boolean;
}) {
	const styles = useThemedStyles(makeStyles);
	return (
		<View testID="ask-target-switch" accessibilityRole="radiogroup" style={styles.row}>
			<Pressable
				testID="ask-target-orchestrator"
				accessibilityRole="radio"
				accessibilityState={{ checked: asking, disabled }}
				disabled={disabled}
				onPress={() => onChange(true)}
				style={[styles.chip, asking && styles.chipOn]}
			>
				<OrchestratorFace look={look} size={16} />
				<Text style={[styles.label, asking && styles.labelOn]} numberOfLines={1}>{`Ask ${name}`}</Text>
			</Pressable>
			<Pressable
				testID="ask-target-worker"
				accessibilityRole="radio"
				accessibilityState={{ checked: !asking, disabled }}
				disabled={disabled}
				onPress={() => onChange(false)}
				style={[styles.chip, !asking && styles.chipOn]}
			>
				<Text style={[styles.label, !asking && styles.labelOn]} numberOfLines={1}>Start a worker</Text>
			</Pressable>
		</View>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		row: { flexDirection: "row", gap: space.xs, paddingBottom: space.xs },
		chip: { flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 1, minHeight: 32, paddingHorizontal: space.md, borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderDefault },
		chipOn: { backgroundColor: t.bgElevated, borderColor: t.borderStrong },
		label: { fontFamily: "DMSans_500Medium", color: t.textSecondary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight, flexShrink: 1 },
		labelOn: { color: t.textPrimary },
	});
