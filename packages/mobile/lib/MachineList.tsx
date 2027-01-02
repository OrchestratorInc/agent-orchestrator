import { HStack, Image, List, Text, VStack } from "@expo/ui/swift-ui";
import {
	accessibilityElement,
	accessibilityHidden,
	deleteDisabled,
	environment,
	font,
	foregroundStyle,
	frame,
	lineLimit,
	listRowBackground,
	listStyle,
	scrollContentBackground,
	scrollIndicators,
	type ModifierConfig,
} from "@expo/ui/swift-ui/modifiers";
import { useCallback, useState } from "react";
import { moveItem } from "./machineOrder";
import { appFont } from "./swiftUIFont";
import { symbols } from "./symbols";
import { useTheme } from "./ThemeProvider";
import { rowIconWidth, space } from "./tokens";
import type { ListedMachine, MachineListProps } from "./useMachineList";

export function MachineList({ machines, onReorder, onForget }: MachineListProps) {
	const t = useTheme();
	// SwiftUI removes a deleted row before the confirmation is answered; a fresh list brings a kept one back.
	const [kept, setKept] = useState(0);
	const row = useCallback(({ item }: { item: ListedMachine }) => {
		const modifiers: ModifierConfig[] = [listRowBackground(t.bgElevated), deleteDisabled(!item.canForget), accessibilityElement("combine")];
		return (
			<HStack spacing={space.md} modifiers={modifiers}>
				<Image systemName={symbols[item.icon].ios} color={t.textSecondary} modifiers={[font({ textStyle: "body" }), frame({ width: rowIconWidth }), accessibilityHidden(true)]} />
				<VStack alignment="leading" spacing={space.hair}>
					<Text modifiers={[appFont("body"), foregroundStyle(t.textPrimary), lineLimit(1)]}>{item.name}</Text>
					<Text modifiers={[appFont("footnote"), foregroundStyle(item.offline ? t.red : t.textSecondary), lineLimit(1)]}>{item.status}</Text>
				</VStack>
			</HStack>
		);
	}, [t]);
	return (
		<List modifiers={[listStyle("insetGrouped"), scrollContentBackground("hidden"), scrollIndicators("hidden"), environment("editMode", "active")]}>
			<List.ForEach
				key={kept}
				data={machines}
				keyExtractor={(machine) => machine.id}
				recycling={false}
				onMove={([from], to) => {
					if (from === undefined) return;
					onReorder(moveItem(machines, from, to).map((machine) => machine.id));
				}}
				onDelete={([index]) => {
					const machine = index === undefined ? undefined : machines[index];
					if (machine) void onForget(machine).then((forgotten) => { if (!forgotten) setKept((count) => count + 1); });
				}}
			>
				{row}
			</List.ForEach>
		</List>
	);
}
