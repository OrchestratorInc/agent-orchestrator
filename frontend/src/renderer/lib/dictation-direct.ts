import type { DictationServerMessage } from "../../../../packages/cloud-client/src/types";
import { appI18n } from "../i18n";

/** What the recorder needs of a recording's connection: a WebSocket, or the pair openDirectDictation makes. */
export type DictationConnection = {
	readonly readyState: number;
	readonly bufferedAmount: number;
	onmessage: ((event: MessageEvent<string>) => void) | null;
	onclose: (() => void) | null;
	onerror: (() => void) | null;
	send(data: ArrayBuffer | string): void;
	close(): void;
};

export type DirectDictation = {
	/** The provider's address, with its single-use token. */
	url: string;
	/** Asks for a recording relayed by the control plane, for when the provider cannot be reached. */
	relay(): Promise<URL>;
};

/** How long the provider may take to answer before the control plane relays instead. */
const OPEN_MS = 4000;
/** How long after the last settled segment another may follow: a pause can settle one just as the recording stops. */
const SETTLE_MS = 400;
/** How long the final words may take. */
const FINAL_MS = 5000;
/** How long to wait for the control plane to count the recording, so the next one is not refused. */
const COUNTED_MS = 1000;

/** ElevenLabs closing a recording that did not fail. */
const ENDINGS = ["commit_throttled", "insufficient_audio_activity", "session_time_limit_exceeded"];

// Scripts written without spaces between words.
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\u3000-\u303f\uff00-\uffef]/u;

export function joinSegments(before: string, after: string): string {
	const [left, right] = [before.trim(), after.trim()];
	if (!left || !right) return left + right;
	return UNSPACED.test([...left].at(-1)!) || UNSPACED.test([...right][0]) ? left + right : `${left} ${right}`;
}

function base64(pcm: ArrayBuffer): string {
	let binary = "";
	for (const byte of new Uint8Array(pcm)) binary += String.fromCharCode(byte);
	return btoa(binary);
}

/**
 * One recording streamed straight to ElevenLabs, while a second connection has
 * the control plane time and authorize it. Both open at once and neither waits
 * for the other. To the recorder it reads like the control plane's relay,
 * which it turns into when ElevenLabs cannot be reached: no audio has left by
 * then, so none is lost.
 */
