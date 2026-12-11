// fetch found no host to ask (no connection, or no answer in time). fetch says
// only "fetch failed"; its cause carries the system or undici code. Anything
// that did answer (a redirect, a TLS certificate, an HTTP status) is not this.
const UNREACHABLE_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "EHOSTDOWN", "EHOSTUNREACH", "ENETDOWN", "ENETUNREACH", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);

export function isUnreachableFetchError(error: unknown): boolean {
	return (error as Error | undefined)?.name === "TimeoutError" ||
		(error instanceof TypeError && UNREACHABLE_CODES.has(String((error.cause as { code?: unknown } | undefined)?.code)));
}
