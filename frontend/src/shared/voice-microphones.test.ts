// @vitest-environment node
import { describe, expect, it } from "vitest";
import { listMicrophones, resolveMicrophoneId } from "./voice-microphones";

describe("listMicrophones", () => {
	it("names unlabelled inputs and marks the system default", () => {
		const microphones = listMicrophones([
			{ deviceId: "default", label: "" },
			{ deviceId: "usb", label: "USB Mic" },
		]);
		expect(microphones).toEqual([
			{ deviceId: "default", label: "Microphone 1", isDefault: true },
			{ deviceId: "usb", label: "USB Mic", isDefault: false },
		]);
	});

	it("marks the first input as default when there is no `default` id", () => {
		const microphones = listMicrophones([{ deviceId: "a", label: "A" }]);
		expect(microphones[0].isDefault).toBe(true);
	});
});

describe("resolveMicrophoneId", () => {
	const microphones = listMicrophones([
		{ deviceId: "default", label: "Default" },
		{ deviceId: "usb", label: "USB Mic" },
	]);

	it("keeps a chosen microphone that still exists", () => {
		expect(resolveMicrophoneId("usb", microphones)).toBe("usb");
	});

	it("falls back to the system default when nothing is chosen or it is gone", () => {
		expect(resolveMicrophoneId(null, microphones)).toBe("default");
		expect(resolveMicrophoneId("gone", microphones)).toBe("default");
	});

	it("returns null when the machine has no inputs", () => {
		expect(resolveMicrophoneId("usb", [])).toBeNull();
	});
});
