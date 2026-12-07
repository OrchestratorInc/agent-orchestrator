// @vitest-environment node
import { describe, expect, it } from "vitest";
import { botColorVar, nextBotColor } from "./bot-palette";
import { isBotSession, nextBotName } from "./bots";

describe("new bot defaults", () => {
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

	it("paints known colours from the account tokens", () => {
		expect(botColorVar("teal")).toBe("var(--account-color-teal)");
		expect(botColorVar("mauve")).toBe("var(--foreground)");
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
