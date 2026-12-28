import { MenuView, type MenuAction, type NativeActionEvent } from "@expo/ui/community/menu";
import { Pressable } from "react-native";
import { usePressFeedback } from "./pressFeedback";
import { useTheme, useThemeState } from "./ThemeProvider";
import { workerActionDrawable } from "./worker-action-drawables";
import { workerAccessibilityActions, workerActionNamed, workerMenuSections, type WorkerAction, type WorkerActionId } from "./worker-action-model";
import type { WorkerRowContextMenuProps } from "./worker-row-interaction.types";

// The web build. MenuView draws the trigger there but fires no actions, so the
// row's menu is iOS's and Android's; this keeps the row itself working.
export function WorkerRowContextMenu({
	children,
	onPress,
	actions,
	menuNote,
	onAction,
	accessibilityLabel,
	accessibilityHint,
	style,
}: WorkerRowContextMenuProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const feedback = usePressFeedback("row");

	const item = (action: WorkerAction): MenuAction => {
		const color = action.disabled ? t.textFaint : action.destructive ? t.red : undefined;
		return {
			id: action.id,
			title: action.title,
			image: workerActionDrawable(action.id),
			imageColor: color ?? t.textSecondary,
			titleColor: color ?? t.textPrimary,
			attributes: action.destructive || action.disabled ? { destructive: action.destructive, disabled: action.disabled } : undefined,
		};
	};
	const sections = workerMenuSections(actions, menuNote);
	const menuActions: MenuAction[] = [
		...sections.actions.map(item),
		// Compose draws no section titles, so the note is the section's first row.
		...(sections.machine ? [{ id: "machine", title: sections.machine.title, displayInline: true, subactions: [
			{ id: "machine-note", title: sections.machine.title, titleColor: t.textTertiary, attributes: { disabled: true } },
			...sections.machine.actions.map(item),
		] }] : []),
	];

	const chooseAction = (event: NativeActionEvent) => {
		onAction(event.nativeEvent.event as WorkerActionId);
	};

	return (
		<MenuView
			colorScheme={scheme}
			actions={menuActions}
			shouldOpenOnLongPress
			onPressAction={chooseAction}
			testID="worker-row-menu"
		>
			<Pressable
				accessibilityRole="button"
				accessibilityLabel={accessibilityLabel}
				accessibilityHint={accessibilityHint}
				accessibilityActions={workerAccessibilityActions(actions)}
				onAccessibilityAction={(event) => {
					const id = workerActionNamed(actions, event.nativeEvent.actionName);
					if (id) onAction(id);
				}}
				onPress={onPress}
				style={({ pressed }) => [style, pressed && feedback.pressed]}
			>
				{children}
			</Pressable>
		</MenuView>
	);
}
