import { describe, expect, it } from "vitest";
import { attachCardFrame, CARD_MAX_WIDTH, CARD_PADDING, CARD_SCREEN_GAP, cardCorner, cardRowHeight } from "./attachCardLayout";

const phone = { width: 402, height: 874 };
const plus = { x: 10, y: 796, width: 44, height: 44 };

describe("attachCardFrame", () => {
	it("sits over the plus, its bottom left on the plus's, growing from the plus's centre", () => {
		const frame = attachCardFrame({ trigger: plus, rows: 3, screen: phone, topInset: 62, platform: "ios" });
		expect(frame).toMatchObject({ x: plus.x, width: CARD_MAX_WIDTH, height: 3 * cardRowHeight("ios") + CARD_PADDING * 2 });
		expect(frame.y + frame.height).toBe(plus.y + plus.height);
		expect(frame.originX).toBe(plus.width / 2);
		expect(frame.originY).toBe(frame.height - plus.height / 2);
	});

	it("takes Material's taller rows on Android, and fewer rows make a shorter card", () => {
		const android = attachCardFrame({ trigger: plus, rows: 3, screen: phone, topInset: 24, platform: "android" });
		const two = attachCardFrame({ trigger: plus, rows: 2, screen: phone, topInset: 24, platform: "android" });
		expect(android.height).toBe(3 * 56 + CARD_PADDING * 2);
		expect(android.height - two.height).toBe(56);
	});

	it("stays on screen: in from the right on a narrow screen, down from the top on a short one", () => {
		const narrow = attachCardFrame({ trigger: { ...plus, x: 200 }, rows: 3, screen: { width: 320, height: 568 }, topInset: 20, platform: "ios" });
		expect(narrow.x + narrow.width).toBe(320 - CARD_SCREEN_GAP);
		const high = attachCardFrame({ trigger: { ...plus, y: 40 }, rows: 3, screen: phone, topInset: 62, platform: "ios" });
		expect(high.y).toBe(62 + CARD_SCREEN_GAP);
	});

	it("rounds the card as each platform rounds its menus", () => {
		expect(cardCorner("ios")).toBeGreaterThan(cardCorner("android"));
	});
});
