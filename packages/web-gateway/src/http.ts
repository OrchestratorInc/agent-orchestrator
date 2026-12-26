export const NO_STORE = {
	"cache-control": "no-store",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
} as const;

export function json(status: number, body: unknown, cookies: string[] = []): Response {
	const headers = new Headers({ ...NO_STORE, "content-type": "application/json" });
	for (const cookie of cookies) headers.append("set-cookie", cookie);
	return new Response(JSON.stringify(body), { status, headers });
}

export function failure(status: number, code: string, message: string, cookies: string[] = []): Response {
	return json(status, { error: code, code, message }, cookies);
}

export function redirect(location: string, cookies: string[] = []): Response {
	const headers = new Headers({ ...NO_STORE, location });
	for (const cookie of cookies) headers.append("set-cookie", cookie);
	return new Response(null, { status: 302, headers });
}

export function readCookie(request: Request, name: string): string | null {
	for (const part of (request.headers.get("cookie") ?? "").split(";")) {
		const index = part.indexOf("=");
		if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
	}
	return null;
}

export function isWebSocketUpgrade(request: Request): boolean {
	return request.headers.get("upgrade")?.toLowerCase() === "websocket";
}

/**
 * Whether the app's own page sent this. A write or a socket must say so with
 * its Origin. A read is refused once the browser names another site: a page
 * another machine or an agent wrote has an opaque origin and counts as one.
 */
export function fromThisApp(request: Request): boolean {
	const own = new URL(request.url).origin;
	const origin = request.headers.get("origin");
	if ((request.method !== "GET" && request.method !== "HEAD") || isWebSocketUpgrade(request)) return origin === own;
	if (origin !== null && origin !== own) return false;
	const site = request.headers.get("sec-fetch-site");
	return site === null || site === "same-origin" || site === "none";
}

const CODE_DESTINATIONS = new Set(["script", "style", "worker", "sharedworker", "serviceworker", "audioworklet", "paintworklet", "xslt", "object", "embed", "manifest"]);

/** Whether the page would run or apply the answer as its own code; relayed content never is. */
export function loadsCode(request: Request): boolean {
	return CODE_DESTINATIONS.has(request.headers.get("sec-fetch-dest") ?? "") || request.headers.has("service-worker");
}

const HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "http2-settings"];
const BROWSER_ONLY = new Set([...HOP_BY_HOP, "upgrade", "host", "cookie", "authorization", "origin", "referer", "forwarded", "x-real-ip", "x-ao-account", "x-ao-expected-host-id", "x-ao-account-id", "x-ao-preview-app-authorization", "x-ao-preview-app-origin", "x-ao-desktop-role", "content-length"]);
const BROWSER_ONLY_PREFIX = /^(?:sec-(?!websocket-)|cf-|x-forwarded-|proxy-)/;

/** The browser's headers without anything that names, authorizes or locates it. */
export function relayedRequestHeaders(request: Request): Headers {
	const headers = new Headers();
	request.headers.forEach((value, name) => {
		if (!BROWSER_ONLY.has(name) && !BROWSER_ONLY_PREFIX.test(name)) headers.append(name, value);
	});
	if (isWebSocketUpgrade(request)) headers.set("upgrade", "websocket");
	return headers;
}

const UPSTREAM_ONLY = new Set([...HOP_BY_HOP, "set-cookie", "clear-site-data", "service-worker-allowed", "refresh", "location", "strict-transport-security", "x-ao-preview-api-sandbox", "report-to", "reporting-endpoints", "nel", "link", "alt-svc", "server", "x-frame-options"]);

/**
 * Relays an answer that this origin did not write. The sandbox gives a page in
 * it an opaque origin, so nothing it runs can use the person's session here.
 */
export function relayedResponse(upstream: Response, sandbox = "sandbox allow-scripts allow-forms", extra: Record<string, string> = {}): Response {
	if (upstream.status === 101) return upstream;
	const headers = new Headers();
	upstream.headers.forEach((value, name) => {
		if (!UPSTREAM_ONLY.has(name) && !name.startsWith("access-control-") && !name.startsWith("cf-")) headers.append(name, value);
	});
	headers.append("content-security-policy", sandbox);
	headers.set("x-content-type-options", "nosniff");
	headers.set("referrer-policy", "no-referrer");
	headers.set("cross-origin-resource-policy", "same-origin");
	const keeps = headers.get("cache-control") ?? "no-store";
	// A kept copy is asked about before each use, so signing out also ends what the browser cached.
	headers.set("cache-control", /\bno-store\b/i.test(keeps) ? "no-store" : "private, no-cache");
	if (/^text\/event-stream\b/i.test(headers.get("content-type") ?? "")) headers.set("cache-control", "no-store, no-transform");
	for (const [name, value] of Object.entries(extra)) headers.set(name, value);
	const bodiless = upstream.status === 204 || upstream.status === 205 || upstream.status === 304;
	return new Response(bodiless ? null : upstream.body, { status: upstream.status, headers });
}

/** Refuses a path another server could read as a way out of the prefix it was checked against. */
export function escapesPrefix(pathname: string): boolean {
	let decoded = pathname;
	for (let round = 0; round < 3; round++) {
		let next: string;
		try {
			next = decodeURIComponent(decoded);
		} catch {
			return round === 0;
		}
		if (next === decoded) break;
		decoded = next;
	}
	return decoded.includes("\\") || decoded.split("/").some((segment) => segment === "." || segment === "..");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
