// @vitest-environment node
import { describe, expect, it } from "vitest";
import { BOT_COLORS, botBubbleColorVar, botColorVar, botLookToken, nextBotColor, parseBotLook } from "./bot-palette";

describe("bot looks", () => {
	it("offers lime in place of orange, and still draws a bot that wears orange", () => {
		expect([...BOT_COLORS]).toEqual(["red", "amber", "lime", "green", "teal", "blue", "violet", "pink"]);
		expect(botColorVar("orange.drummer")).toBe("var(--account-color-orange)");
	});

	it("gives the person's bubble a palette colour only, keeping the default bubble for an unknown one", () => {
		expect(botBubbleColorVar("teal")).toBe("var(--account-color-teal)");
		expect(botBubbleColorVar("chartreuse")).toBeUndefined();
	});

	it("keeps the character after the colour, and the Conductor as the colour alone", () => {
		expect(botLookToken("blue", "tuner")).toBe("blue.tuner");
		expect(botLookToken("blue", "conductor")).toBe("blue");
		expect(parseBotLook("blue.tuner")).toEqual({ color: "blue", character: "tuner" });
		expect(parseBotLook("blue")).toEqual({ color: "blue", character: "conductor" });
	});

	it("treats an unknown character as the Conductor and an unknown colour as the foreground", () => {
		expect(parseBotLook("blue.harpist")).toEqual({ color: "blue", character: "conductor" });
		expect(botColorVar("blue.tuner")).toBe("var(--account-color-blue)");
		expect(botColorVar("mauve")).toBe("var(--foreground)");
	});

	it("picks the next unused colour from stored tokens", () => {
		expect(nextBotColor(["red.tuner", "orange"])).toBe("amber");
	});
});
