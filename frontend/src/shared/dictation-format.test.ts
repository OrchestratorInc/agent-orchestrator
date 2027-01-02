// @vitest-environment node
import { describe, expect, it } from "vitest";
import { formatDictation } from "./dictation-format";

const format = (text: string) => formatDictation(text, "en");

describe("fillers", () => {
	it.each([
		["Um, fix the parser.", "Fix the parser."],
		["So, um, I think the, uh, parser is broken.", "So I think the parser is broken."],
		["Fix the parser, um and run the tests.", "Fix the parser, and run the tests."],
		["Fix it um.", "Fix it."],
		["Fix it. Um. Run the tests.", "Fix it. Run the tests."],
		["Update the the config and and commit.", "Update the config and commit."],
		["The the build is green.", "The build is green."],
		["Leave it with uh um uh the ramp down.", "Leave it with the ramp down."],
		["Um", ""],
		["Fix it, um.", "Fix it."],
		["What do you think, uh?", "What do you think?"],
		["Wait, um!", "Wait!"],
		["Fix it, um", "Fix it"],
		["Fix it, um, uh.", "Fix it."],
		["Fix it um uh.", "Fix it."],
		["Hello.\nUm, world.", "Hello.\nWorld."],
		["Fix it. Um.\nNext.", "Fix it.\nNext."],
		["Fix it, um, new line, run tests.", "Fix it\nRun tests."],
	])("%s", (spoken, written) => expect(format(spoken)).toBe(written));

	it.each([
		"Use the album and the umbrella.",
		"Uh-huh, that works.",
		"I know that that had had an effect.",
		"Open um.ts and check it.",
		"Replace um with uh in the transcript.",
		"Remove um and uh from the text.",
		"Replace the pause with um.",
	])("leaves %s", (text) => expect(format(text)).toBe(text));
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
	"Ship it on Friday, actually Monday.",
	"Of 5, actually 3 failed.",
	"Use Redis. Scratch that. Use Postgres.",
	"First, fix the parser. Second, run the tests.",
])("does not guess at the meaning of %s", (text) => expect(format(text)).toBe(text));

it("only formats speech known to be English", () => {
	expect(formatDictation("Um, fix the parser.", "en_US")).toBe("Fix the parser.");
	expect(formatDictation("Um, fix the parser.")).toBe("Um, fix the parser.");
	expect(formatDictation("Wir treffen uns um 3 Uhr.", "de")).toBe("Wir treffen uns um 3 Uhr.");
});
