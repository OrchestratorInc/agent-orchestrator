import { WHISPER_SAMPLE_RATE } from "../../shared/voice-audio";
import processorUrl from "./capture.worklet?worker&url";
import { listMicrophones, resolveMicrophoneId } from "../../shared/voice-microphones";


export type MicCapture = {
	/** The device actually opened. */
	deviceId: string | null;
	flush(): Promise<void>;
	close(): void;
};

export class MicrophoneError extends Error {
	constructor(
		message: string,
		readonly reason: "denied" | "missing" | "failed",
	) {
		super(message);
	}
}

/** The device to open for a stored choice: it while it exists, else the system default. */
export async function pickMicrophone(storedId: string | null): Promise<string | null> {
	const devices = await navigator.mediaDevices.enumerateDevices();
	const inputs = devices.filter((device) => device.kind === "audioinput");
	return resolveMicrophoneId(storedId, listMicrophones(inputs.map(({ deviceId, label }) => ({ deviceId, label }))));
}

/**
 * Opens a microphone as mono audio at Whisper's sample rate (Chromium
 * resamples) and calls `onChunk` with each batch of samples until closed.
 */
export async function openMicrophone(storedId: string | null, onChunk: (samples: Float32Array) => void): Promise<MicCapture> {
	if (!navigator.mediaDevices?.getUserMedia) throw new MicrophoneError("This window has no microphone access.", "failed");
	const deviceId = await pickMicrophone(storedId).catch(() => null);
	let stream: MediaStream;
	try {
		stream = await navigator.mediaDevices.getUserMedia({
			audio: {
				...(deviceId ? { deviceId: { exact: deviceId } } : {}),
				channelCount: 1,
				echoCancellation: true,
				noiseSuppression: true,
				autoGainControl: true,
			},
		});
	} catch (error) {
		const name = error instanceof DOMException ? error.name : "";
		if (name === "NotAllowedError" || name === "SecurityError")
			throw new MicrophoneError("Microphone access is blocked. Allow it for Orchestrator in your system's privacy settings.", "denied");
		if (name === "NotFoundError" || name === "OverconstrainedError")
			throw new MicrophoneError("No microphone was found. Connect one, or choose another in Settings › Voice.", "missing");
		throw new MicrophoneError("The microphone could not be opened.", "failed");
	}

	let context: AudioContext | undefined;
	const stopStream = () => {
		for (const track of stream.getTracks()) track.stop();
	};
	try {
		context = new AudioContext({ sampleRate: WHISPER_SAMPLE_RATE });
		await context.audioWorklet.addModule(processorUrl);
		const source = context.createMediaStreamSource(stream);
		const node = new AudioWorkletNode(context, "ao-capture", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
		let finishFlush: (() => void) | undefined;
		node.port.onmessage = (event: MessageEvent<Float32Array | "flushed">) => {
			if (event.data === "flushed") finishFlush?.();
			else onChunk(event.data);
		};
		// A silent output keeps the node in the rendered graph.
		const mute = context.createGain();
		mute.gain.value = 0;
		source.connect(node);
		node.connect(mute);
		mute.connect(context.destination);
		if (context.state === "suspended") await context.resume();
		return {
			deviceId,
			flush() {
				return new Promise<void>((resolve) => {
					const timeout = setTimeout(resolve, 500);
					finishFlush = () => {
						clearTimeout(timeout);
						resolve();
					};
					node.port.postMessage("flush");
				});
			},
			close() {
				finishFlush?.();
				node.port.onmessage = null;
				stopStream();
				void context?.close().catch(() => undefined);
			},
		};
	} catch {
		stopStream();
		void context?.close().catch(() => undefined);
		throw new MicrophoneError("The microphone could not be opened.", "failed");
	}
}
