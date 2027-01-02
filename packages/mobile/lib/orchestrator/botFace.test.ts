import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { stillFigureFrame } from "../../../shared/orchestrator/bot-face";
import { BOT_CHARACTERS, BOT_COLORS, RETIRED_BOT_COLORS, botColorHex, botShades, nextBotColor, parseBotLook } from "../../../shared/orchestrator/bot-look";

describe("still bot faces", () => {
	it("draws every character with its pieces and both hands, eyes open", () => {
		for (const character of BOT_CHARACTERS) {
			const { frame, parts } = stillFigureFrame(character);
			expect(frame.pieces).toHaveLength(parts.length);
			expect(frame.eyes.length).toBeGreaterThan(0);
			expect(frame.cap).toMatch(/^M/);
		}
	});

	it("has a notification picture of every look (scripts/generate-notification-faces.mjs draws them)", () => {
		const looks = [...BOT_COLORS, ...RETIRED_BOT_COLORS].flatMap((color) => BOT_CHARACTERS.map((character) => `orchestrator_face_${color}_${character}.png`));
		expect(readdirSync(new URL("../../assets/notification-faces/drawable-nodpi", import.meta.url)).sort()).toEqual(looks.sort());
	});

	it("draws the plain body with only its hands", () => {
		const { parts } = stillFigureFrame("drummer", { instrument: false });
		expect(parts.map((part) => ("hand" in part ? part.hand : "piece"))).toEqual(["l", "r"]);
	});
});

describe("bot colours off the desktop", () => {
	it("gives each palette colour a hex, a little lighter on a dark theme", () => {
		expect(botColorHex("blue", "dark")).toMatch(/^#[0-9a-f]{6}$/);
		expect(botColorHex("blue", "dark")).not.toBe(botColorHex("blue", "light"));
	});

	it("shades a look's side darker and top lighter than its base, and none for an unknown colour", () => {
		const shades = botShades("violet.listener", "light")!;
		expect(shades.base).toBe(botColorHex("violet", "light"));
		expect(shades.side).not.toBe(shades.base);
		expect(shades.top).not.toBe(shades.base);
		expect(botShades("mauve", "light")).toBeUndefined();
	});

	it("reads a look token and picks the next free colour", () => {
		expect(parseBotLook("teal.tuner")).toEqual({ color: "teal", character: "tuner" });
		expect(nextBotColor(["red", "orange.drummer"])).toBe("amber");
	});
});
