/**
 * The host of an http(s) URL, as `new URL(url).host` gives it: lowercase, without
 * credentials, with the port only when it is not the scheme's default.
 *
 * Where the runtime's `URL` reads `host` as the spec does (the desktop), this is
 * `URL.host` exactly. React Native's `URL` reads it loosely, so there
 * `parseUrlHost` reads it by hand.
 */
export function urlHost(url: string): string | undefined {
	if (!nativeUrlHost()) return parseUrlHost(url);
	try {
		const parsed = new URL(url.trim());
		return /^https?:$/.test(parsed.protocol) && parsed.host ? parsed.host : undefined;
	} catch {
		return undefined;
	}
}

let nativeHost: boolean | undefined;
function nativeUrlHost(): boolean {
	nativeHost ??= typeof URL === "function" && readsHostAsSpec(URL);
	return nativeHost;
}

/**
 * Whether a `URL` reads `host` as the WHATWG spec does. React Native's has a
 * `host`, but a loose one: it keeps the case and the default port and ends the
 * userinfo at the first `@`, so it reads "A.B:80" and "b@c.d" here.
 */
export function readsHostAsSpec(Url: typeof URL): boolean {
	try {
		return new Url("http://u@A.B:80/").host === "a.b" && new Url("http://a@b@c.d/").host === "c.d";
	} catch {
		return false;
	}
}

// What a domain may not hold once its escapes are decoded (WHATWG's forbidden
// domain code points), so "http://a b/" names no host here either.
const FORBIDDEN_DOMAIN = /[\u0000-\u0020#%/:<>?@[\\\]^|\u007f]/;

/**
 * `URL.host` read by hand, for React Native. It decodes a host's percent escapes
 * and refuses what `URL` refuses in a domain, but keeps an international name in
 * its own letters: "bücher.example" reads better on a step than its punycode.
 */
export function parseUrlHost(url: string): string | undefined {
	// As `URL` parses http(s), a backslash ends the authority like a slash does.
	const authority = /^(https?):[\\/]{2}([^/\\?#]*)/i.exec(url.trim());
	if (!authority) return undefined;
	// The userinfo runs to the authority's last `@`. Cut there rather than in the
	// pattern, where a run of `@`s made the match backtrack over and over.
	const hostPort = authority[2]!.slice(authority[2]!.lastIndexOf("@") + 1);
	const match = /^(\[[^\]]+\]|[^:[\]]+)(?::(\d*))?$/.exec(hostPort);
	if (!match) return undefined;
	const scheme = authority[1]!.toLowerCase();
	const hostname = domain(match[1]!);
	if (!hostname) return undefined;
	if (!match[2]) return hostname;
	// A numeric port is read as a number: "00443" is the default 443, "08443" is 8443.
	const port = Number.parseInt(match[2], 10);
	if (port > 65_535) return undefined;
	return port === (scheme === "https" ? 443 : 80) ? hostname : `${hostname}:${port}`;
}

function domain(host: string): string | undefined {
	if (host.startsWith("[")) return host.toLowerCase();
	let decoded: string;
	try {
		decoded = decodeURIComponent(host);
	} catch {
		return undefined;
	}
	return decoded && !FORBIDDEN_DOMAIN.test(decoded) ? decoded.toLowerCase() : undefined;
}
