import { startTransition, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text } from "react-native";
import { AppSymbol } from "./AppSymbol";
import { FreshnessDot } from "./FreshnessDot";
import { freshnessAccessibilityLabel, freshnessTone } from "./machineFreshness";
import { haptics } from "./haptics";
import { useTheme } from "./ThemeProvider";
import { font, gutter, space } from "./tokens";
import { ALL_WORKER_ENVIRONMENTS, workerEnvironmentOptions } from "./worker-controls";
import type { WorkerEnvironmentFilterProps } from "./worker-environment-filter.types";

export type { WorkerEnvironmentFilterProps } from "./worker-environment-filter.types";

/** Material's filter-chip glyph size. */
const CHIP_ICON_SIZE = 18;
const CHIP_HEIGHT = 32;
const CHIP_CORNER = 8;
const CHIP_TARGET_PAD = 8;
const CHIP_HIT_SLOP = { top: CHIP_TARGET_PAD, bottom: CHIP_TARGET_PAD };
const EDIT_ACTIONS = [{ name: "longpress", label: "Edit machines" }];

export function WorkerEnvironmentFilter({ environments, selectedEnvironmentId, onSelectEnvironment, onEditMachines }: WorkerEnvironmentFilterProps) {
	const t = useTheme();
	// The tapped chip is checked at once, ahead of the board it asks for: the
	// board below is rebuilt for the new machine, which on a phone took seconds,
	// and the check waited for all of it. Kept only until the board first moves;
	// from then on the board says what is chosen, even if it moves back to
	// where the tap started (the tapped machine went away, say).
	const [tapped, setTapped] = useState<string>();
	const [boardSeen, setBoardSeen] = useState(selectedEnvironmentId);
	const boardMoved = boardSeen !== selectedEnvironmentId;
	if (boardMoved) {
		setBoardSeen(selectedEnvironmentId);
		setTapped(undefined);
	}
	const chosenId = !boardMoved && tapped !== undefined ? tapped : selectedEnvironmentId;
	const select = (environmentId: string) => {
		if (environmentId === chosenId) return;
		haptics.select();
		setTapped(environmentId);
		startTransition(() => onSelectEnvironment(environmentId));
	};
	const edit = () => {
		haptics.press();
		onEditMachines();
	};
	return (
		<ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.strip} contentContainerStyle={styles.content} testID="worker-environment-strip">
			{workerEnvironmentOptions(environments).map((environment) => {
				const all = environment.id === ALL_WORKER_ENVIRONMENTS;
				const selected = environment.id === chosenId;
				const tone = freshnessTone(environment.freshness);
				const borderWidth = selected ? 0 : 1;
				const ink = selected ? t.accent : t.textSecondary;
				return (
					<Pressable
						key={environment.id}
						accessibilityRole="checkbox"
						accessibilityState={{ checked: selected }}
						accessibilityLabel={tone ? `${environment.label}, ${freshnessAccessibilityLabel(environment.freshness)}` : environment.label}
						accessibilityActions={EDIT_ACTIONS}
						onAccessibilityAction={edit}
						onPress={() => select(selected && !all ? ALL_WORKER_ENVIRONMENTS : environment.id)}
						onLongPress={edit}
						android_ripple={{ foreground: true }}
						hitSlop={CHIP_HIT_SLOP}
						style={[styles.chip, {
							backgroundColor: selected ? t.accentTint : "transparent",
							borderColor: t.borderDefault,
							borderWidth,
							paddingStart: (selected ? space.sm : space.lg) - borderWidth,
							paddingEnd: (tone ? space.md : space.lg) - borderWidth,
						}]}
						testID={`worker-environment-chip-${environment.id}`}
					>
						{selected ? <AppSymbol name="checkmark" size={CHIP_ICON_SIZE} color={ink} /> : null}
						<Text numberOfLines={1} style={[styles.label, { color: ink }]}>{environment.label}</Text>
						<FreshnessDot tone={tone} testID={`worker-environment-freshness-${environment.id}`} />
					</Pressable>
				);
			})}
		</ScrollView>
	);
}

const styles = StyleSheet.create({
	strip: { flexGrow: 0 },
	content: { paddingHorizontal: gutter, paddingVertical: CHIP_TARGET_PAD, gap: space.sm, alignItems: "center" },
	chip: { minHeight: CHIP_HEIGHT, borderRadius: CHIP_CORNER, overflow: "hidden", flexDirection: "row", alignItems: "center", gap: space.sm },
	label: { fontFamily: font.medium, fontSize: 14, lineHeight: 20, includeFontPadding: false },
});
