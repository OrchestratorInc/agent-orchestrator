// @vitest-environment node
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VoiceSettingsStore } from "./voice-settings-store";

let dir: string;
let file: string;

beforeEach(async () => {
	dir = await mkdtemp(path.join(os.tmpdir(), "ao-voice-settings-"));
	file = path.join(dir, "nested", "voice-settings.json");
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("VoiceSettingsStore", () => {
	it("reads defaults before anything is written", async () => {
		expect(await new VoiceSettingsStore(file).read()).toEqual({
			modelId: null,
			microphoneId: null,
			language: null,
		});
	});

	it("writes a partial change, merging over what is stored", async () => {
		const store = new VoiceSettingsStore(file);
		await store.write({ modelId: "base" });
		const after = await store.write({ microphoneId: "mic-2" });
		expect(after).toEqual({ modelId: "base", microphoneId: "mic-2", language: null });
		expect(await store.read()).toEqual(after);
	});

	it("writes valid pretty JSON with a trailing newline", async () => {
		await new VoiceSettingsStore(file).write({ modelId: "tiny" });
		const text = await readFile(file, "utf8");
		expect(text.endsWith("\n")).toBe(true);
		expect(JSON.parse(text)).toEqual({ modelId: "tiny", microphoneId: null, language: null });
	});

	it("falls back to defaults when the file is corrupt", async () => {
		const { mkdir } = await import("node:fs/promises");
		await mkdir(path.dirname(file), { recursive: true });
		await writeFile(file, "{not json", "utf8");
		expect(await new VoiceSettingsStore(file).read()).toEqual({
			modelId: null,
			microphoneId: null,
			language: null,
		});
	});
});
