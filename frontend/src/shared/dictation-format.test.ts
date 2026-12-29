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
	])("%s", (spoken, written) => expect(format(spoken)).toBe(written));

	it.each(["Use the album and the umbrella.", "Uh-huh, that works.", "I know that that had had an effect.", "Open um.ts and check it."])(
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
	])("%s", (spoken, written) => expect(format(spoken).trim()).toBe(written));

	it.each([
		"I actually enjoyed the movie.",
		"Of the 5, actually 3 failed.",
		"Never mind the warnings and ship it.",
		"Scratch that idea and start over.",
		"Update the parser, scratch that, in the config.",
		"use redis scratch that use postgres",
		"The build is actually 3 minutes long.",
	])("leaves %s", (text) => expect(format(text)).toBe(text));
});

describe("lines", () => {
	it("breaks lines and paragraphs on request", () => {
		expect(format("Hello team, new line, the build is green. New paragraph. Ship it.")).toBe(
			"Hello team\nThe build is green.\n\nShip it.",
		);
	});

	it.each(["Add a new line to the file.", "Strip the new line character.", "Insert new line at the end."])("leaves %s", (text) =>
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
	])("leaves %s", (text) => expect(format(text)).toBe(text));
});

describe("language", () => {
	it("leaves other languages alone", () => {
		expect(formatDictation("Wir treffen uns um 3 Uhr.", "de")).toBe("Wir treffen uns um 3 Uhr.");
		expect(formatDictation("Wir treffen uns um 3 Uhr.")).toBe("Wir treffen uns um 3 Uhr.");
		expect(formatDictation("Eu quero um teste para o projeto.")).toBe("Eu quero um teste para o projeto.");
	});

	it("recognizes English when no language is set", () => {
		expect(formatDictation("Um, fix the parser.")).toBe("Fix the parser.");
	});
});

it("combines the rules in one dictation", () => {
	expect(format("Um, I need two things by Friday, actually Monday. First, fix the the parser. Second, uh, run the tests.")).toBe(
		"I need two things by Monday.\n\n1. Fix the parser\n2. Run the tests",
	);
});
