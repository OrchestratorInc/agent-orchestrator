// @vitest-environment node
import { describe, expect, it } from "vitest";
import { joinedCorners } from "./chatBubble";

const at = (side: string, top: number, bottom: number) => ({ side, top, bottom });
const corners = (...bubbles: ReturnType<typeof at>[]) => joinedCorners(bubbles).map(({ above, below }) => `${above ? "tight" : "round"} ${below ? "tight" : "round"}`);

describe("joinedCorners", () => {
	it.each([
		["alone", [at("bot", 0, 40)], ["round round"]],
		["three of one side in a row", [at("bot", 0, 40), at("bot", 44, 80), at("bot", 84, 120)], ["round tight", "tight tight", "tight round"]],
		["a card, picture or time between them", [at("bot", 0, 40), at("bot", 200, 240)], ["round round", "round round"]],
		["the other side against it", [at("bot", 0, 40), at("user", 44, 80)], ["round round", "round round"]],
		["the row gap, not the bubble gap", [at("user", 0, 40), at("user", 50, 80)], ["round round", "round round"]],
	])("%s", (_name, bubbles, expected) => {
		expect(corners(...bubbles)).toEqual(expected);
	});
});
