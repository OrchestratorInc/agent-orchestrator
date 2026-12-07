import type { BrowserLiveFrame } from "./browser-live-types";

type DebuggerLike = {
	on(event: "message", listener: (event: unknown, method: string, params: Record<string, unknown>) => void): unknown;
	off?(event: "message", listener: (event: unknown, method: string, params: Record<string, unknown>) => void): unknown;
	removeListener?(event: "message", listener: (event: unknown, method: string, params: Record<string, unknown>) => void): unknown;
	sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>;
};

/** How the phone wants the stream: JPEG quality and a frame-rate cap. */
export type BrowserStreamQuality = { quality: number; maxFps: number };

const DEFAULT_QUALITY = 70;
// A frame the daemon never reports written is acked anyway after this long:
// the stream slows down under backpressure, it never stops.
const ACK_TIMEOUT_MS = 1_000;

function clamp(value: unknown, min: number, max: number, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
}

export class BrowserScreencast {
	private sequence = 0n;
	private stopped = false;
	private lastFrameAt = 0;
	private fallbackTimer?: ReturnType<typeof setInterval>;
	private fallbackPending = false;
	private fallbackDelay = 500;
	private lastJPEG?: Buffer;
	private inputGeneration = 0;
	private quality = DEFAULT_QUALITY;
	// Whether the screencast is running at this.quality: a failed restart
	// leaves it stopped, and the same quality asked again must restart it.
	private capturing = false;
	private minFrameMs = 0;
	// Set once the daemon first reports a frame written to the phone: from then
	// on each frame's ack waits for it (an older daemon never reports).
	private backpressure = false;
	private lastWritten = 0n;
	// Frames Chromium waits on (it keeps two in flight), acked in order: each
	// once the phone has it and the frame cap allows, or after ACK_TIMEOUT_MS.
	private pendingAcks: { sessionId: number; sequence: bigint; emittedAt: number }[] = [];
	private lastAckAt = 0;
	private ackTimer?: ReturnType<typeof setTimeout>;
	private readonly listener: (event: unknown, method: string, params: Record<string, unknown>) => void;

	constructor(
		private readonly debug: DebuggerLike,
		private readonly emit: (frame: BrowserLiveFrame) => void,
		private readonly fail: (code: string, message: string) => void,
		private readonly viewport: () => { width: number; height: number } = () => ({ width: 1280, height: 720 }),
		private readonly needsHiddenPaint: () => boolean = () => true,
		// Where frame numbers continue from: a capture that replaces another for
		// the same stream keeps one sequence, so a late "written" report for the
		// old capture's frames can't pass the new capture's unwritten ones.
		startSequence = 0n,
	) {
		this.sequence = startSequence;
		this.listener = (_event, method, params) => {
			if (method !== "Page.screencastFrame" || this.stopped) return;
			void this.consume(params);
		};
	}

	async start(): Promise<void> {
		this.debug.on("message", this.listener);
		try {
			await this.debug.sendCommand("Page.enable");
			await this.startCapture();
			this.capturing = true;
			if (!this.stopped) {
				this.lastFrameAt = Date.now();
				this.fallbackTimer = setInterval(() => void this.captureHiddenFrame(), 500);
				this.fallbackTimer.unref?.();
			}
		} catch (error) {
			this.removeListener();
			throw error;
		}
	}

	private startCapture(): Promise<unknown> {
		return this.debug.sendCommand("Page.startScreencast", {
			format: "jpeg",
			quality: this.quality,
			maxWidth: 1280,
			maxHeight: 720,
			everyNthFrame: 1,
		});
	}

	/** The phone's quality and frame-rate cap, kept within bounds; capture restarts at the new quality. */
	async setQuality(next: Partial<BrowserStreamQuality>): Promise<void> {
		const quality = clamp(next.quality, 40, 80, this.quality);
		const maxFps = clamp(next.maxFps, 5, 30, 30);
		this.minFrameMs = Math.round(1_000 / maxFps);
		if ((quality === this.quality && this.capturing) || this.stopped) {
			this.quality = quality;
			return;
		}
		this.quality = quality;
		// Frames Chromium waits on would be lost with the old capture.
		this.releaseAllAcks();
		this.capturing = false;
		await this.debug.sendCommand("Page.stopScreencast").catch(() => undefined);
		if (this.stopped) return;
		await this.startCapture();
		this.capturing = true;
	}

	/** The last frame number this capture handed out. */
	get lastSequence(): bigint {
		return this.sequence;
	}

	/** The daemon wrote frame `sequence` to the phone. */
	frameWritten(sequence: bigint): void {
		this.backpressure = true;
		if (sequence > this.lastWritten) this.lastWritten = sequence;
		this.pumpAcks();
	}

	async stop(): Promise<void> {
		if (this.stopped) return;
		this.stopped = true;
		if (this.ackTimer) clearTimeout(this.ackTimer);
		this.ackTimer = undefined;
		this.pendingAcks = [];
		if (this.fallbackTimer) clearInterval(this.fallbackTimer);
		this.fallbackTimer = undefined;
		this.removeListener();
		try {
			await this.debug.sendCommand("Page.stopScreencast");
		} catch {
			// The tab/debugger may already be gone; local teardown still wins.
		}
	}

	// Input wakes a backed-off hidden page on the next capture tick.
	requestFrame(): void {
		this.inputGeneration += 1;
		this.fallbackDelay = 500;
		this.lastFrameAt = Date.now() - 500;
	}

	private removeListener() {
		if (this.debug.off) this.debug.off("message", this.listener);
		else this.debug.removeListener?.("message", this.listener);
	}

