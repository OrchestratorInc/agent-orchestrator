// @vitest-environment node
import { describe, expect, it } from "vitest";
import { botColorVar, nextBotColor } from "./bot-palette";
import { formatBotRowTime, isBotSession, nextBotName, quickBotDefaults } from "./bots";

describe("quick create defaults", () => {
	it("names the next bot after the count, skipping taken names", () => {
		expect(nextBotName([])).toBe("Bot 1");
		expect(nextBotName([{ name: "a" }, { name: "b" }, { name: "c" }])).toBe("Bot 4");
		expect(nextBotName([{ name: "Bot 2" }, { name: "bot 3" }])).toBe("Bot 4");
	});

	it("takes the next unused colour in palette order, then repeats", () => {
		expect(nextBotColor([])).toBe("red");
		expect(nextBotColor(["red", "amber"])).toBe("orange");
		const all = ["red", "orange", "amber", "green", "teal", "blue", "violet", "pink"];
		expect(nextBotColor(all)).toBe("red");
		expect(nextBotColor([...all, "red"])).toBe("orange");
	});

	it("combines the defaults, with no repo: the bot's page asks for one", () => {
		expect(quickBotDefaults([{ name: "Bot 1", color: "red" }])).toEqual({ name: "Bot 2", color: "orange", repos: [] });
	});

	it("paints known colours from the account tokens", () => {
		expect(botColorVar("teal")).toBe("var(--account-color-teal)");
		expect(botColorVar("mauve")).toBe("var(--foreground)");
	});
});

describe("formatBotRowTime", () => {
	const now = new Date(2026, 11, 1, 15, 30);
	const local = (day: number, hour: number) => new Date(2026, 11, day, hour, 5).toISOString();

	it("shows the time for today", () => {
		expect(formatBotRowTime(local(1, 9), now, "en-US")).toBe("9:05 AM");
	});

	it("shows the weekday within the past week", () => {
		expect(formatBotRowTime(new Date(2026, 10, 28, 12).toISOString(), now, "en-US")).toBe("Sat");
	});

	it("shows the day and month before that", () => {
		expect(formatBotRowTime(new Date(2026, 10, 2, 12).toISOString(), now, "en-US")).toBe("Nov 2");
	});

	it("is empty for an unreadable time", () => {
		expect(formatBotRowTime("not a time", now, "en-US")).toBe("");
	});
});

describe("isBotSession", () => {
	it("is a bot's home session or a session a bot started, from session fields", () => {
		expect(isBotSession({ botHome: true })).toBe(true);
		expect(isBotSession({ botId: "b1" })).toBe(true);
		expect(isBotSession({})).toBe(false);
		expect(isBotSession({ botId: "" })).toBe(false);
	});
});
