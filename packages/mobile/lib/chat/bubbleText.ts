import { createContext, useContext } from "react";

/** How a bubble's text behaves where a press and hold opens the message's menu instead of selecting text. */
export type BubbleText = {
	selectable: boolean;
	/** Opens the menu for a screen reader, whose focus rests on the text. */
	openMenu?(): void;
};

export const BubbleTextContext = createContext<BubbleText>({ selectable: true });

export function useBubbleText(): BubbleText {
	return useContext(BubbleTextContext);
}

export const menuAccessibility = (openMenu: (() => void) | undefined) => openMenu ? {
	accessibilityActions: [{ name: "menu", label: "Message actions" }],
	onAccessibilityAction: (event: { nativeEvent: { actionName: string } }) => { if (event.nativeEvent.actionName === "menu") openMenu(); },
} : undefined;
