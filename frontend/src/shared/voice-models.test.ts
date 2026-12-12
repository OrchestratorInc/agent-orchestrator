// @vitest-environment node
import { describe, expect, it } from "vitest";
import { findVoiceModel, formatBytes, repoForLocale, VOICE_MODELS } from "./voice-models";

describe("voice model catalog", () => {
	it("has unique ids and positive sizes", () => {
		const ids = VOICE_MODELS.map((model) => model.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const model of VOICE_MODELS) expect(model.sizeBytes).toBeGreaterThan(0);
	});

	it("sizes grow with the model name", () => {
		const sizes = VOICE_MODELS.map((model) => model.sizeBytes);
		expect([...sizes].sort((a, b) => a - b)).toEqual(sizes);
	});

	it("finds a model by id and ignores unknown ones", () => {
		expect(findVoiceModel("base")?.label).toBe("Base");
		expect(findVoiceModel("nope")).toBeUndefined();
		expect(findVoiceModel(null)).toBeUndefined();
	});
});

describe("repoForLocale", () => {
	const base = findVoiceModel("base")!;

	it("uses the English build for English or an unknown locale", () => {
		expect(repoForLocale(base, "en-US")).toBe("onnx-community/whisper-base.en");
		expect(repoForLocale(base, "en")).toBe("onnx-community/whisper-base.en");
		expect(repoForLocale(base, null)).toBe("onnx-community/whisper-base.en");
	});

	it("uses the multilingual build for other languages", () => {
		expect(repoForLocale(base, "de-DE")).toBe("onnx-community/whisper-base");
		expect(repoForLocale(base, "en-GB")).toBe("onnx-community/whisper-base.en");
	});

	it("falls back to the multilingual build when a model has no English one", () => {
		const medium = findVoiceModel("medium")!;
		expect(repoForLocale(medium, "en-US")).toBe("onnx-community/whisper-medium");
	});
});

describe("formatBytes", () => {
	it("reads a size in the largest fitting unit", () => {
		expect(formatBytes(0)).toBe("0 B");
		expect(formatBytes(512)).toBe("512 B");
		expect(formatBytes(78_000_000)).toBe("74.4 MB");
		expect(formatBytes(1_530_000_000)).toBe("1.4 GB");
	});

	it("does not print nonsense for bad input", () => {
		expect(formatBytes(Number.NaN)).toBe("0 B");
		expect(formatBytes(-5)).toBe("0 B");
	});
});