export function openDirectDictation(control: URL, direct: DirectDictation): DictationConnection {
	const server = new WebSocket(control);
	const provider = new WebSocket(direct.url);
	let relay: WebSocket | undefined;
	let relaying = false;
	let closed = false;
	let ready = false;
	let stopping = false;
	let authorized = false;
	let heard = false;
	let counted = false;
	let settled = "";
	let partial = "";
	let lastWord: "stop" | "cancel" | undefined;
	let openTimer: number | undefined;
	let settleTimer: number | undefined;
	let finalTimer: number | undefined;
	let onServerClosed: (() => void) | undefined;

	const emit = (message: DictationServerMessage) => connection.onmessage?.(new MessageEvent("message", { data: JSON.stringify(message) }));
	const text = () => joinSegments(settled, partial);
	const tellServer = (type: "stop" | "cancel") => {
		lastWord = type;
		if (server.readyState === WebSocket.OPEN) server.send(JSON.stringify({ type }));
	};
	const close = () => {
		closed = true;
		window.clearTimeout(openTimer);
		window.clearTimeout(settleTimer);
		window.clearTimeout(finalTimer);
		provider.close();
		server.close();
		relay?.close();
	};
	const end = (reason: string) => {
		if (!closed) emit({ type: "end", text: text(), reason });
	};
	const fail = (code: string, message: string) => {
		if (!closed) emit({ type: "error", code, message, text: text() });
	};
	const interrupted = () => fail("DICTATION_PROVIDER_FAILED", appI18n.t("dictation.cloudDisconnected"));
	const endOnceCounted = () => {
		if (!heard) return;
		window.clearTimeout(finalTimer);
		if (counted) end("stopped");
		else finalTimer = window.setTimeout(() => end("stopped"), COUNTED_MS);
	};
	const allHeard = () => {
		if (heard) return;
		heard = true;
		endOnceCounted();
	};
	const finish = () => {
		if (stopping) return;
		stopping = true;
		tellServer("stop");
		finalTimer = window.setTimeout(allHeard, FINAL_MS);
		if (provider.readyState === WebSocket.OPEN)
			provider.send(JSON.stringify({ message_type: "input_audio_chunk", audio_base_64: "", commit: true, sample_rate: 16000 }));
		else allHeard();
	};

	/** Gives this recording up at the control plane, which allows one at a time, then relays it. */
	const fallBack = async () => {
		if (relaying || closed) return;
		relaying = true;
		window.clearTimeout(openTimer);
		provider.close();
		if (server.readyState === WebSocket.OPEN) {
			await new Promise<void>((resolve) => {
				onServerClosed = resolve;
				window.setTimeout(resolve, COUNTED_MS);
				tellServer("cancel");
			});
		}
		server.close();
		if (closed) return;
		try {
			const url = await direct.relay();
			if (closed) return;
			relay = new WebSocket(url);
			relay.onmessage = (event) => connection.onmessage?.(event);
			relay.onclose = () => connection.onclose?.();
			relay.onerror = () => connection.onerror?.();
		} catch (error) {
			fail("DICTATION_PROVIDER_FAILED", error instanceof Error && error.message ? error.message : appI18n.t("dictation.cloudConnectFailed"));
		}
	};
	openTimer = window.setTimeout(() => void fallBack(), OPEN_MS);

	provider.onmessage = ({ data }: MessageEvent<string>) => {
		if (closed || relaying) return;
		let event: { message_type?: string; text?: string; error?: unknown };
		try {
			event = JSON.parse(data);
		} catch {
			return;
		}
		switch (event.message_type ?? "") {
			case "session_started":
				window.clearTimeout(openTimer);
				ready = true;
				emit({ type: "ready" });
				return;
			case "partial_transcript":
				partial = event.text ?? "";
				emit({ type: "text", text: text() });
				return;
			case "committed_transcript":
				settled = joinSegments(settled, event.text ?? "");
				partial = "";
				emit({ type: "text", text: text() });
				if (stopping) {
					window.clearTimeout(settleTimer);
					settleTimer = window.setTimeout(allHeard, SETTLE_MS);
				}
				return;
		}
		// Every failure carries error; anything else is news this version does not need.
		if (event.error === undefined) return;
		if (!ready) void fallBack();
		else if (stopping) allHeard();
		else if (ENDINGS.includes(event.message_type ?? "")) finish();
		else interrupted();
	};
	provider.onclose = () => {
		if (closed || relaying) return;
		if (!ready) void fallBack();
		else if (stopping) allHeard();
		else interrupted();
	};

	server.onopen = () => {
		if (lastWord) server.send(JSON.stringify({ type: lastWord }));
	};
	server.onmessage = ({ data }: MessageEvent<string>) => {
		if (closed || relaying) return;
		let message: DictationServerMessage;
		try {
			message = JSON.parse(data);
		} catch {
			return;
		}
		if (message.type === "ready") authorized = true;
		else if (message.type === "error") fail(message.code, message.message);
		else if (message.type === "end") {
			counted = true;
			// The control plane may end it first: the time ran out, or it restarts.
			finish();
			endOnceCounted();
		}
	};
	server.onclose = () => {
		onServerClosed?.();
		if (closed || relaying || counted || lastWord === "cancel") return;
		if (stopping) {
			counted = true;
			endOnceCounted();
		} else if (!authorized && !ready) void fallBack();
		else interrupted();
	};

	const connection: DictationConnection = {
		get readyState() {
			if (closed) return WebSocket.CLOSED;
			return (relay ?? provider).readyState;
		},
		get bufferedAmount() {
			return (relay ?? provider).bufferedAmount;
		},
		onmessage: null,
		onclose: null,
		onerror: null,
		send(data) {
			if (relay) relay.send(data);
			else if (typeof data !== "string") {
				if (!stopping && !relaying)
					provider.send(JSON.stringify({ message_type: "input_audio_chunk", audio_base_64: base64(data), commit: false, sample_rate: 16000 }));
			} else if (JSON.parse(data).type === "stop") finish();
			else tellServer("cancel");
		},
		close,
	};
	return connection;
}
