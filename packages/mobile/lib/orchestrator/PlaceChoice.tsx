import { MenuView, type MenuAction, type NativeActionEvent } from "@expo/ui/community/menu";
import { StyleSheet, Text, View } from "react-native";
import { AppSymbol } from "../AppSymbol";
import { haptics } from "../haptics";
import { SegmentedControl } from "../segmented-control";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles, useThemeState } from "../ThemeProvider";
import { iconSize, space, touchTarget, type } from "../tokens";

export type MachineChoice = { id: string; label: string; connected: boolean };

/** Where its agents work: one of your machines or Cloud, with the machine picked under it when there are several, as desktop's PlaceCards. */
export function PlaceChoice({ cloud, machines, machineId, disabled = false, onCloud, onMachine }: {
	cloud: boolean;
	machines: readonly MachineChoice[];
	machineId?: string;
	disabled?: boolean;
	onCloud(cloud: boolean): void;
	onMachine(id: string): void;
}) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const styles = useThemedStyles(makeStyles);
	const machine = machines.find((item) => item.id === machineId);
	const picked = (
		<View accessible accessibilityRole={disabled ? undefined : "button"} accessibilityLabel={`Machine, ${machine?.label ?? ""}`} style={styles.picked}>
			<Text style={styles.machineName} numberOfLines={1}>{machine?.label}</Text>
			{disabled ? null : <AppSymbol name="chevronDown" size={iconSize.xs} color={t.textTertiary} />}
		</View>
	);
	const actions: MenuAction[] = machines.map((item) => ({ id: item.id, title: item.label, state: item.id === machineId ? "on" : "off", attributes: { disabled: !item.connected } }));
	return (
		<View style={styles.choice}>
			<SegmentedControl
				options={[{ value: "machines", label: machines.length > 1 ? "On your machines" : "On your computer" }, { value: "cloud", label: "Cloud" }]}
				value={cloud ? "cloud" : "machines"}
				onChange={(place) => onCloud(place === "cloud")}
				label="Where its agents work"
				testID="new-orchestrator-place"
				width="100%"
				disabled={disabled}
			/>
			{cloud || machines.length < 2 ? null : (
				<View style={styles.machine}>
					<Text style={styles.machineTitle}>Machine</Text>
					{disabled ? picked : (
						<MenuView
							colorScheme={scheme}
							actions={actions}
							onPressAction={(event: NativeActionEvent) => {
								const id = event.nativeEvent.event;
								if (id === machineId) return;
								haptics.select();
								onMachine(id);
							}}
							testID="new-orchestrator-machine"
						>
							{picked}
						</MenuView>
					)}
				</View>
			)}
		</View>
	);
}

// In points: Android sizes a menu's trigger to its content.
const MACHINE_NAME_MAX = 220;

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		choice: { gap: space.sm },
		machine: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md, paddingHorizontal: space.xs },
		picked: { flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: touchTarget },
		machineTitle: { fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		machineName: { maxWidth: MACHINE_NAME_MAX, fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
	});
