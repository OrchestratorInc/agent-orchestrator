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
		["Um", ""],
		["Leave it with uh um uh the ramp down.", "Leave it with the ramp down."],
		["Start with, um, the parser.", "Start with the parser."],
	])("%s", (spoken, written) => expect(format(spoken)).toBe(written));

	it.each(["Use the album and the umbrella.", "Uh-huh, that works.", "I know that that had had an effect.", "Open um.ts and check it.", "Replace um with uh in the transcript.", "Remove um and uh from the text.", "Replace the pause with um."])(
		"leaves %s",
		(text) => expect(format(text)).toBe(text),
	);
});

describe("corrections", () => {
	it.each([
		["Let's do coffee at 2 actually 3.", "Let's do coffee at 3."],
		["Meet at 2 pm, actually 3.", "Meet at 3 pm."],
		["Use port 3000, no wait, 8080.", "Use port 8080."],
		["Ship it on Tuesday, actually on Wednesday.", "Ship it on Wednesday."],
		["Use Redis. Scratch that. Use Postgres.", "Use Postgres."],
		["Fix the login page. Use Redis, scratch that, use Postgres.", "Fix the login page. Use Postgres."],
		["Fix the login page. Add docs, never mind.", "Fix the login page."],
		["Rename foo to bar, scratch that, to baz.", "Rename foo to baz."],
		["Rename foo to bar. Scratch that. To baz.", "Rename foo to baz."],
		["Set the limit to 1,000, actually 2,000.", "Set the limit to 2,000."],
		["Set the fraction to 1/2, actually 3/4.", "Set the fraction to 3/4."],
		["Set the threshold to 20%, actually 25.", "Set the threshold to 25%."],
		["Set the timeout to 10, actually 20, actually 30.", "Set the timeout to 30."],
		["Ship it in january, actually february.", "Ship it in february."],
		["Meet on Monday, actually Tuesday, no wait, Friday.", "Meet on Friday."],
	])("%s", (spoken, written) => expect(format(spoken).trim()).toBe(written));

	it.each([
		"I actually enjoyed the movie.",
		"They march, actually may stop.",
		"Of the 5, actually 3 failed.",
		"Of 5, actually 3 failed.",
		"Of five, actually three failed.",
		"Of all 5, actually 3 failed.",
		"Never mind the warnings and ship it.",
		"Scratch that idea and start over.",
		"Update the parser, scratch that, in the config.",
		"use redis scratch that use postgres",
		"The build is actually 3 minutes long.",
		"Do not scratch that. Keep it intact.",
		"Set the threshold to 20%, actually thirty.",
		"Set the threshold to 20%, actually twelve.",
	])("leaves %s", (text) => expect(format(text)).toBe(text));
});

describe("lines", () => {
	it("breaks lines and paragraphs on request", () => {
		expect(format("Hello team, new line, the build is green. New paragraph. Ship it.")).toBe(
			"Hello team\nThe build is green.\n\nShip it.",
		);
	});

	it("breaks without punctuation when a new sentence clearly follows", () => {
		expect(format("Hello team new line the build is green new paragraph ship it.")).toBe("Hello team\nThe build is green\n\nShip it.");
	});

	it("keeps a command lowercase at the start of a line", () => {
		expect(format("Hello, new line, npm run test.")).toBe("Hello\nnpm run test.");
	});

	it.each(["Add a new line to the file.", "Strip the new line character.", "Insert new line at the end.", "We need new line support.", "The parser treats new line the same as a space.", "Add a new line the parser can read.", "A literal new line can break the parser.", "One odd new line can break the parser."])("leaves %s", (text) =>
		expect(format(text)).toBe(text),
	);
});

