// The microphone capture processor (see mic-capture). It runs in the
// AudioWorkletGlobalScope, whose types the renderer's "DOM" lib lacks, so the
// few globals it uses are declared here. Bundled as its own file (`?worker&url`)
// so the packaged app's script-src 'self' admits it; a blob: module would not be.

declare const sampleRate: number;
declare class AudioWorkletProcessor {
	readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;

/** Batches about 50 ms per message so the page is not woken 125 times a second. */
const BATCH_SECONDS = 0.05;

class AoCapture extends AudioWorkletProcessor {
	private parts: Float32Array[] = [];
	private size = 0;

	private stopped = false;

	constructor() {
		super();
		this.port.onmessage = ({ data }) => {
			if (data !== "flush") return;
			this.stopped = true;
			this.flush();
			this.port.postMessage("flushed");
		};
	}

	process(inputs: Float32Array[][]): boolean {
		if (this.stopped) return false;
		const channel = inputs[0]?.[0];
		if (!channel) return true;
		this.parts.push(channel.slice());
		this.size += channel.length;
		if (this.size >= sampleRate * BATCH_SECONDS) this.flush();
		return true;
	}

	private flush() {
		if (!this.size) return;
		const out = new Float32Array(this.size);
		let offset = 0;
		for (const part of this.parts) {
			out.set(part, offset);
			offset += part.length;
		}
		this.port.postMessage(out, [out.buffer]);
		this.parts = [];
		this.size = 0;
	}
}

registerProcessor("ao-capture", AoCapture);
