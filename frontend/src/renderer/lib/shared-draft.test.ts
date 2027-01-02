// @vitest-environment node
import { describe, expect, it } from "vitest";
import { editSharedDraft, EMPTY_SHARED_DRAFT, PASTED_MARK, readableDraft, rememberPaste, type SharedDraft } from "./shared-draft";

const type = (draft: SharedDraft, ...texts: string[]) => texts.reduce((current, text) => editSharedDraft(current, text), draft);
const shown = (draft: SharedDraft, caret = draft.text.length) => readableDraft(draft, caret);

describe("shared draft", () => {
	const secret = "sk-12345";
	const withPaste = type(rememberPaste(type(EMPTY_SHARED_DRAFT, "use "), secret), `use ${secret}`);

	it("shares what is typed and names what is pasted", () => {
		expect(shown(withPaste)).toEqual({ text: `use ${PASTED_MARK}`, cursor: 5 });
		expect(shown(type(withPaste, `use ${secret} now`))).toEqual({ text: `use ${PASTED_MARK} now`, cursor: 9 });
	});

	it("never shows a piece of a paste after edits in, over or around it", () => {
		const edits = [`use sk-1x2345`, `use sk-345`, `use 12345`, `us2345`, `please use ${secret}`, `use X${secret}`, `use ${secret}5`];
		for (const text of edits) {
			const visible = shown(type(withPaste, text)).text;
			expect(visible, text).not.toMatch(/sk-|123|345/);
			expect(visible).toContain(PASTED_MARK);
		}
	});

	it("keeps a paste private when it is removed and undone", () => {
		expect(shown(type(withPaste, "use ", `use ${secret}`)).text).toBe(`use ${PASTED_MARK}`);
		const undone: [removed: string, back: string][] = [["", `use ${secret}`], ["5", `use ${secret}`], ["", "use sk-1x2345"], ["", `use ${secret} now`]];
		for (const [removed, back] of undone) {
			const visible = shown(type(withPaste, back, removed, back)).text;
			expect(visible, back).not.toMatch(/sk-|123|345/);
			expect(visible).toContain(PASTED_MARK);
		}
		expect(shown(type(withPaste, "", "u", "us", "use 5")).text).toBe("use 5");
	});

	it("hides a paste over similar text, which changes only a few characters", () => {
		const over: [before: string, pasted: string, after: string][] = [
			["key abc-123", "abc-923", "key abc-923"], ["pin 1234", "1235", "pin 1235"], ["abcdef", "abcd", "abcd"],
			["see a.co/x", "a.co/y\r\n", "see a.co/y "], ["see a.co/x", "a.co/yz", "see <a.co/yz>"],
		];
		for (const [before, pasted, after] of over) {
			const visible = shown(type(rememberPaste(type(EMPTY_SHARED_DRAFT, before), pasted), after)).text;
			expect(visible, after).toContain(PASTED_MARK);
			expect(visible, after).not.toMatch(/923|123|abc|a\.co/);
			expect(shown(type(rememberPaste(type(EMPTY_SHARED_DRAFT, before), pasted), after, `${after} ok`)).text).toMatch(/ ok$/);
		}
	});

	it("hides a large text that arrives at once without a paste", () => {
		expect(shown(type(EMPTY_SHARED_DRAFT, "x".repeat(60))).text).toBe(PASTED_MARK);
	});

	it("places the caret in, before and after a paste", () => {
		const draft = type(withPaste, `use ${secret} ok`);
		expect([2, 6, 12, 15].map((caret) => shown(draft, caret).cursor)).toEqual([2, 5, 5, 8]);
	});
});
