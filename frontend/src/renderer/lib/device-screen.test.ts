// @vitest-environment node
import { describe, expect, it } from "vitest";
import { encodeFold, foldPose, rawPoint, readHubMessage, screenTurn, type ScreenConfig } from "./device-screen";

const frame = (tag: number, body: unknown) => {
	const json = new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body));
	const out = new Uint8Array(json.length + 1);
	out[0] = tag;
	out.set(json, 1);
	return out.buffer;
};

const portrait: ScreenConfig = { width: 1100, height: 1600, orientation: "portrait", framesUpright: false, foldable: false };

describe("device screen", () => {
	it("reads the hub's screen config and fold answers, and nothing else", () => {
		const opened = readHubMessage(
			frame(130, { width: 1126, height: 1600, orientation: "landscape_left", screenId: 3, supportsHingeAngle: true, hingeAngle: 0, observedDeviceState: { hingeAngle: 180 } }),
		);
		expect(opened).toEqual({ kind: "config", config: { width: 1126, height: 1600, orientation: "landscape_left", screenId: 3, framesUpright: false, foldable: true, hingeAngle: 180 } });
		expect(readHubMessage(frame(130, { width: 1206, height: 2622, orientation: "portrait" }))).toEqual({
			kind: "config",
			config: { width: 1206, height: 2622, orientation: "portrait", screenId: undefined, framesUpright: false, foldable: false, hingeAngle: undefined },
		});
		expect(readHubMessage(frame(144, { requestId: 2, ok: false, error: "Simulator could not change the device pose." }))).toEqual({
			kind: "fold",
			requestId: 2,
			ok: false,
			error: "Simulator could not change the device pose.",
		});
		expect(readHubMessage(frame(131, {}))).toBeUndefined();
		expect(readHubMessage(frame(130, "not json"))).toBeUndefined();
		expect(readHubMessage(frame(130, { width: 0, height: 0 }))).toBeUndefined();
		expect(readHubMessage('{"type":"touch"}')).toBeUndefined();
	});

	it("turns the picture only when the frames arrive the wrong way up, as the hub's viewer does", () => {
		expect(screenTurn(undefined)).toBe(0);
		expect(screenTurn(portrait)).toBe(0);
		expect(screenTurn({ ...portrait, orientation: "landscape_left" })).toBe(90);
		expect(screenTurn({ ...portrait, orientation: "landscape_right" })).toBe(-90);
		expect(screenTurn({ ...portrait, orientation: "portrait_upside_down" })).toBe(180);
		// Frames that already arrive landscape, or are said to be upright, stay as they come.
		expect(screenTurn({ ...portrait, orientation: "landscape_left", width: 1600, height: 1100 })).toBe(0);
		expect(screenTurn({ ...portrait, orientation: "landscape_left", framesUpright: true })).toBe(0);
	});

	it("maps a point on the turned picture back to the stream's frame", () => {
		expect(rawPoint(0, 0.2, 0.7)).toEqual({ x: 0.2, y: 0.7 });
		// Turned clockwise: the picture's top-right corner is the frame's top-left.
		expect(rawPoint(90, 1, 0)).toEqual({ x: 0, y: 0 });
		expect(rawPoint(90, 0.25, 0.5)).toEqual({ x: 0.5, y: 0.75 });
		expect(rawPoint(-90, 0, 1)).toEqual({ x: 0, y: 0 });
		expect(rawPoint(180, 1, 1)).toEqual({ x: 0, y: 0 });
	});

	it("names the fold pose from the hinge, and none part way or for a device that does not fold", () => {
		const duo = { ...portrait, foldable: true };
		expect(foldPose({ ...duo, hingeAngle: 0 })).toBe("closed");
		expect(foldPose({ ...duo, hingeAngle: 180 })).toBe("open");
		expect(foldPose({ ...duo, hingeAngle: 90 })).toBeUndefined();
		expect(foldPose({ ...portrait, hingeAngle: 180 })).toBeUndefined();
		expect(foldPose(undefined)).toBeUndefined();
	});

	it("asks the hub for a pose by id", () => {
		const bytes = encodeFold(3, "open");
		expect(bytes[0]).toBe(16);
		expect(JSON.parse(new TextDecoder().decode(bytes.subarray(1)))).toEqual({ requestId: 3, command: { control: "pose", value: "open" } });
	});
});
