import { MenuView, type MenuAction, type NativeActionEvent } from "@expo/ui/community/menu";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { AppSymbol } from "../AppSymbol";
import { haptics } from "../haptics";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles, useThemeState } from "../ThemeProvider";
import { fontScaleCap, iconSize, radius, space, touchTarget, type } from "../tokens";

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
	const segment = (value: boolean, icon: "laptop" | "cloud", label: string) => {
		const on = value === cloud;
		return (
			<Pressable
				testID={`new-orchestrator-place-${value ? "cloud" : "machines"}`}
				accessibilityRole="radio"
				accessibilityLabel={label}
				accessibilityState={{ checked: on, disabled }}
				disabled={disabled}
				onPress={() => {
					if (on) return;
					haptics.select();
					onCloud(value);
				}}
				style={[styles.segment, on && styles.segmentOn, disabled && !on && styles.dim]}
			>
				<AppSymbol name={icon} size={iconSize.sm} color={on ? t.textPrimary : t.textSecondary} />
				<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={[styles.label, on && styles.labelOn]} numberOfLines={1}>{label}</Text>
			</Pressable>
		);
	};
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
			<View testID="new-orchestrator-places" accessibilityRole="radiogroup" style={styles.track}>
				{segment(false, "laptop", machines.length > 1 ? "On your machines" : "On your computer")}
				{segment(true, "cloud", "Cloud")}
			</View>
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
		track: { flexDirection: "row", gap: space.xxs, padding: space.xxs, borderRadius: radius.md, backgroundColor: t.bgSurface },
		segment: { flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.xs, minHeight: touchTarget, paddingHorizontal: space.sm, borderRadius: radius.md - space.xxs },
		segmentOn: { backgroundColor: t.bgElevated },
		dim: { opacity: 0.45 },
		label: { flexShrink: 1, fontFamily: "DMSans_500Medium", color: t.textSecondary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
		labelOn: { color: t.textPrimary },
		machine: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md, paddingHorizontal: space.xs },
		picked: { flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: touchTarget },
		machineTitle: { fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		machineName: { maxWidth: MACHINE_NAME_MAX, fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
	});
