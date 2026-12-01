import { describe, expect, it } from "vitest";
import { botChips, botForSession, filterSessionsByBot, resolveBotFilter } from "./bot-board";

const bots = [
	{ id: "b1", name: "Docs bot", color: "violet" },
	{ id: "b2", name: "API bot", color: "teal" },
	{ id: "b3", name: "Idle bot", color: "amber" },
];

const sessions = [
	{ id: "s1", botId: "b2" },
	{ id: "s2" },
	{ id: "s3", botId: "b1" },
	{ id: "s4", botId: "b2" },
	{ id: "s5", botId: "gone" },
];

describe("botChips", () => {
	it("lists bots with cards, in the bots' order, with their counts", () => {
		expect(botChips(sessions, bots)).toEqual([
			{ ...bots[0], count: 1 },
			{ ...bots[1], count: 2 },
		]);
	});

	it("keeps the selected bot's chip at zero cards", () => {
		expect(botChips(sessions, bots, "b3").map((chip) => [chip.id, chip.count])).toEqual([["b1", 1], ["b2", 2], ["b3", 0]]);
	});

	it("has no chips when no card belongs to a known bot", () => {
		expect(botChips([{ botId: "gone" }, {}], bots)).toEqual([]);
	});
});

describe("filterSessionsByBot", () => {
	it("keeps every card without a selection", () => {
		expect(filterSessionsByBot(sessions, null)).toEqual(sessions);
		expect(filterSessionsByBot(sessions, undefined)).toEqual(sessions);
	});

	it("keeps only the selected bot's cards", () => {
		expect(filterSessionsByBot(sessions, "b2").map((session) => session.id)).toEqual(["s1", "s4"]);
	});
});

describe("resolveBotFilter", () => {
	it("keeps a selection whose bot exists", () => {
		expect(resolveBotFilter("b1", bots)).toBe("b1");
	});

	it("drops a selection whose bot was deleted", () => {
		expect(resolveBotFilter("gone", bots)).toBeNull();
		expect(resolveBotFilter(null, bots)).toBeNull();
	});
});

describe("botForSession", () => {
	it("finds the card's bot", () => {
		expect(botForSession({ botId: "b2" }, bots)).toBe(bots[1]);
	});

	it("has none for a plain session or a deleted bot", () => {
		expect(botForSession({}, bots)).toBeUndefined();
		expect(botForSession({ botId: "gone" }, bots)).toBeUndefined();
	});
});
