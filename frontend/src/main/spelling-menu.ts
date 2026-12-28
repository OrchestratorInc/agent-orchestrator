import { Menu, type ContextMenuParams, type MenuItemConstructorOptions, type WebContents } from "electron";

type SpellingParams = Pick<ContextMenuParams, "isEditable" | "misspelledWord" | "dictionarySuggestions">;

/**
 * The spell checker's corrections for a right-click on a misspelled word in a
 * text field, each replacing the word. Any other right-click gets none.
 */
export function spellingSuggestionItems(
	params: SpellingParams,
	contents: Pick<WebContents, "replaceMisspelling">,
): MenuItemConstructorOptions[] {
	if (!params.isEditable || !params.misspelledWord) return [];
	return params.dictionarySuggestions.map((suggestion) => ({
		label: suggestion,
		click: () => contents.replaceMisspelling(suggestion),
	}));
}

/**
 * Chromium underlines misspelled words but shows no menu on its own, so a
 * right-click on one offers the spell checker's corrections. Right-clicks
 * anywhere else, and on a word with no corrections, still show nothing.
 */
export function showSpellingSuggestions(contents: WebContents): void {
	contents.on("context-menu", (_event, params) => {
		const items = spellingSuggestionItems(params, contents);
		if (items.length > 0) Menu.buildFromTemplate(items).popup();
	});
}
