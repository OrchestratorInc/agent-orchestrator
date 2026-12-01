import { describe, expect, it } from "vitest";
import { botColorVar, nextBotColor } from "./bot-palette";
import { formatBotRowTime, isBotSession, lastUsedBotRepoPath, nextBotName, quickBotDefaults } from "./bots";

const repo = (path: string, addedAt: string) => ({ id: path, name: path, path, addedAt, setup: {} });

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

	it("takes the repo most recently added to any bot", () => {
		expect(lastUsedBotRepoPath([])).toBeUndefined();
		const bots = [
			{ repos: [repo("/a", "2026-11-01T00:00:00Z"), repo("/b", "2026-11-03T00:00:00Z")] },
			{ repos: [repo("/c", "2026-11-02T00:00:00Z")] },
		];
		expect(lastUsedBotRepoPath(bots)).toBe("/b");
	});

	it("combines the defaults", () => {
		expect(quickBotDefaults([{ name: "Bot 1", color: "red", repos: [repo("/x", "2026-11-01T00:00:00Z")] }])).toEqual({
			name: "Bot 2",
			color: "orange",
			repos: [{ path: "/x" }],
		});
		expect(quickBotDefaults([]).repos).toEqual([]);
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
