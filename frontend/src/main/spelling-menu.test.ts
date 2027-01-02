// @vitest-environment node
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Menu, type MenuItemConstructorOptions, type WebContents } from "electron";
import { showSpellingSuggestions, spellingSuggestionItems } from "./spelling-menu";

const popup = vi.fn();
vi.mock("electron", () => ({ Menu: { buildFromTemplate: vi.fn(() => ({ popup })) } }));

const misspelled = { isEditable: true, misspelledWord: "teh", dictionarySuggestions: ["the", "tech", "ten"] };

describe("spellingSuggestionItems", () => {
	it("offers each correction for a misspelled word in a text field", () => {
		const contents = { replaceMisspelling: vi.fn() };
		const items = spellingSuggestionItems(misspelled, contents);

		expect(items.map((item) => item.label)).toEqual(["the", "tech", "ten"]);
		items[1].click?.({} as never, undefined, {} as never);
		expect(contents.replaceMisspelling).toHaveBeenCalledWith("tech");
	});

	it("offers nothing for a correctly spelled word, a word outside a text field, or no corrections", () => {
		const contents = { replaceMisspelling: vi.fn() };

		expect(spellingSuggestionItems({ ...misspelled, misspelledWord: "", dictionarySuggestions: [] }, contents)).toEqual([]);
		expect(spellingSuggestionItems({ ...misspelled, isEditable: false }, contents)).toEqual([]);
		expect(spellingSuggestionItems({ ...misspelled, dictionarySuggestions: [] }, contents)).toEqual([]);
	});
});

describe("showSpellingSuggestions", () => {
	beforeEach(() => {
		vi.mocked(Menu.buildFromTemplate).mockClear();
		popup.mockClear();
	});

	it("opens the corrections on a right-click and leaves other right-clicks alone", () => {
		const contents = Object.assign(new EventEmitter(), { replaceMisspelling: vi.fn() });
		showSpellingSuggestions(contents as unknown as WebContents);

		contents.emit("context-menu", {}, misspelled);
		expect(popup).toHaveBeenCalledTimes(1);
		const template = vi.mocked(Menu.buildFromTemplate).mock.calls[0][0] as MenuItemConstructorOptions[];
		expect(template.map((item) => item.label)).toEqual(["the", "tech", "ten"]);

		contents.emit("context-menu", {}, { isEditable: true, misspelledWord: "", dictionarySuggestions: [] });
		expect(popup).toHaveBeenCalledTimes(1);
	});
});
