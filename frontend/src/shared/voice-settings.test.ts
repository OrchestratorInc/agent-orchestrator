// @vitest-environment node
import { describe, expect, it } from "vitest";
import { coerceVoiceSettings, DEFAULT_VOICE_SETTINGS } from "./voice-settings";

describe("coerceVoiceSettings", () => {
	it("returns defaults for anything that is not an object", () => {
		expect(coerceVoiceSettings(undefined)).toEqual(DEFAULT_VOICE_SETTINGS);
		expect(coerceVoiceSettings("nope")).toEqual(DEFAULT_VOICE_SETTINGS);
		expect(coerceVoiceSettings(null)).toEqual(DEFAULT_VOICE_SETTINGS);
	});

	it("keeps known values", () => {
		expect(
			coerceVoiceSettings({ modelId: "small", microphoneId: "mic-1", language: "de-DE" }),
		).toEqual({ modelId: "small", microphoneId: "mic-1", language: "de-DE" });
	});

	it("drops an unknown model and empty strings", () => {
		expect(
			coerceVoiceSettings({ modelId: "huge", microphoneId: "", language: 42 }),
		).toEqual({ modelId: null, microphoneId: null, language: null });
	});
});
