import { createContext, useContext } from "react";
import type { ViewInstance } from "react-native";

// What an Android form field tells the page as it takes focus, so the page
// can keep it above the keyboard (see FormKeyboardScrollView). Apart from the
// scroll view, so a field does not load the keyboard controller.

/** The page's: keeps this Host, the focused field's, above the keyboard. */
export type RevealHost = (host: ViewInstance | null) => void;
export const RevealHostContext = createContext<RevealHost | null>(null);
/** The Host's: keeps it above the keyboard. */
export const RevealFieldContext = createContext<(() => void) | null>(null);

/** Called by a form field as it takes focus; nothing outside a FormHost. */
export function useRevealField(): (() => void) | null {
	return useContext(RevealFieldContext);
}
