import type { ServerConfig } from "../../packages/mobile/lib/config";
import type { WireSnapshot } from "../../packages/mobile/lib/chat/wire";

export const config: ServerConfig = {
	hostId: "soak", host: "soak.invalid", httpPort: "3011", muxPort: "", password: "",
};

const encoder = new TextEncoder();
const sessions = ["a", "b", "c", "d"] as const;
export type Session = typeof sessions[number];

export class Transport {
	private stream?: ReadableStreamDefaultController<Uint8Array>;
	private followed: string[] = [];
	private cursor = 1;
	private persisted = "1";
	private revision = 1;
	private words = 0;
	private streaming = false;
	reads = 0;
	pending = 0;
	peakPending = 0;
	openStreams = 0;
	opens = 0;
	failures: string[] = [];

	storage = {
		getItem: async (key: string) => key.startsWith("ao.chat.events.") ? this.persisted : null,
		setItem: async (key: string, value: string) => {
			if (key.startsWith("ao.chat.events.")) this.persisted = value;
		},
		removeItem: async () => {},
	};

	page(id: Session): WireSnapshot {
		const history = id === "a" ? 16 : 48;
		return {
			conversationId: id, sessionId: id, harness: "fixture", mode: "chat",
			controller: this.streaming ? "busy" : "ready", settings: {},
			oldestSequence: 1, latestSequence: history + 1, hasMoreBefore: false,
			messages: Array.from({ length: history + 1 }, (_, index) => {
				const tail = index === history;
				return {
					kind: "message", id: id + index, sequence: index + 1,
					revision: tail ? this.revision : 1,
					role: tail ? "assistant" : "user", origin: tail ? "provider" : "human",
					text: tail ? id + this.revision + " reply".repeat(this.words) :
						id + index + ".".repeat(id === "a" ? 64 : 8192),
					streaming: tail && this.streaming, createdAt: "2026-01-01T00:00:00Z",
				};
			}),
		};
	}

	read = async (_config: ServerConfig, path: string) => {
		const id = sessions.find((name) => path.startsWith(`/api/v1/sessions/${name}/conversation?`));
		if (!id) throw new Error("Unexpected synthetic read");
		const body = JSON.stringify(this.page(id));
		this.reads++;
		this.peakPending = Math.max(this.peakPending, ++this.pending);
		await new Promise((resolve) => setTimeout(resolve, id === "a" ? 20 : 180));
		this.pending--;
		return { json: async () => JSON.parse(body) };
	};

	connect = async (url: string, { signal }: { signal: AbortSignal }) => {
		const query = new URL(url).searchParams;
		if (Number(query.get("after")) !== this.cursor) this.failures.push("wrong reconnect cursor");
		this.followed = query.get("chatSessions")?.split(",") ?? [];
		this.opens++;
		if (++this.openStreams > 1) this.failures.push("overlapping streams");
		const body = new ReadableStream<Uint8Array>({
			start: (controller) => {
				this.stream = controller;
				signal.addEventListener("abort", () => {
					if (this.stream === controller) {
						controller.close();
						this.stream = undefined;
						this.openStreams--;
					}
				}, { once: true });
				this.push("chat_rows_ready", { v: 1, sessions: this.followed });
			},
		});
		return { ok: true, headers: { get: () => null }, body };
	};

	disconnect() {
		if (!this.stream) throw new Error("No stream to disconnect");
		this.stream.error(new Error("Synthetic disconnect"));
		this.stream = undefined;
		this.openStreams--;
	}

	private push(event: string, data: unknown) {
		if (!this.stream) throw new Error("Stream has not recovered");
		const frame = `id: ${++this.cursor}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
		this.stream.enqueue(encoder.encode(frame));
	}

	update(words: number, streaming: boolean) {
		this.revision++;
		this.words = words;
		this.streaming = streaming;
	}

	deliver(mode: "sync" | "rows") {
		if (!this.followed.includes("a")) throw new Error("Stream did not follow the open chat");
		const { messages, ...set } = this.page("a");
		this.push("chat_rows", {
			v: 1, sessionId: "a", mode, from: 0, set,
			messages: mode === "sync" ? messages : messages!.slice(-1),
		});
	}
}
