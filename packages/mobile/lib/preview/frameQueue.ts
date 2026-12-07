// The browser stream's frames on their way to the screen: one decoding, and
// at most the newest one waiting behind it. A frame that arrives while another
// decodes replaces the one waiting, so a fast page on a slow phone drops frames
// rather than queueing them, and memory stays bounded.
//
// An image that never reports (no onLoad, no onError) must not freeze the
// picture: a frame decoding longer than DECODE_TIMEOUT_MS counts as done, the
// same rule the desktop uses for a frame the daemon never reports written.
export const DECODE_TIMEOUT_MS = 1_000;

export class FrameQueue<T> {
	private decoding = false;
	private waiting: { frame: T } | null = null;
	private droppedFrames = 0;
	private timeout?: ReturnType<typeof setTimeout>;

	constructor(private readonly show: (frame: T) => void) {}

	push(frame: T): void {
		if (!this.decoding) {
			this.decoding = true;
			this.present(frame);
			return;
		}
		if (this.waiting) this.droppedFrames++;
		this.waiting = { frame };
	}

	/** The frame shown last has decoded: show the newest one waiting, if any. */
	decoded(): void {
		this.clearTimeout();
		const next = this.waiting;
		this.waiting = null;
		if (!next) {
			this.decoding = false;
			return;
		}
		this.present(next.frame);
	}

	/** A new stream: whatever was decoding or waiting belongs to the old one. */
	reset(): void {
		this.clearTimeout();
		this.decoding = false;
		this.waiting = null;
	}

	private present(frame: T): void {
		this.clearTimeout();
		this.timeout = setTimeout(() => {
			this.timeout = undefined;
			this.decoded();
		}, DECODE_TIMEOUT_MS);
		this.show(frame);
	}

	private clearTimeout(): void {
		if (this.timeout !== undefined) clearTimeout(this.timeout);
		this.timeout = undefined;
	}

	pending(): number {
		return this.waiting ? 1 : 0;
	}

	dropped(): number {
		return this.droppedFrames;
	}
}
