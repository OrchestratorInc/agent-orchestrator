// A page has one CDP screencast: Page.startScreencast replaces the running
// one's settings and Page.stopScreencast ends it for everyone. The agent tab's
// keepalive, the phone live stream and the GIF recorder each hold a lease on
// the tab's single screencast instead. It runs at the largest size any holder
// asked for, every frame is acked once and handed to each holder that wants
// frames, and it stops only when the last holder lets go.

export type ScreencastParams = {
	format: "jpeg";
	quality: number;
	maxWidth: number;
	maxHeight: number;
	everyNthFrame?: number;
};

export type ScreencastFrame = { data: string; metadata: Record<string, unknown> };

type MessageListener = (event: unknown, method: string, params: Record<string, unknown>) => void;

export type ScreencastDebugger = {
	on(event: "message", listener: MessageListener): unknown;
	off?(event: "message", listener: MessageListener): unknown;
	removeListener?(event: "message", listener: MessageListener): unknown;
	isAttached?(): boolean;
	sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>;
};

export type ScreencastLease = {
	// Settles once the screencast runs with this holder's settings.
	ready: Promise<void>;
	release(): Promise<void>;
};

type Holder = { params: ScreencastParams; onFrame?: (frame: ScreencastFrame) => void };

class ScreencastHub {
	private readonly holders = new Set<Holder>();
	private applied?: string;
	private listening = false;
	private queue: Promise<void> = Promise.resolve();
	private readonly listener: MessageListener;

	constructor(private readonly debug: ScreencastDebugger) {
		this.listener = (_event, method, params) => {
			if (method !== "Page.screencastFrame") return;
			const data = typeof params.data === "string" ? params.data : "";
			const metadata = (params.metadata ?? {}) as Record<string, unknown>;
			for (const holder of [...this.holders]) {
				if (!holder.onFrame) continue;
				try {
					holder.onFrame({ data, metadata });
				} catch {
					// One holder's failure never starves the others.
				}
			}
			if (typeof params.sessionId === "number")
				void this.debug.sendCommand("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => undefined);
		};
	}

	acquire(params: ScreencastParams, onFrame?: (frame: ScreencastFrame) => void): ScreencastLease {
		const holder: Holder = { params, onFrame };
		this.holders.add(holder);
		const ready = this.apply();
		let released = false;
		return {
			ready,
			release: () => {
				if (released) return this.queue;
				released = true;
				this.holders.delete(holder);
				return this.apply().catch(() => undefined);
			},
		};
	}

	get size(): number {
		return this.holders.size;
	}

	// Runs one change at a time, so a release never races a start. With none
	// pending it runs at once, so the command goes out in this same turn.
	private pending = 0;
	private apply(): Promise<void> {
		const idle = this.pending === 0;
		this.pending++;
		const run = () =>
			this.sync().finally(() => {
				this.pending--;
			});
		const next = idle ? run() : this.queue.then(run);
		this.queue = next.catch(() => undefined);
		return next;
	}

	private async sync(): Promise<void> {
		const params = mergedParams([...this.holders].map((holder) => holder.params));
		if (!params) {
			this.stopListening();
			if (this.applied === undefined) return;
			this.applied = undefined;
			if (this.debug.isAttached?.() === false) return;
			await this.debug.sendCommand("Page.stopScreencast").catch(() => undefined);
			return;
		}
		this.startListening();
		const key = JSON.stringify(params);
		if (key === this.applied) return;
		try {
			await this.debug.sendCommand("Page.startScreencast", params);
			this.applied = key;
		} catch (error) {
			this.applied = undefined;
			throw error;
		}
	}

	private startListening(): void {
		if (this.listening) return;
		this.listening = true;
		this.debug.on("message", this.listener);
	}

	private stopListening(): void {
		if (!this.listening) return;
		this.listening = false;
		if (this.debug.off) this.debug.off("message", this.listener);
		else this.debug.removeListener?.("message", this.listener);
	}
}

// The largest request wins; a holder alone gets exactly what it asked for.
export function mergedParams(all: readonly ScreencastParams[]): ScreencastParams | undefined {
	if (!all.length) return undefined;
	const widest = all.reduce((best, next) => (next.maxWidth > best.maxWidth ? next : best));
	if (all.length === 1) return { ...widest };
	const merged: ScreencastParams = {
		format: "jpeg",
		quality: Math.max(...all.map((params) => params.quality)),
		maxWidth: widest.maxWidth,
		maxHeight: Math.max(...all.map((params) => params.maxHeight)),
	};
	if (all.some((params) => params.everyNthFrame !== undefined))
		merged.everyNthFrame = Math.min(...all.map((params) => params.everyNthFrame ?? 1));
	return merged;
}

const hubs = new WeakMap<ScreencastDebugger, ScreencastHub>();

// One hub per debugger attachment, which is one per tab.
export function screencastHub(debug: ScreencastDebugger): ScreencastHub {
	let hub = hubs.get(debug);
	if (!hub) {
		hub = new ScreencastHub(debug);
		hubs.set(debug, hub);
	}
	return hub;
}
