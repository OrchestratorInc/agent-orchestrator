import type { KeyboardEvent } from "react";

/**
 * Props for a Models filter input so Settings' document-level Escape handler lets the field
 * clear itself first. The field clears on the first ordinary Escape and marks the press, so
 * the keydowns a held key repeats do not close Settings. Escape that ends IME composition is
 * left alone, so the committed query stays.
 */
export function modelFilterEscapeProps(query: string, clear: () => void) {
	return {
		"data-settings-escape-filter": "",
		onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
			if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
			if (query) {
				event.preventDefault();
				event.currentTarget.dataset.escapeCleared = "true";
				clear();
			} else if (event.currentTarget.dataset.escapeCleared) {
				event.preventDefault();
			}
		},
		onKeyUp: (event: KeyboardEvent<HTMLInputElement>) => {
			if (event.key === "Escape") delete event.currentTarget.dataset.escapeCleared;
		},
	};
}

/** True when the Escape belongs to a Models filter: it holds a query, or its press already cleared one. */
export function modelFilterTakesEscape(target: Element | null, repeat: boolean): boolean {
	const field = target?.closest<HTMLInputElement>("input[data-settings-escape-filter]");
	if (!field) return false;
	return field.value !== "" || (repeat && field.dataset.escapeCleared === "true");
}
