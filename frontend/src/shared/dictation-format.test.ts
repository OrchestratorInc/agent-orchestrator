// @vitest-environment node
import { describe, expect, it } from "vitest";
import { formatDictation } from "./dictation-format";

const format = (text: string) => formatDictation(text, "en");

it.each([
	["Um, fix the parser.", "Fix the parser."],
	["So, um, I think the, uh, parser is broken.", "So I think the parser is broken."],
	["Fix the parser, um and run the tests.", "Fix the parser, and run the tests."],
	["Fix it. Um. Run the tests.", "Fix it. Run the tests."],
	["Leave it with uh um uh the ramp down.", "Leave it with the ramp down."],
	["Update the the config and and commit.", "Update the config and commit."],
	["Um, npm run test.", "npm run test."],
	["Um", ""],
])("%s", (spoken, written) => expect(format(spoken)).toBe(written));

describe("repairs what is left around a filler", () => {
	it.each([
		["Fix it um.", "Fix it."],
		["Fix it, um.", "Fix it."],
		["What do you think, uh?", "What do you think?"],
		["Wait, um!", "Wait!"],
		["Fix it, um", "Fix it"],
		["Fix it, um, uh.", "Fix it."],
		["Fix it um uh.", "Fix it."],
		["Hello.\nUm, world.", "Hello.\nWorld."],
		["Fix it, um\nNext.", "Fix it\nNext."],
		["Fix it. Um.\nNext.", "Fix it.\nNext."],
		["Fix it, um, new line, run tests.", "Fix it\nRun tests."],
		['"Um, fix it," he said.', '"Fix it," he said.'],
		['He said "um, fix it" today.', 'He said "fix it" today.'],
	])("%j", (spoken, written) => expect(format(spoken)).toBe(written));
});

describe("lines", () => {
	it("breaks lines and paragraphs on request", () => {
		expect(format("Hello team, new line, the build is green. New paragraph. Ship it.")).toBe("Hello team\nThe build is green.\n\nShip it.");
	});

	it("keeps a command lowercase at the start of a line", () => {
		expect(format("Hello, new line, npm run test.")).toBe("Hello\nnpm run test.");
	});

	it.each(["Add a new line to the file.", "We need new line support.", "A literal new line can break the parser."])("leaves %s", (text) =>
		expect(format(text)).toBe(text),
	);
});

it.each([
	"Use the album and the umbrella.",
	"Uh-huh, that works.",
	"The gap is 5 mm wide.",
	"I know that that had had an effect.",
	"Open um.ts and check it.",
	"Replace um with uh in the transcript.",
	"Remove um and uh from the text.",
	"Replace the pause with um.",
	"Ship it on Friday, actually Monday.",
])("leaves %s", (text) => expect(format(text)).toBe(text));

it.each([
	["Um, fix the uh parser.", undefined, "Um, fix the parser."],
	["Fix it, new line, test it.", undefined, "Fix it, new line, test it."],
	["Quero um café, uh, agora.", undefined, "Quero um café agora."],
	["Um homem, uhm.", "pt", "Um homem."],
	["Wir treffen uns um 3 Uhr, ähm, hier.", "de", "Wir treffen uns um 3 Uhr hier."],
	["Euh, je pense.", "fr", "Je pense."],
	["Um, fix the parser.", "en_US", "Fix the parser."],
])("removes only what is safe in %j (%s)", (spoken, language, written) => expect(formatDictation(spoken, language)).toBe(written));
