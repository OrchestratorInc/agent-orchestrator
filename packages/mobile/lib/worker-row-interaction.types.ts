import type { ReactNode } from "react";
import type { StyleProp, ViewStyle } from "react-native";

import type { WorkerAction, WorkerActionId } from "./worker-action-model";

export type WorkerRowInteractionProps = {
	sessionId: string;
	enabled: boolean;
	activeSwipeId?: string;
	children: ReactNode;
	/** The swipe rail's controls. Built only while the row is off its resting position. */
	rightActions: ReactNode;
	/**
	 * False for a row with nothing to swipe to (a session shared with this
	 * person, which they don't pin or archive); it still opens and long-presses.
	 */
	swipeable?: boolean;
	shellStyle: StyleProp<ViewStyle>;
	foregroundStyle: StyleProp<ViewStyle>;
	rowStyle: StyleProp<ViewStyle>;
	accessibilityLabel: string;
	accessibilityHint?: string;
	onPress(): void;
	/**
	 * The long-press menu's contents, decided by workerContextActions so the rules
	 * live in one tested place rather than in three platform components.
	 */
	actions: WorkerAction[];
	/** What the actions that need the session's machine wait for, over them in the menu. */
	menuNote?: string;
	onAction(id: WorkerActionId): void;
	onSwipeOpen(id: string, close: () => void): void;
	onSwipeClose(id: string): void;
	onReady?(close: () => void): void;
};

/** The pressable row inside the swipe container, with each platform's own long-press menu. */
export type WorkerRowContextMenuProps = Pick<
	WorkerRowInteractionProps,
	"children" | "onPress" | "actions" | "menuNote" | "onAction" | "accessibilityLabel" | "accessibilityHint"
> & { style: StyleProp<ViewStyle> };
