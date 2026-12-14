// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { DictationMessage } from "../../shared/dictation";
import type { DictationTransport } from "../../shared/dictation-ipc";
import { cleanTranscript } from "../../shared/voice-audio";
import { DEFAULT_VOICE_SETTINGS, type VoiceSettings } from "../../shared/voice-settings";
import { createDictationRouter, createLocalDictation, usesLocalDictation, type LocalDictationDeps } from "./local-dictation";

/** Half a second of speech-loud audio at 16 kHz. */
const speech = () => new Float32Array(8000).fill(0.2);

function setup(overrides: Partial<LocalDictationDeps> = {}, settings: Partial<VoiceSettings> = { modelId: "base" }) {
	let onChunk: ((samples: Float32Array) => void) | null = null;
	let tick: (() => void) | null = null;
	const close = vi.fn();
	const deps: LocalDictationDeps = {
		getSettings: async () => ({ ...DEFAULT_VOICE_SETTINGS, ...settings }),
		systemLanguage: () => "en-US",
		isDownloaded: async () => true,
		openMicrophone: vi.fn(async (_id, chunk) => {
			onChunk = chunk;
			return { close };
		}),
		warm: async () => undefined,
		transcribe: vi.fn(async (_repo, audio: Float32Array) => `heard ${audio.length}`),
		setInterval: (callback) => {
			tick = callback;
			return 1;
		},
		clearInterval: () => {
			tick = null;
		},
		...overrides,
	};
	const transport = createLocalDictation(deps);
	const events: DictationMessage[] = [];
	transport.onEvent((event) => events.push(event));
	const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
	return {
		deps,
		transport,
		events,
		close,
		flush,
		speak: () => onChunk?.(speech()),
		tick: () => tick?.(),
		types: () => events.map((event) => event.type),
	};
}

describe("createLocalDictation", () => {
	it("includes the last buffered samples when stopping", async () => {
		const run = setup({
			openMicrophone: async (_, chunk) => ({
				close: () => undefined,
				flush: async () => {
					chunk(speech());
					chunk(new Float32Array(768).fill(0.2));
				},
			}),
		});
		await run.transport.start(1);
		await run.flush();
		await run.transport.stop();
		expect(run.events.at(-1)).toMatchObject({ type: "end", text: "heard 8768" });
	});

	it("listens, streams partial text and ends with the final wording", async () => {
		const run = setup();
		await run.transport.start(7);
		await run.flush();
		expect(run.types()).toEqual(["listening"]);
		expect(run.deps.openMicrophone).toHaveBeenCalledWith(null, expect.any(Function));

		run.speak();
		run.tick();
		await run.flush();
		expect(run.events.at(-1)).toEqual({ type: "text", text: "heard 8000", run: 7 });

		run.speak();
		await run.transport.stop();
		expect(run.close).toHaveBeenCalled();
		expect(run.types().slice(-2)).toEqual(["finishing", "end"]);
		expect(run.events.at(-1)).toEqual({ type: "end", text: "heard 16000", run: 7 });
		expect(run.events.every((event) => event.run === 7)).toBe(true);
	});

	it("sends a level per 10 ms of captured audio", async () => {
		const run = setup();
		await run.transport.start(1);
		await run.flush();
		run.speak();
		const levels = run.events.find((event) => event.type === "levels");
		expect(levels && levels.type === "levels" ? levels.values : []).toHaveLength(50);
	});

	it("ends with an error when no model is chosen, without opening the mic", async () => {
		const run = setup({}, { modelId: null });
		await run.transport.start(2);
		await run.flush();
		expect(run.events).toEqual([{ type: "error", message: expect.stringContaining("Settings › Voice"), run: 2 }]);
		expect(run.deps.openMicrophone).not.toHaveBeenCalled();
	});

	it("asks for a download when the model is not cached", async () => {
		const run = setup({ isDownloaded: async () => false });
		await run.transport.start(3);
		await run.flush();
		expect(run.events[0]).toMatchObject({ type: "error", message: expect.stringContaining("Download") });
	});

	it("reports a blocked microphone", async () => {
		const run = setup({ openMicrophone: async () => Promise.reject(new Error("Microphone access is blocked.")) });
		await run.transport.start(4);
		await run.flush();
		expect(run.events).toEqual([{ type: "error", message: "Microphone access is blocked.", run: 4 }]);
	});

	it("does not transcribe silence", async () => {
		const run = setup();
		await run.transport.start(5);
		await run.flush();
		await run.transport.stop();
		expect(run.deps.transcribe).not.toHaveBeenCalled();
		expect(run.events.at(-1)).toEqual({ type: "end", text: "", run: 5 });
	});

	it("tells the running dictation it was superseded when another starts", async () => {
		const run = setup();
		await run.transport.start(1);
		await run.flush();
		await run.transport.start(2);
		await run.flush();
		expect(run.events).toContainEqual({ type: "superseded", run: 1 });
		expect(run.close).toHaveBeenCalledTimes(1);
		expect(run.events.at(-1)).toEqual({ type: "listening", run: 2 });
	});

	it("goes quiet on cancel", async () => {
		const run = setup();
		await run.transport.start(1);
		await run.flush();
		const before = run.events.length;
		await run.transport.cancel();
		run.speak();
		await run.transport.stop();
		expect(run.close).toHaveBeenCalled();
		expect(run.events).toHaveLength(before);
	});
});

describe("cleanTranscript", () => {
	it("drops the tags Whisper writes for silence and noise", () => {
		expect(cleanTranscript("[BLANK_AUDIO]")).toBe("");
		expect(cleanTranscript(" Hello (music) there [Applause] ")).toBe("Hello there");
	});
});

describe("dictation engine routing", () => {
	const fakeTransport = (): DictationTransport => ({
		start: vi.fn(async () => true),
		stop: vi.fn(async () => undefined),
		cancel: vi.fn(async () => undefined),
		onEvent: vi.fn(() => () => undefined),
	});

	it("keeps the macOS recognizer until a model is chosen, and is always local elsewhere", () => {
		expect(usesLocalDictation(DEFAULT_VOICE_SETTINGS, true)).toBe(false);
		expect(usesLocalDictation({ ...DEFAULT_VOICE_SETTINGS, modelId: "base" }, true)).toBe(true);
		expect(usesLocalDictation(DEFAULT_VOICE_SETTINGS, false)).toBe(true);
	});

	it.each(["stop", "cancel"] as const)("does not start an engine after %s during selection", async (action) => {
		const native = fakeTransport();
		const local = fakeTransport();
		const router = createDictationRouter(native, local, async () => true);
		const starting = router.start(1);
		await router[action]();
		expect(await starting).toBe(false);
		expect(local.start).not.toHaveBeenCalled();
		expect(native.start).not.toHaveBeenCalled();
	});

	it("runs on the chosen engine, cancels the other on a switch, and listens to both", async () => {
		const native = fakeTransport();
		const local = fakeTransport();
		let useLocal = true;
		const router = createDictationRouter(native, local, async () => useLocal);
		router.onEvent(() => undefined);
		expect(native.onEvent).toHaveBeenCalled();
		expect(local.onEvent).toHaveBeenCalled();

		await router.start(1);
		await router.stop();
		expect(local.start).toHaveBeenCalledWith(1);
		expect(local.stop).toHaveBeenCalled();
		expect(native.start).not.toHaveBeenCalled();

		useLocal = false;
		await router.start(2);
		expect(local.cancel).toHaveBeenCalled();
		expect(native.start).toHaveBeenCalledWith(2);
	});
});
