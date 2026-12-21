import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkDictationInput, probeMicrophone } from "./dictation-preflight";

const microphone = vi.fn();
const enumerate = vi.fn();

function audioContext(sampleRate: number, refuse = false) {
	return class {
		state = "running";
		sampleRate = sampleRate;
		constructor() {
			if (refuse) throw new Error("no audio server");
		}
		close = vi.fn(async () => {
			this.state = "closed";
		});
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	enumerate.mockResolvedValue([{ kind: "audioinput", deviceId: "mic-1", label: "Built-in" }]);
	microphone.mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] });
	Object.defineProperty(navigator, "mediaDevices", {
		value: { getUserMedia: microphone, enumerateDevices: enumerate },
		configurable: true,
	});
	vi.stubGlobal("AudioContext", audioContext(16000));
});
afterEach(() => vi.unstubAllGlobals());

it("passes when a microphone exists and the context records at 16 kHz", async () => {
	await expect(checkDictationInput({ context: true })).resolves.toEqual({ ok: true });
});

it("explains a missing microphone before recording", async () => {
	enumerate.mockResolvedValue([{ kind: "audiooutput", deviceId: "speaker", label: "Speakers" }]);
	const result = await checkDictationInput({ context: true });
	expect(result).toEqual({ ok: false, message: expect.stringContaining("No microphone was found") });
	await expect(probeMicrophone()).resolves.toEqual({ ok: true });
	microphone.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
	await expect(probeMicrophone()).resolves.toEqual({ ok: false, message: expect.stringContaining("Allow microphone access") });
});

it("explains an audio server that cannot record at 16 kHz", async () => {
	vi.stubGlobal("AudioContext", audioContext(48000));
	const result = await checkDictationInput({ context: true });
	expect(result).toEqual({ ok: false, message: expect.stringContaining("48 kHz, not 16 kHz") });
	vi.stubGlobal("AudioContext", audioContext(16000, true));
	expect(await checkDictationInput({ context: true })).toEqual({
		ok: false,
		message: expect.stringContaining("no audio system"),
	});
});
