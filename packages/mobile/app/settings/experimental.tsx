import { StyleSheet, View } from "react-native";
import { experimentsAvailable, setExperiment, setExperimentsEnabled, useExperimentsState } from "../../lib/experiments/store";
import { haptics } from "../../lib/haptics";
import { SettingsForm, SettingsSection, SettingsToggleRow } from "../../lib/SettingsForm";
import { trackExperimentToggled } from "../../lib/telemetry/runtime";
import { useTheme } from "../../lib/ThemeProvider";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

/**
 * Features that are not finished yet. Everyone can open this page; nothing
 * here runs until the master switch is on and then the experiment's own
 * switch, and both start off. The master switch lists the experiments this
 * phone can run, and turning it off stops them all while keeping each one's
 * switch for next time.
 */
export default function ExperimentalScreen() {
	const t = useTheme();
	const { enabled, chosen } = useExperimentsState();
	const experiments = experimentsAvailable();

	return (
		<View style={[styles.screen, { backgroundColor: t.bgBase }]}>
			<SettingsForm testID="settings-experimental-list">
				<SettingsSection footer={enabled && experiments.length === 0 ? "No experiments right now." : undefined}>
					<SettingsToggleRow
						icon="experimental"
						label="Experimental features"
						value={enabled}
						onValueChange={(next) => {
							haptics.select();
							setExperimentsEnabled(next);
							trackExperimentToggled({ enabled: next });
						}}
						testID="settings-experimental-master"
					/>
				</SettingsSection>
				{enabled ? experiments.map((experiment) => (
					<SettingsSection key={experiment.id} footer={experiment.description}>
						<SettingsToggleRow
							icon="experimental"
							label={experiment.title}
							value={chosen[experiment.id] === true}
							onValueChange={(next) => {
								haptics.select();
								setExperiment(experiment.id, next);
								trackExperimentToggled({ experiment: experiment.id, enabled: next });
							}}
							testID={`settings-experiment-${experiment.id}`}
						/>
					</SettingsSection>
				)) : null}
			</SettingsForm>
		</View>
	);
}

const styles = StyleSheet.create({
	screen: { flex: 1 },
});
