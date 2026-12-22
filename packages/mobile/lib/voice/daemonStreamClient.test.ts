// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerConfig } from "../config";
import { dictationStreamUrl, openDaemonDictationStream } from "./daemonStreamClient";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));
vi.mock("expo-secure-store", () => ({}));

class FakeWebSocket {
	static OPEN = 1;
	static CLOSED = 3;
	static instances: FakeWebSocket[] = [];
	url: string;
	options?: { headers?: Record<string, string> };
	readyState = FakeWebSocket.OPEN;
	sent: (string | ArrayBuffer)[] = [];
	onopen?: () => void;
	onclose?: () => void;
	onerror?: () => void;
	onmessage?: (event: { data: string }) => void;

	constructor(url: string, _protocols?: string | string[], options?: { headers?: Record<string, string> }) {
		this.url = url;
		this.options = options;
		FakeWebSocket.instances.push(this);
	}
	send(data: string | ArrayBuffer) {
		this.sent.push(data);
	}
	close() {
		this.readyState = FakeWebSocket.CLOSED;
		this.onclose?.();
	}
	emit(payload: unknown) {
		this.onmessage?.({ data: JSON.stringify(payload) });
	}
}

const cfg: ServerConfig = {
	host: "192.168.1.25",
	httpPort: "3011",
	muxPort: "14801",
	secure: false,
	password: "pair-token",
	hostId: "host-abc",
};

beforeEach(() => {
	FakeWebSocket.instances = [];
	vi.stubGlobal("WebSocket", FakeWebSocket);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("dictationStreamUrl", () => {
	it("builds authenticated ws/wss URLs with optional language", () => {
		expect(dictationStreamUrl(cfg)).toBe("ws://192.168.1.25:3011/api/v1/dictation/stream");
		expect(dictationStreamUrl({ ...cfg, secure: true }, "it-IT")).toBe(
			"wss://192.168.1.25:3011/api/v1/dictation/stream?language=it-IT",
		);
		expect(dictationStreamUrl(cfg, "system")).toBe("ws://192.168.1.25:3011/api/v1/dictation/stream");
	});
});

describe("openDaemonDictationStream", () => {
	it("sends pairing headers and drains audio queued before listening", () => {
		const onListening = vi.fn();
		const onText = vi.fn();
		const onEnd = vi.fn();
		const stream = openDaemonDictationStream(cfg, { onListening, onText, onEnd }, { language: "de" });
		const socket = FakeWebSocket.instances[0];
		expect(socket.url).toBe("ws://192.168.1.25:3011/api/v1/dictation/stream?language=de");
		expect(socket.options?.headers).toEqual({
			Origin: "http://localhost",
			Authorization: "Bearer pair-token",
			"X-AO-Expected-Host-ID": "host-abc",
		});
		const pcm = new Float32Array([0.1, -0.2]);
		stream.sendAudio(pcm);
		stream.stop();
		expect(socket.sent).toHaveLength(0);

		socket.emit({ type: "listening" });
		expect(onListening).toHaveBeenCalledOnce();
		expect(socket.sent).toHaveLength(2);
		expect(socket.sent[0]).toBeInstanceOf(ArrayBuffer);
		expect(socket.sent[1]).toBe(JSON.stringify({ type: "stop" }));

		socket.emit({ type: "text", text: "hallo" });
		socket.emit({ type: "end", text: "Hallo Welt" });
		expect(onText).toHaveBeenCalledWith("hallo");
		expect(onEnd).toHaveBeenCalledWith("Hallo Welt");
	});

	it("reports disconnect errors once", () => {
		const onError = vi.fn();
		const onClose = vi.fn();
		openDaemonDictationStream(cfg, { onError, onClose });
		const socket = FakeWebSocket.instances[0];
		socket.onerror?.();
		socket.onclose?.();
		expect(onError).toHaveBeenCalledOnce();
		expect(onClose).toHaveBeenCalledOnce();
	});
});
