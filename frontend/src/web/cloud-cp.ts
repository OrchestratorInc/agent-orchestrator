import type { AoBridge } from "../preload";
import type { CloudCpProxyRequestInit, CloudCpStreamEvent } from "../main/cloud-cp-proxy";
import {
	CLOUD_CP_BINARY_TIMEOUT,
	CLOUD_CP_BINARY_TOO_LARGE,
	DEFAULT_CLOUD_CP_BINARY_TIMEOUT_MS,
	MAX_CLOUD_CP_BINARY_BYTES,
	MAX_CLOUD_CP_BINARY_TIMEOUT_MS,
} from "../shared/cloud-binary";
import { AoError } from "../../../packages/shared/telemetry/ao-error";

const MAX_STREAMS = 8;
const STREAM_ERROR = "CLOUD_CP_STREAM_ERROR";

type Target = Pick<CloudCpProxyRequestInit, "baseUrl" | "path" | "method" | "headers"> & { account?: string };
type Stream = { controller: AbortController; listeners: Set<(event: CloudCpStreamEvent) => void> };

/** The desktop's cloudCp bridge over this origin: the gateway adds the account's token. */
export function createCloudCpBridge(controlPlaneUrl: string, onSignedOut: () => void): AoBridge["cloudCp"] {
	const streams = new Map<string, Stream>();
	const binaries = new Map<string, AbortController>();
	const own = controlPlaneUrl.replace(/\/+$/, "");

	async function send(target: Target, body: BodyInit | undefined, signal?: AbortSignal): Promise<Response> {
		if (target.baseUrl.replace(/\/+$/, "") !== own) throw new AoError("CLOUD_ORIGIN_REFUSED", "This is not the Orchestrator Cloud this app is signed in to.");
		if (!target.path.startsWith("/api/cloud/v1")) throw new AoError("CLOUD_PATH_REFUSED", "Invalid Orchestrator Cloud path.");
		const headers = new Headers(target.headers);
		headers.delete("authorization");
		if (target.account !== undefined) headers.set("x-ao-account", target.account);
		let response: Response;
		try {
			response = await fetch(target.path, { method: target.method.toUpperCase(), headers, body, signal, cache: "no-store" });
		} catch (error) {
			if (signal?.aborted) throw error;
			throw new AoError("CLOUD_UNREACHABLE", "fetch failed", { cause: error });
		}
		if (response.status === 401) void noteSignedOut(response.clone());
		return response;
	}

	async function noteSignedOut(response: Response): Promise<void> {
		const body = await response.json().catch(() => null) as { code?: unknown } | null;
		if (body?.code === "no_token" || body?.code === "account_deleted") onSignedOut();
	}

	function emit(stream: Stream, event: CloudCpStreamEvent): void {
		if (stream.controller.signal.aborted) return;
		for (const listener of Array.from(stream.listeners)) listener(event);
	}

	async function pump(id: string, stream: Stream, body: ReadableStream<Uint8Array>): Promise<void> {
		const reader = body.getReader();
		const decoder = new TextDecoder();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				const data = done ? decoder.decode() : decoder.decode(value, { stream: true });
				if (data) emit(stream, { type: "chunk", data });
				if (done) break;
			}
			emit(stream, { type: "end" });
		} catch (error) {
			emit(stream, { type: "error", message: error instanceof Error ? error.message : String(error) });
		} finally {
			streams.delete(id);
		}
	}

	const failure = (status: number, code: string, message: string) => ({
		status,
		headers: { "content-type": "application/json" },
		body: new TextEncoder().encode(JSON.stringify({ error: code, code, message })),
	});

	return {
		request: async (init) => {
			const response = await send(init, init.body);
			return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
		},
		requestBinary: async (init) => {
			const tooLarge = () => failure(413, CLOUD_CP_BINARY_TOO_LARGE, `The file is larger than ${MAX_CLOUD_CP_BINARY_BYTES / 1024 / 1024} MiB, the most the app moves at once.`);
			if (init.body && init.body.byteLength > MAX_CLOUD_CP_BINARY_BYTES) return tooLarge();
			const cancelled = new AbortController();
			const timeoutMs = Math.min(init.timeoutMs ?? DEFAULT_CLOUD_CP_BINARY_TIMEOUT_MS, MAX_CLOUD_CP_BINARY_TIMEOUT_MS);
			const timeout = AbortSignal.timeout(timeoutMs);
			if (init.requestId) {
				binaries.get(init.requestId)?.abort();
				binaries.set(init.requestId, cancelled);
			}
			try {
				const response = await send(init, init.body ? new Uint8Array(init.body) : undefined, AbortSignal.any([cancelled.signal, timeout]));
				if (Number(response.headers.get("content-length")) > MAX_CLOUD_CP_BINARY_BYTES) {
					cancelled.abort();
					return tooLarge();
				}
				const body = new Uint8Array(await response.arrayBuffer());
				if (body.byteLength > MAX_CLOUD_CP_BINARY_BYTES) return tooLarge();
				return { status: response.status, headers: Object.fromEntries(response.headers), body };
			} catch (error) {
				if (timeout.aborted && !cancelled.signal.aborted) {
					return failure(504, CLOUD_CP_BINARY_TIMEOUT, `Orchestrator Cloud did not answer within ${Math.round(timeoutMs / 1000)} seconds. Try again.`);
				}
				throw error;
			} finally {
				if (init.requestId && binaries.get(init.requestId) === cancelled) binaries.delete(init.requestId);
			}
		},
		cancelBinary: (requestId) => binaries.get(requestId)?.abort(),
		openStream: async (init) => {
			if (streams.size >= MAX_STREAMS) throw new AoError("CLOUD_STREAM_LIMIT", `${STREAM_ERROR} 429 This window already has ${MAX_STREAMS} open cloud streams.`);
			const id = crypto.randomUUID();
			const stream: Stream = { controller: new AbortController(), listeners: new Set() };
			streams.set(id, stream);
			try {
				const response = await send(init, init.body, stream.controller.signal);
				if (!response.ok || !response.body) {
					const body = await response.json().catch(() => null) as { message?: unknown } | null;
					const detail = typeof body?.message === "string" && body.message ? body.message : `Cloud stream request failed with status ${response.status}.`;
					throw new AoError("CLOUD_STREAM_FAILED", `${STREAM_ERROR} ${response.status} ${detail}`);
				}
				const { body } = response;
				// The caller subscribes once it has the id; the first chunk waits for that.
				setTimeout(() => void pump(id, stream, body), 0);
				return { streamId: id };
			} catch (error) {
				streams.delete(id);
				throw error;
			}
		},
		closeStream: (streamId) => {
			streams.get(streamId)?.controller.abort();
			streams.delete(streamId);
		},
		onStreamEvent: (streamId, listener) => {
			const stream = streams.get(streamId);
			stream?.listeners.add(listener);
			return () => {
				stream?.listeners.delete(listener);
			};
		},
		agentBrowserUrl: async () => "",
		desktopEndpoint: async (_baseUrl, orgId, sessionId) => {
			const httpUrl = `${location.origin}/api/cloud/v1/orgs/${encodeURIComponent(orgId)}/sessions/${encodeURIComponent(sessionId)}/desktop`;
			return { httpUrl, wsUrl: `${httpUrl.replace(/^http/, "ws")}/ws/desktop` };
		},
	};
}
