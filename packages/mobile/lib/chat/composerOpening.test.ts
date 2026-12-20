import { describe, expect, it } from "vitest";
import { composerOpening } from "./composerOpening";

describe("composerOpening", () => {
	it("knows nothing for a composer it has not seen settle", () => {
		expect(composerOpening("unseen").laidOut(90)).toBeUndefined();
	});

	it("gives a later opening the padding a composer drawn alike settled at", () => {
		const first = composerOpening("alike");
		expect(first.laidOut(90)).toBeUndefined();
		first.laidOut(120);
		first.settledAt(134);
		expect(composerOpening("alike").laidOut(90.2)).toBe(134);
	});

	it("answers only on the first layout, and remembers only the first settle", () => {
		const first = composerOpening("first");
		first.laidOut(90);
		first.settledAt(134);
		first.settledAt(300);
		const next = composerOpening("first");
		expect(next.laidOut(90)).toBe(134);
		expect(next.laidOut(90)).toBeUndefined();
	});

	it("corrects what it remembered when a composer drawn alike settles elsewhere", () => {
		composerOpening("drift").laidOut(90);
		const before = composerOpening("drift");
		before.laidOut(90);
		before.settledAt(134);
		const after = composerOpening("drift");
		after.laidOut(90);
		after.settledAt(150);
		expect(composerOpening("drift").laidOut(90)).toBe(150);
	});

	it("takes a request card's first height as its padding, seen before or not", () => {
		expect(composerOpening("card").laidOut(330.4, true)).toBe(330);
		const again = composerOpening("card");
		expect(again.laidOut(330, true)).toBe(330);
		expect(again.laidOut(330, true)).toBeUndefined();
	});

	it("keeps composers drawn differently apart", () => {
		const local = composerOpening("local");
		local.laidOut(90);
		local.settledAt(134);
		expect(composerOpening("other-cloud").laidOut(90)).toBeUndefined();
		expect(composerOpening("local").laidOut(91)).toBeUndefined();
	});
});
