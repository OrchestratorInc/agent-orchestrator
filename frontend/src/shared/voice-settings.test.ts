// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { VoiceSettingsStore } from "../main/voice-settings-store";
import { hasModelWeights, isRepoFile } from "../renderer/voice/model-cache";
import { listMicrophones, resolveMicrophoneId } from "./voice-microphones";
import {
	coerceVoiceSettings,
	DEFAULT_VOICE_SETTINGS,
	isValidRepoId,
	resolveVoiceRepo,
	whisperLanguage,
} from "./voice-settings";

describe("coerceVoiceSettings", () => {
	it("keeps known values and a custom model's repo", () => {
		expect(coerceVoiceSettings({ modelId: "small", microphoneId: "mic-1", language: "de-DE" })).toEqual({
			modelId: "small",
			customRepo: null,
			microphoneId: "mic-1",
			language: "de-DE",
		});
		expect(coerceVoiceSettings({ modelId: "custom", customRepo: " me/whisper-x " })).toMatchObject({
			modelId: "custom",
			customRepo: "me/whisper-x",
		});
	});

	it("drops anything malformed", () => {
		expect(coerceVoiceSettings("nope")).toEqual(DEFAULT_VOICE_SETTINGS);
		expect(coerceVoiceSettings({ modelId: "huge", customRepo: "../etc", microphoneId: "", language: 42 })).toEqual(
			DEFAULT_VOICE_SETTINGS,
		);
	});
});

describe("isValidRepoId", () => {
	// The id becomes part of the Hugging Face download URL.
	it("accepts owner/name and rejects paths, URLs and traversal", () => {
		expect(isValidRepoId("onnx-community/whisper-base.en")).toBe(true);
		expect(isValidRepoId("whisper")).toBe(false);
		expect(isValidRepoId("a/b/c")).toBe(false);
		expect(isValidRepoId("https://huggingface.co/a/b")).toBe(false);
		expect(isValidRepoId("a/..b")).toBe(false);
	});
});

describe("resolveVoiceRepo and whisperLanguage", () => {
	it("uses the English-only build for English, the multilingual one otherwise", () => {
		expect(resolveVoiceRepo({ ...DEFAULT_VOICE_SETTINGS, modelId: "base" }, "en-US")).toBe("onnx-community/whisper-base.en");
		expect(resolveVoiceRepo({ ...DEFAULT_VOICE_SETTINGS, modelId: "base" }, "hi-IN")).toBe("onnx-community/whisper-base");
		// Medium has no English-only build.
		expect(resolveVoiceRepo({ ...DEFAULT_VOICE_SETTINGS, modelId: "medium" }, "en-US")).toBe("onnx-community/whisper-medium");
	});

	it("returns the custom repo, or null when nothing usable is chosen", () => {
		expect(resolveVoiceRepo({ ...DEFAULT_VOICE_SETTINGS, modelId: "custom", customRepo: "me/w" }, "en")).toBe("me/w");
		expect(resolveVoiceRepo({ ...DEFAULT_VOICE_SETTINGS, modelId: "custom" }, "en")).toBeNull();
		expect(resolveVoiceRepo(DEFAULT_VOICE_SETTINGS, "en")).toBeNull();
	});

	it("passes Whisper a base language code, and none to an English-only build", () => {
		expect(whisperLanguage("onnx-community/whisper-base.en", "en-US")).toBeNull();
		expect(whisperLanguage("onnx-community/whisper-base", "de-DE")).toBe("de");
		expect(whisperLanguage("onnx-community/whisper-base", "nb-NO")).toBe("no");
		expect(whisperLanguage("onnx-community/whisper-base", null)).toBeNull();
	});
});

describe("resolveMicrophoneId", () => {
	const microphones = listMicrophones([
		{ deviceId: "default", label: "" },
		{ deviceId: "usb", label: "USB mic" },
	]);

	it("keeps a chosen microphone and falls back to the default once it is unplugged", () => {
		expect(resolveMicrophoneId("usb", microphones)).toBe("usb");
		expect(resolveMicrophoneId("gone", microphones)).toBe("default");
		expect(resolveMicrophoneId(null, [])).toBeNull();
	});
});

describe("model cache", () => {
	const repo = "onnx-community/whisper-base.en";
	const weights = `https://huggingface.co/${repo}/resolve/main/onnx/encoder_model_quantized.onnx`;
	const config = `https://huggingface.co/${repo}/resolve/main/config.json`;

	it("counts a model as downloaded only with its own ONNX weights", () => {
		expect(hasModelWeights([config], repo)).toBe(false);
		expect(hasModelWeights([config, weights], repo)).toBe(true);
		// Deleting the multilingual model must not touch the English one.
		expect(isRepoFile(weights, "onnx-community/whisper-base")).toBe(false);
	});
});

describe("VoiceSettingsStore", () => {
	it("preserves overlapping changes after a failed write", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-voice-settings-"));
		try {
			const file = path.join(dir, "voice-settings.json");
			const store = new VoiceSettingsStore(file);
			await mkdir(file);
			await expect(store.write({ microphoneId: "usb" })).rejects.toThrow();
			await rm(file, { recursive: true });

			const [, latest] = await Promise.all([store.write({ modelId: "small" }), store.write({ language: "de-DE" })]);
			expect(latest).toEqual({ ...DEFAULT_VOICE_SETTINGS, modelId: "small", language: "de-DE" });
			expect(await store.read()).toEqual(latest);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("merges partial writes and falls back to defaults on a corrupt file", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-voice-settings-"));
		try {
			const file = path.join(dir, "nested", "voice-settings.json");
			const store = new VoiceSettingsStore(file);
			await store.write({ modelId: "base" });
			expect(await store.write({ microphoneId: "usb" })).toEqual({ ...DEFAULT_VOICE_SETTINGS, modelId: "base", microphoneId: "usb" });

			await mkdir(path.dirname(file), { recursive: true });
			await writeFile(file, "{not json", "utf8");
			expect(await store.read()).toEqual(DEFAULT_VOICE_SETTINGS);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
