import { useEffect, useRef, type RefObject } from "react";
import { AppState, Keyboard, Platform, type TextInputInstance } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import type { EffortSliderSwitch } from "./useEffortSlider";

let keysAsked = true;
/** Whether the picker opened last asked for the keyboard; a field that can't be edited can't bring it up. */
export const keysWereAsked = () => keysAsked;

let keysLeaving = false;
/** Whether the keyboard is up to stay: Keyboard.isVisible() holds until it has finished sliding away. */
export const keysAreUp = () => Keyboard.isVisible() && !keysLeaving;

/**
 * Brings the keyboard up with a composer picker (model, effort, permissions)
 * opened while it is down: the field takes the focus as the picker opens, so
 * every picker opens over the keys, in one place, whatever the keyboard was
 * doing. The chat's composer and New task's both use it.
 */
export function useKeysWithPickers(field: RefObject<TextInputInstance | null>, switches: readonly EffortSliderSwitch[], editable = true): void {
	const canType = useRef(editable);
	canType.current = editable;
	useEffect(() => {
		keysLeaving = false;
		const events = [
			Keyboard.addListener("keyboardWillHide", () => { keysLeaving = true; }),
			Keyboard.addListener("keyboardDidHide", () => { keysLeaving = false; }),
			Keyboard.addListener("keyboardWillShow", () => { keysLeaving = false; }),
		];
		return () => { for (const event of events) event.remove(); };
	}, []);
	useEffect(() => {
		const unsubscribe = switches.map((picker) => {
			let wasOpen = picker.isOpen();
			return picker.subscribe(() => {
				const open = picker.isOpen();
				if (open && !wasOpen) {
					keysAsked = canType.current;
					if (keysAsked && !keysAreUp()) showKeys(field.current);
				}
				wasOpen = open;
			});
		});
		return () => { for (const off of unsubscribe) off(); };
	}, [field, ...switches]); // eslint-disable-line react-hooks/exhaustive-deps
	// Android's Back goes to the keyboard under an open picker, and leaves the field focused.
	useEffect(() => {
		const hidden = Keyboard.addListener("keyboardDidHide", () => {
			if (Platform.OS !== "android") return;
			const open = switches.filter((picker) => picker.isOpen());
			if (!open.length || AppState.currentState !== "active" || !field.current?.isFocused()) return;
			for (const picker of open) picker.setOpen(false);
			showKeys(field.current);
		});
		return () => hidden.remove();
	}, [field, ...switches]); // eslint-disable-line react-hooks/exhaustive-deps
}

/**
 * Puts the keys up for the field. A field that still has the focus (Back hid
 * the keys and left the caret in it) is no focus change to React Native,
 * whose `focus()` then returns before reaching native; keyboard-controller
 * asks the focused field itself to show them.
 */
export function showKeys(input: TextInputInstance | null): void {
	if (input?.isFocused()) KeyboardController.setFocusTo("current");
	else input?.focus();
}
