import { authHeaders, normalizeServerHost, type ServerConfig } from "../config";

export type DaemonDictationEvent =
	| { type: "listening" }
	| { type: "text"; text: string }
	| { type: "end"; text: string }
	| { type: "error"; message: string };

export type DaemonDictationHandlers = {
	onListening?: () => void;
	onText?: (text: string) => void;
	onEnd?: (text: string) => void;
	onError?: (message: string) => void;
	onClose?: () => void;
};

export type DaemonDictationStream = {
	sendAudio(chunk: ArrayBuffer | Float32Array): void;
	stop(): void;
	close(): void;
};

export function dictationStreamUrl(cfg: ServerConfig, language?: string | null): string {
	const base = `${cfg.secure ? "wss" : "ws"}://${normalizeServerHost(cfg.host)}:${cfg.httpPort}/api/v1/dictation/stream`;
	const trimmed = language?.trim();
	if (!trimmed || trimmed.toLowerCase() === "system") return base;
	return `${base}?language=${encodeURIComponent(trimmed)}`;
}

export function openDaemonDictationStream(
	cfg: ServerConfig,
	handlers: DaemonDictationHandlers,
	opts?: { language?: string | null },
): DaemonDictationStream {
	const WS = WebSocket as unknown as {
		new (url: string, protocols?: string | string[], options?: { headers?: Record<string, string> }): WebSocket;
	};
	const url = dictationStreamUrl(cfg, opts?.language);
	const ws = new WS(url, undefined, { headers: { Origin: "http://localhost", ...authHeaders(cfg) } });
	let closed = false;
	let finished = false;
	let ready = false;
	const queued: ArrayBuffer[] = [];
	let stopPending = false;

	const flush = () => {
		if (closed || !ready || ws.readyState !== WebSocket.OPEN) return;
		while (queued.length > 0) {
			const next = queued.shift()!;
			ws.send(next);
		}
		if (stopPending) {
			stopPending = false;
			ws.send(JSON.stringify({ type: "stop" }));
		}
	};

	const fail = (message: string) => {
		if (closed || finished) return;
		finished = true;
		handlers.onError?.(message);
	};

	ws.onerror = () => {
		fail("Could not connect to the desktop speech engine.");
	};

	ws.onclose = () => {
		if (!finished && !closed) {
			fail("Desktop dictation disconnected.");
		}
		closed = true;
		handlers.onClose?.();
	};

	ws.onmessage = (event: { data: unknown }) => {
		if (closed || finished || typeof event.data !== "string") return;
		try {
			const parsed = JSON.parse(event.data) as DaemonDictationEvent;
			if (parsed.type === "listening") {
				ready = true;
				handlers.onListening?.();
				flush();
				return;
			}
			if (parsed.type === "text") {
				handlers.onText?.(parsed.text);
				return;
			}
			if (parsed.type === "end") {
				finished = true;
				handlers.onEnd?.(parsed.text);
				ws.close();
				return;
			}
			if (parsed.type === "error") {
				fail(parsed.message);
				ws.close();
			}
		} catch {
			fail("Invalid response from the desktop speech engine.");
		}
	};

	return {
		sendAudio(chunk) {
			if (closed || finished) return;
			const buffer =
				chunk instanceof Float32Array
					? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength).slice().buffer
					: chunk;
			queued.push(buffer);
			flush();
		},
		stop() {
			if (closed || finished) return;
			stopPending = true;
			flush();
		},
		close() {
			if (closed) return;
			closed = true;
			queued.length = 0;
			stopPending = false;
			ws.close();
		},
	};
}
