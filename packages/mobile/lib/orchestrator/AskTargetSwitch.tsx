import { StyleSheet, View } from "react-native";
import { SegmentedControl } from "../segmented-control";
import { space } from "../tokens";

/**
 * New task on a V2 machine: whether the text goes to the project's
 * orchestrator, which decides who does the work, or starts a worker directly.
 */
export function AskTargetSwitch({ name, asking, onChange, disabled }: {
	name: string;
	asking: boolean;
	onChange(asking: boolean): void;
	disabled?: boolean;
}) {
	return (
		<View style={styles.row}>
			<SegmentedControl
				options={[{ value: "orchestrator", label: `Ask ${name}` }, { value: "worker", label: "Start a worker" }]}
				value={asking ? "orchestrator" : "worker"}
				onChange={(target) => onChange(target === "orchestrator")}
				label="Who takes the task"
				testID="ask-target"
				width="100%"
				disabled={disabled}
			/>
		</View>
	);
}

const styles = StyleSheet.create({ row: { paddingBottom: space.sm } });
