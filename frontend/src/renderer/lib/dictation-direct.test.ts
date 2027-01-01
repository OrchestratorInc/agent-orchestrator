import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { joinSegments, openDirectDictation } from "./dictation-direct";

class Socket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSED = 3;
	static instances: Socket[] = [];
	readyState = 0;
	bufferedAmount = 0;
	onopen?: () => void;
	onmessage?: (event: { data: string }) => void;
	onclose?: () => void;
	sent: Array<Record<string, unknown>> = [];
	url: string;
	constructor(url: string | URL) {
		this.url = String(url);
		Socket.instances.push(this);
	}
	send(data: string) {
		if (this.readyState !== Socket.OPEN) throw new Error("not open");
		this.sent.push(JSON.parse(data));
	}
	close() {
		if (this.readyState === Socket.CLOSED) return;
		this.readyState = Socket.CLOSED;
		this.onclose?.();
	}
	open() {
		this.readyState = Socket.OPEN;
		this.onopen?.();
	}
	receive(message: object) {
		this.onmessage?.({ data: JSON.stringify(message) });
	}
}

const relay = vi.fn(async () => new URL("wss://cloud.test/relay"));

function start() {
	const connection = openDirectDictation(new URL("wss://cloud.test/control"), { url: "wss://provider.test/?token=t", relay });
	const heard: Array<Record<string, unknown>> = [];
	connection.onmessage = ({ data }) => heard.push(JSON.parse(data));
	const closed = vi.fn();
	connection.onclose = closed;
	const [server, provider] = Socket.instances;
	return { connection, heard, closed, server, provider };
}

function running() {
	const recording = start();
	recording.server.open();
	recording.server.receive({ type: "ready" });
	recording.provider.open();
	recording.provider.receive({ message_type: "session_started" });
	return recording;
}

beforeEach(() => {
	vi.useFakeTimers();
	Socket.instances = [];
	relay.mockClear();
	vi.stubGlobal("WebSocket", Socket);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("streams audio to the provider alone, without waiting for the control plane", () => {
	const { connection, heard, server, provider } = start();
	expect(Socket.instances).toHaveLength(2);
	provider.open();
	provider.receive({ message_type: "session_started" });
	expect(heard).toEqual([{ type: "ready" }]);
	connection.send(new Uint8Array([1, 2, 255, 0]).buffer);
	expect(provider.sent).toEqual([{ message_type: "input_audio_chunk", audio_base_64: "AQL/AA==", commit: false, sample_rate: 16000 }]);
	provider.receive({ message_type: "partial_transcript", text: "hello the" });
	provider.receive({ message_type: "committed_transcript", text: "Hello there." });
	provider.receive({ message_type: "partial_transcript", text: "how" });
	expect(heard.slice(1).map((message) => message.text)).toEqual(["hello the", "Hello there.", "Hello there. how"]);
	server.open();
	expect(server.sent).toEqual([]);
});

it("ends with the final words once both sides are done", async () => {
	const { connection, heard, server, provider } = running();
	connection.send('{"type":"stop"}');
	expect(provider.sent.at(-1)).toMatchObject({ commit: true, audio_base_64: "" });
	expect(server.sent).toEqual([{ type: "stop" }]);
	// A pause settled a segment just as the recording stopped; the rest follows.
	provider.receive({ message_type: "committed_transcript", text: "First." });
	await vi.advanceTimersByTimeAsync(300);
	provider.receive({ message_type: "committed_transcript", text: "Last." });
	server.receive({ type: "end", text: "", reason: "stopped" });
	expect(heard.at(-1)).toEqual({ type: "text", text: "First. Last." });
	await vi.advanceTimersByTimeAsync(400);
	expect(heard.at(-1)).toEqual({ type: "end", text: "First. Last.", reason: "stopped" });
});

it("does not hang when neither side answers a stop", async () => {
	const { connection, heard, provider } = running();
	provider.receive({ message_type: "partial_transcript", text: "so far" });
	connection.send('{"type":"stop"}');
	await vi.advanceTimersByTimeAsync(6000);
	expect(heard.filter((message) => message.type === "end")).toEqual([{ type: "end", text: "so far", reason: "stopped" }]);
});

it("finishes at the provider when the control plane ends the recording", async () => {
	const { heard, server, provider } = running();
	provider.receive({ message_type: "partial_transcript", text: "out of" });
	server.receive({ type: "end", text: "", reason: "max_duration" });
	expect(provider.sent.at(-1)).toMatchObject({ commit: true });
	provider.receive({ message_type: "committed_transcript", text: "Out of time." });
	await vi.advanceTimersByTimeAsync(400);
	expect(heard.at(-1)).toMatchObject({ type: "end", text: "Out of time." });
});

it("keeps the words when the control plane refuses or disappears, and records no more", () => {
	for (const how of ["refuses", "disappears"]) {
		Socket.instances = [];
		const { connection, heard, server, provider } = running();
		provider.receive({ message_type: "partial_transcript", text: "kept" });
		if (how === "refuses") server.receive({ type: "error", code: "DICTATION_ACCESS_LOST", message: "You can no longer write in this session.", text: "" });
		else server.close();
		expect(heard.at(-1)).toMatchObject({ type: "error", text: "kept" });
		connection.close();
		expect(provider.readyState).toBe(Socket.CLOSED);
	}
});

it.each(["refuses", "never answers"])("relays through the control plane when the provider %s", async (how) => {
	const { connection, heard, closed, server, provider } = start();
	server.open();
	server.receive({ type: "ready" });
	if (how === "refuses") provider.close();
	else await vi.advanceTimersByTimeAsync(4000);
	// One recording at a time: the first is given up before the relay asks for its ticket.
	expect(server.sent).toEqual([{ type: "cancel" }]);
	expect(relay).not.toHaveBeenCalled();
	server.close();
	await vi.advanceTimersByTimeAsync(0);
	expect(relay).toHaveBeenCalledTimes(1);
	const relayed = Socket.instances[2];
	relayed.open();
	expect(connection.readyState).toBe(Socket.OPEN);
	relayed.receive({ type: "ready" });
	relayed.receive({ type: "text", text: "relayed" });
	expect(heard).toEqual([{ type: "ready" }, { type: "text", text: "relayed" }]);
	relayed.close();
	expect(closed).toHaveBeenCalledTimes(1);
});

it("says why when the relay is refused too", async () => {
	relay.mockRejectedValueOnce(new Error("Your organization has used its Cloud dictation for this month."));
	const { heard, server } = start();
	server.close();
	await vi.advanceTimersByTimeAsync(0);
	expect(heard).toEqual([expect.objectContaining({ type: "error", message: "Your organization has used its Cloud dictation for this month." })]);
});

it("opens nothing more once closed", async () => {
	const { connection, provider } = start();
	connection.close();
	expect(provider.readyState).toBe(Socket.CLOSED);
	await vi.advanceTimersByTimeAsync(10_000);
	expect(relay).not.toHaveBeenCalled();
	expect(Socket.instances).toHaveLength(2);
});

it("spaces segments, except in scripts written without spaces", () => {
	expect(joinSegments("Hello.", " World ")).toBe("Hello. World");
	expect(joinSegments("你好。", "世界")).toBe("你好。世界");
	expect(joinSegments("", "one")).toBe("one");
});

it("says nothing more after a cancel", () => {
	const { connection, heard, closed, server } = running();
	const before = heard.length;
	connection.send('{"type":"cancel"}');
	expect(server.sent).toEqual([{ type: "cancel" }]);
	server.onclose?.();
	expect(heard).toHaveLength(before);
	expect(closed).not.toHaveBeenCalled();
});