describe("lists", () => {
	it.each([
		[
			"I need three things. First, fix the parser. Second, run the tests. Third, commit it.",
			"I need three things.\n\n1. Fix the parser\n2. Run the tests\n3. Commit it",
		],
		["Please do this, first, fix the parser, second, npm run lint, and third, commit.", "Please do this:\n\n1. Fix the parser\n2. npm run lint\n3. Commit"],
		["Going to the store for 1. Apples 2. Bananas 3. Oranges.", "Going to the store for:\n\n1. Apples\n2. Bananas\n3. Oranges"],
		["The plan is first update the schema, second regenerate the client, third run the tests.", "The plan is:\n\n1. Update the schema\n2. Regenerate the client\n3. Run the tests"],
		[
			"Um, I need three things by Friday, actually Monday First, fix the parser Second, run the tests Third, commit the changes",
			"I need three things by Monday:\n\n1. Fix the parser\n2. Run the tests\n3. Commit the changes",
		],
		["First, fix it Second, test it Finally, ship it", "1. Fix it\n2. Test it\n3. Ship it"],
		["First, fix it. Second, run it Third, commit it.", "1. Fix it\n2. Run it\n3. Commit it"],
		["First, fix it. New paragraph. Second, test it.", "1. Fix it\n\n2. Test it"],
		[
			"First, run unit tests. Second, run integration tests. Third, run lint.",
			"1. Run unit tests\n2. Run integration tests\n3. Run lint",
		],
		["One, fix the parser. Two, run the tests.", "1. Fix the parser\n2. Run the tests"],
		["First, fix it. Second, test it. Finally, ship it.", "1. Fix it\n2. Test it\n3. Ship it"],
		["Bullet point apples, bullet point bananas.", "- Apples\n- Bananas"],
		["First, fix it. Second, test it. Thanks for the help.", "1. Fix it\n2. Test it\n\nThanks for the help."],
		[
			"First, fix the parser. It drops commas. Second, test it. Use the fixtures.",
			"1. Fix the parser. It drops commas.\n2. Test it. Use the fixtures.",
		],
	])("%s", (spoken, written) => expect(format(spoken)).toBe(written));

	it.each([
		"The first thing I noticed was the second button.",
		"First attempt failed. Second attempt passed.",
		"First we should look at it.",
		"Finish step 1. Go to step 2. Run it.",
		"Upgrade to version 1.2 and then 2.0.",
		"Add a bullet point to the list.",
		"Set opacity to 0.1, then scale to 1.2, and test it.",
		"First, fix it. Second, run it third, commit it.",
	])("leaves %s", (text) => expect(format(text)).toBe(text));
});

describe("language", () => {
	it("leaves other languages alone", () => {
		expect(formatDictation("Wir treffen uns um 3 Uhr.", "de")).toBe("Wir treffen uns um 3 Uhr.");
		expect(formatDictation("Wir treffen uns um 3 Uhr.")).toBe("Wir treffen uns um 3 Uhr.");
		expect(formatDictation("Setze first und second um.")).toBe("Setze first und second um.");
		expect(formatDictation("Setze first, second um.")).toBe("Setze first, second um.");
		expect(formatDictation("Setze the first und second um.")).toBe("Setze the first und second um.");
		expect(formatDictation("Use add e remove em um for.")).toBe("Use add e remove em um for.");
		expect(formatDictation("Use um arquivo.")).toBe("Use um arquivo.");
		expect(formatDictation("Was will er um 3 Uhr?")).toBe("Was will er um 3 Uhr?");
		expect(formatDictation("Eu quero um teste para o projeto.")).toBe("Eu quero um teste para o projeto.");
	});

	it("recognizes English when no language is set", () => {
		expect(formatDictation("Um, fix the parser.")).toBe("Fix the parser.");
		expect(formatDictation("Um, add the Las Vegas office to the list.")).toBe("Add the Las Vegas office to the list.");
		expect(formatDictation("First, run all of our tests for me. Second, fix any errors.")).toBe("1. Run all of our tests for me\n2. Fix any errors");
		expect(formatDictation("Um, add the MIT license to example.com.")).toBe("Add the MIT license to example.com.");
		expect(formatDictation("Um, let me think. Yeah, just revert the last commit.")).toBe("Let me think. Yeah, just revert the last commit.");
	});
});

it("combines the rules in one dictation", () => {
	expect(format("Um, I need two things by Friday, actually Monday. First, fix the the parser. Second, uh, run the tests.")).toBe(
		"I need two things by Monday.\n\n1. Fix the parser\n2. Run the tests",
	);
});
