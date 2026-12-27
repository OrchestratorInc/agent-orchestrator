// fetch found no host to ask (no connection, or no answer in time). fetch says
// only "fetch failed"; its cause carries the system or undici code. Anything
// that did answer (a redirect, a TLS certificate, an HTTP status) is not this.
const UNREACHABLE_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "EHOSTDOWN", "EHOSTUNREACH", "ENETDOWN", "ENETUNREACH", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT",
	"ERR_NAME_NOT_RESOLVED", "ERR_INTERNET_DISCONNECTED", "ERR_NETWORK_CHANGED", "ERR_NETWORK_IO_SUSPENDED", "ERR_ADDRESS_UNREACHABLE", "ERR_CONNECTION_REFUSED", "ERR_CONNECTION_RESET", "ERR_CONNECTION_CLOSED", "ERR_CONNECTION_ABORTED", "ERR_CONNECTION_FAILED", "ERR_CONNECTION_TIMED_OUT", "ERR_TIMED_OUT", "ERR_EMPTY_RESPONSE", "ERR_PROXY_CONNECTION_FAILED", "ERR_HTTP2_PING_FAILED"]);

export function isUnreachableFetchError(error: unknown): boolean {
	return (error as Error | undefined)?.name === "TimeoutError" ||
		(error instanceof TypeError && UNREACHABLE_CODES.has(String((error.cause as { code?: unknown } | undefined)?.code)));
}

/** Gives Chromium's `net::ERR_*` failure the shape Node's fetch uses, so callers read one kind of network error. */
export function chromiumFetchError(error: unknown): unknown {
	const code = error instanceof Error ? /^net::(ERR_\w+)$/.exec(error.message)?.[1] : undefined;
	return code === undefined ? error : new TypeError("fetch failed", { cause: Object.assign(error as Error, { code }) });
}
