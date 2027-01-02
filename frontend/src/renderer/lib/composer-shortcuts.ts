import { queryAllShown, queryShown } from "./dom-selectors";

/**
 * ⌘⇧M and `/model`: opens the chat composer's model menu, on a session's chat and
 * on the new chat page alike. `scope` limits the search to one composer, for a
 * surface that shows more than one. Reports whether a menu was found. Closing the
 * menu hands focus back to the composer (TurnSettingsBar's restoreComposerFocus
 * reads the mark set here).
 */
export function openComposerModelPicker(scope: ParentNode = document): boolean {
	const picker = composerModelPicker(scope);
	if (!picker) return false;
	// Radix menu triggers open on pointerdown or Enter, never on a synthetic click.
	picker.dataset.shortcutOpened = "";
	// Moving focus to the button leaves the page's text selection in the composer. A
	// selectionchange still pending from typing then makes the editor take focus back,
	// which closes the menu the moment it opens. Closing hands the caret back anyway.
	const selection = window.getSelection();
	const anchor = selection?.anchorNode;
	const anchorElement = anchor instanceof Element ? anchor : anchor?.parentElement;
	if (anchorElement?.closest('[aria-label="Message the agent"]')) selection!.removeAllRanges();
	picker.focus();
	picker.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
	return true;
}

/**
 * The enabled model menu in `scope`, if any: a chat still starting or loading
 * shows it locked, and a chat kept mounted out of view is skipped.
 */
export function composerModelPicker(scope: ParentNode = document): HTMLElement | null {
	return queryShown<HTMLElement>("[data-shortcut-target='model-picker']:not([disabled], [inert] *)", scope);
}

/** Dictate (⌥D on macOS): starts or finishes dictation in the focused chat composer, else the first one on screen. */
export function toggleComposerDictation(): void {
	const buttons = queryAllShown<HTMLButtonElement>("[data-shortcut-target='dictate']:not([disabled])");
	const active = document.activeElement;
	(buttons.find((button) => active && button.closest("form")?.contains(active)) ?? buttons[0])?.click();
}
