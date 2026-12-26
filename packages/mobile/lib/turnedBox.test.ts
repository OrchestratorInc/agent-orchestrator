import { describe, expect, it } from "vitest";
import { fitBox, turnedBox } from "./turnedBox";

describe("turned box", () => {
	it("fills the screen unturned and swaps the sides of a quarter turn", () => {
		expect(turnedBox({ width: 300, height: 200 }, 0)).toEqual({ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 });
		expect(turnedBox({ width: 300, height: 200 }, 90)).toEqual({ position: "absolute", width: 200, height: 300, left: 50, top: -50, transform: [{ rotate: "90deg" }] });
		expect(turnedBox({ width: 300, height: 200 }, 180)).toEqual({ position: "absolute", width: 300, height: 200, left: 0, top: 0, transform: [{ rotate: "180deg" }] });
	});

	it("fits a box of the shown shape in the room, however wide", () => {
		expect(fitBox({ width: 378, height: 646 }, 1600 / 1126)).toEqual({ width: 378, height: 378 / (1600 / 1126) });
		expect(fitBox({ width: 378, height: 646 }, 0.5)).toEqual({ width: 323, height: 646 });
		expect(fitBox({ width: 0, height: 646 }, 0.5)).toBeUndefined();
	});
});
