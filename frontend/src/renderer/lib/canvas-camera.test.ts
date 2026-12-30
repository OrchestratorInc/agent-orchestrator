// @vitest-environment node
import { describe, expect, it } from "vitest";
import { areaOnFrame, canvasKeyAction, cycleFrame, fitCamera, nextCanvasFramePlace, zoomAt } from "./canvas-camera";

const key = (key: string, extra: Partial<KeyboardEvent> = {}) => ({
	altKey: false,
	code: "",
	ctrlKey: false,
	key,
	metaKey: false,
	shiftKey: false,
	...extra,
});

describe("cycleFrame", () => {
	const frames = [
		{ id: "b", x: 500, y: 0, width: 100, height: 100 },
		{ id: "c", x: 0, y: 400, width: 100, height: 100 },
		{ id: "a", x: 0, y: 0, width: 100, height: 100 },
	];

	it("walks frames in reading order and stops past either end", () => {
		expect(cycleFrame(frames, null, 1)?.id).toBe("a");
		expect(cycleFrame(frames, "a", 1)?.id).toBe("b");
		expect(cycleFrame(frames, "b", 1)?.id).toBe("c");
		expect(cycleFrame(frames, "c", 1)).toBeUndefined();
		expect(cycleFrame(frames, null, -1)?.id).toBe("c");
		expect(cycleFrame(frames, "a", -1)).toBeUndefined();
	});
});

describe("canvasKeyAction", () => {
	it("maps Tab, C, the menu keys and the Figma zoom chords", () => {
		expect(canvasKeyAction(key("Tab"), false, false)).toEqual({ kind: "cycle", direction: 1 });
		expect(canvasKeyAction(key("Tab", { shiftKey: true }), false, true)).toEqual({ kind: "cycle", direction: -1 });
		expect(canvasKeyAction(key("F10", { shiftKey: true }), false, true)).toEqual({ kind: "menu" });
		expect(canvasKeyAction(key("ContextMenu"), false, false)).toBeUndefined();
		expect(canvasKeyAction(key("!", { code: "Digit1", shiftKey: true }), false, false)).toEqual({ kind: "fit" });
		expect(canvasKeyAction(key("c"), false, false)).toEqual({ kind: "comment" });
		expect(canvasKeyAction(key("c", { metaKey: true }), false, false)).toBeUndefined();
		expect(canvasKeyAction(key("v"), true, false)).toEqual({ kind: "move" });
		expect(canvasKeyAction(key("Escape"), true, true)).toEqual({ kind: "exitComment" });
		expect(canvasKeyAction(key("Escape"), false, true)).toEqual({ kind: "deselect" });
		expect(canvasKeyAction(key("Enter"), false, true)).toBeUndefined();
	});
});

describe("camera", () => {
	it("keeps the point under the pointer still while zooming", () => {
		const next = zoomAt({ x: 10, y: 20, zoom: 1 }, 2, { x: 110, y: 120 });
		// Board point (100, 100) was at (110, 120) and stays there.
		expect(100 * next.zoom + next.x).toBeCloseTo(110);
		expect(100 * next.zoom + next.y).toBeCloseTo(120);
	});

	it("fits content without blowing it up past maxZoom", () => {
		const camera = fitCamera({ x: 0, y: 0, width: 100, height: 100 }, { width: 1000, height: 800 });
		expect(camera.zoom).toBe(1);
		expect(camera.x).toBe(450);
		expect(camera.y).toBe(350);
	});
});

describe("areaOnFrame", () => {
	const frames = [
		{ id: "a", x: 0, y: 0, width: 100, height: 100 },
		{ id: "b", x: 200, y: 0, width: 100, height: 100 },
	];

	it("clips an area drawn from the empty board to the frame, in its own pixels", () => {
		expect(areaOnFrame(frames, { x: 150, y: -20, width: 100, height: 60 })).toEqual({
			frame: frames[1],
			rect: { x: 0, y: 0, width: 50, height: 40 },
		});
	});

	it("picks the frame the area covers most", () => {
		expect(areaOnFrame(frames, { x: 80, y: 10, width: 150, height: 20 })?.frame.id).toBe("b");
	});

	it("is null for an area that covers no frame", () => {
		expect(areaOnFrame(frames, { x: 110, y: 10, width: 80, height: 80 })).toBeNull();
	});
});

// The same places as backend canvas.nextPlace's tests, so the skeleton shown
// while a frame is drawn sits where the frame lands.
describe("nextCanvasFramePlace", () => {
	const placeAll = (sizes: Array<[number, number]>) => {
		const frames: Array<{ x: number; y: number; width: number; height: number }> = [];
		for (const [width, height] of sizes) {
			const { x, y } = nextCanvasFramePlace(frames, width, height);
			frames.push({ x, y, width, height });
		}
		return frames.map((frame) => [frame.x, frame.y]);
	};
	const repeat = (n: number, size: [number, number]) => Array.from({ length: n }, () => size);

	it("grows a balanced grid", () => {
		expect(placeAll(repeat(9, [720, 520]))).toEqual([[0, 0], [800, 0], [0, 600], [800, 600], [1600, 0], [1600, 600], [0, 1200], [800, 1200], [1600, 1200]]);
	});

	it("fills a row of phones before wrapping", () => {
		expect(placeAll(repeat(7, [390, 844]))).toEqual([[0, 0], [470, 0], [940, 0], [1410, 0], [1880, 0], [2350, 0], [0, 924]]);
	});

	it("fills a hole before growing the board", () => {
		const frames = [
			{ x: 0, y: 0, width: 720, height: 520 },
			{ x: 1600, y: 0, width: 720, height: 520 },
			{ x: 0, y: 600, width: 2320, height: 520 },
		];
		expect(nextCanvasFramePlace(frames, 720, 520)).toEqual({ x: 800, y: 0 });
	});

	it("skips spots past the board's edge", () => {
		expect(nextCanvasFramePlace([{ x: 0, y: 1_000_000, width: 1200, height: 100 }], 1200, 100)).toEqual({ x: 1280, y: 1_000_000 });
	});
});
