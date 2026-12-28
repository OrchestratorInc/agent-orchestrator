import { AoError } from "../../../packages/shared/telemetry/ao-error";

/** The most an artifact read into memory to attach may be: the control plane's own artifact limit. */
export const MAX_READ_ARTIFACT_BYTES = 100 * 1024 * 1024;

/** How long a read may wait for its answer, or for the next part of its body, before it gives up. */
export const ARTIFACT_READ_IDLE_MS = 30_000;

/** An error that says the artifact is past `limit`, in whole megabytes. */
function tooLarge(limit: number): AoError {
	return new AoError("ARTIFACT_TOO_LARGE", `Artifact is too large (over ${Math.round(limit / (1024 * 1024))} MB)`);
}

function stalled(): AoError {
	return new AoError("ARTIFACT_READ_STALLED", "The artifact stopped downloading");
}

/**
 * Reads a response body into memory, refusing it as soon as it passes `limit`
 * bytes, so one without a Content-Length is never buffered whole first, and
 * giving up when no part of it arrives for `idleMs`, so a server that stops
 * sending never leaves the read (and a send waiting on it) hanging.
 */
export async function readLimitedBody(
	response: Response,
	limit: number,
	{ idleMs = ARTIFACT_READ_IDLE_MS }: { idleMs?: number } = {},
): Promise<Uint8Array> {
	const declared = Number(response.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > limit) {
		// Closed, not left unread: an unread body holds its connection open.
		await response.body?.cancel().catch(() => undefined);
		throw tooLarge(limit);
	}
	if (!response.body) return new Uint8Array();
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const idle = new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(stalled()), idleMs);
			});
			let next: ReadableStreamReadResult<Uint8Array>;
			try {
				next = await Promise.race([reader.read(), idle]);
			} finally {
				clearTimeout(timer);
			}
			if (next.done) break;
			total += next.value.byteLength;
			if (total > limit) throw tooLarge(limit);
			chunks.push(next.value);
		}
	} catch (error) {
		await reader.cancel().catch(() => undefined);
		throw error;
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/**
 * Fetches a URL, giving up when its answer takes longer than `idleMs` to
 * start; the body is then read with readLimitedBody, which times out on its own.
 */
export async function fetchWithIdleTimeout(
	fetcher: (url: string, init: RequestInit) => Promise<Response>,
	url: string,
	init: RequestInit = {},
	idleMs = ARTIFACT_READ_IDLE_MS,
): Promise<Response> {
	const controller = new AbortController();
	const outer = init.signal;
	const abort = () => controller.abort(outer?.reason);
	if (outer?.aborted) abort();
	else outer?.addEventListener("abort", abort, { once: true });
	const timer = setTimeout(() => controller.abort(stalled()), idleMs);
	try {
		return await fetcher(url, { ...init, signal: controller.signal });
	} catch (error) {
		if (controller.signal.aborted && controller.signal.reason instanceof AoError) throw controller.signal.reason;
		throw error;
	} finally {
		clearTimeout(timer);
		outer?.removeEventListener("abort", abort);
	}
}