	// Chromium stops screencast events when a native surface is hidden or its
	// window is minimized. Request a clipped paint without unhiding the view,
	// with at most one screenshot in flight.
	private async captureHiddenFrame(): Promise<void> {
		// Visible surfaces already publish on repaint. Capturing a scaled clip
		// there can disturb Chromium's on-screen compositor after idle periods.
		if (this.stopped || !this.needsHiddenPaint() || this.fallbackPending || Date.now() - this.lastFrameAt < this.fallbackDelay) return;
		this.fallbackPending = true;
		const inputGeneration = this.inputGeneration;
		try {
			const { width, height } = this.viewport();
			const scale = Math.min(1, 1280 / width, 720 / height);
			const metrics = await this.debug.sendCommand("Page.getLayoutMetrics") as {
				cssVisualViewport?: { pageX: number; pageY: number };
			};
			if (this.stopped || !this.needsHiddenPaint()) return;
			const x = metrics?.cssVisualViewport?.pageX ?? 0;
			const y = metrics?.cssVisualViewport?.pageY ?? 0;
			const result = await this.debug.sendCommand("Page.captureScreenshot", {
				format: "jpeg", quality: this.quality, fromSurface: true,
				captureBeyondViewport: true,
				clip: { x, y, width, height, scale },
			}) as { data?: string };
			if (!this.stopped && typeof result?.data === "string") {
				const changed = this.emitJPEG(result.data);
				if (inputGeneration === this.inputGeneration) {
					this.fallbackDelay = changed ? 500 : Math.min(5000, this.fallbackDelay * 2);
					this.lastFrameAt = Date.now();
				}
			}
		} catch {
			// Navigation or teardown can temporarily remove the capture target.
			// Retry on the next tick; the stream owner reports target closure.
		} finally {
			this.fallbackPending = false;
		}
	}

	private emitJPEG(encoded: string): boolean {
		if (this.stopped) return false;
		const jpeg = Buffer.from(encoded, "base64");
		if (jpeg.byteLength === 0 || jpeg.byteLength > 2 << 20) throw new Error("Browser frame is empty or too large");
		if (this.lastJPEG?.equals(jpeg)) return false;
		const dimensions = jpegDimensions(jpeg);
		this.lastJPEG = jpeg;
		this.fallbackDelay = 500;
		this.sequence += 1n;
		this.lastFrameAt = Date.now();
		this.emit({
			sequence: this.sequence,
			capturedAtMs: BigInt(Date.now()),
			width: dimensions.width,
			height: dimensions.height,
			jpeg,
		});
		return true;
	}

	private async consume(params: Record<string, unknown>): Promise<void> {
		const sessionId = typeof params.sessionId === "number" ? params.sessionId : undefined;
		if (sessionId === undefined) return;
		let sent = false;
		try {
			// Only a changed frame resets backoff. Screenshot-triggered repaints
			// can arrive after the screenshot promise settles with identical data.
			sent = this.emitJPEG(typeof params.data === "string" ? params.data : "");
		} catch (error) {
			this.fail("BROWSER_CAPTURE_INVALID_FRAME", error instanceof Error ? error.message : "Browser frame was invalid");
		}
		// Nothing went to the phone: nothing to wait for.
		if (!sent || (!this.backpressure && this.minFrameMs === 0)) return this.ack(sessionId);
		this.pendingAcks.push({ sessionId, sequence: this.sequence, emittedAt: Date.now() });
		this.pumpAcks();
	}

	// Acks every frame in flight that may go now, in order, then waits for the
	// next one's turn: the frame cap, the phone having it, or the timeout.
	private pumpAcks(): void {
		if (this.ackTimer) clearTimeout(this.ackTimer);
		this.ackTimer = undefined;
		while (this.pendingAcks.length && !this.stopped) {
			const head = this.pendingAcks[0]!;
			const now = Date.now();
			const timeoutAt = head.emittedAt + ACK_TIMEOUT_MS;
			const capAt = Math.max(head.emittedAt, this.lastAckAt) + this.minFrameMs;
			const waitingForPhone = this.backpressure && this.lastWritten < head.sequence;
			if (now < timeoutAt && (waitingForPhone || now < capAt)) {
				const at = waitingForPhone ? timeoutAt : Math.min(capAt, timeoutAt);
				this.ackTimer = setTimeout(() => this.pumpAcks(), at - now);
				this.ackTimer.unref?.();
				return;
			}
			this.pendingAcks.shift();
			this.lastAckAt = now;
			void this.ack(head.sessionId);
		}
	}

	private releaseAllAcks(): void {
		if (this.ackTimer) clearTimeout(this.ackTimer);
		this.ackTimer = undefined;
		for (const pending of this.pendingAcks.splice(0)) void this.ack(pending.sessionId);
	}

	private async ack(sessionId: number): Promise<void> {
		try {
			await this.debug.sendCommand("Page.screencastFrameAck", { sessionId });
		} catch {
			// A detached target will be handled by the owning browser lifecycle.
		}
	}
}

export function jpegDimensions(data: Buffer): { width: number; height: number } {
	if (data.byteLength < 4 || data[0] !== 0xff || data[1] !== 0xd8) throw new Error("Browser frame is not JPEG");
	let offset = 2;
	while (offset + 8 < data.byteLength) {
		if (data[offset] !== 0xff) { offset += 1; continue; }
		const marker = data[offset + 1];
		offset += 2;
		if (marker === 0xd8 || marker === 0xd9) continue;
		if (offset + 2 > data.byteLength) break;
		const length = data.readUInt16BE(offset);
		if (length < 2 || offset + length > data.byteLength) break;
		if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
			const height = data.readUInt16BE(offset + 3);
			const width = data.readUInt16BE(offset + 5);
			if (width < 1 || height < 1) break;
			return { width, height };
		}
		offset += length;
	}
	throw new Error("Browser JPEG dimensions are unavailable");
}
