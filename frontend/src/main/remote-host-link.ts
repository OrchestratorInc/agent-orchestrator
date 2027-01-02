export type RemoteHostAddLink = { label: string; url: string; code: string };

export type RemoteHostLinkVerdict =
	| { ok: true; link: RemoteHostAddLink }
	| { ok: false };

const MAX_LINK = 4096;
const MAX_ADDRESS = 2048;
const MAX_LABEL = 64;
const MAX_CODE = 256;
// Control characters, plus the invisible and direction-changing ones that can disguise a name.
// eslint-disable-next-line no-control-regex -- links from other apps may hold them
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

// Later handlers log a link they cannot parse, and this one may hold a pairing code.
const UNPARSABLE_REMOTE_HOSTS = /^[\u0000-\u0020]*ao-app:[\\/]*[^\\/?#]*remote-hosts/i;

/** Null when the URL is not a remote-hosts link, so other handlers get it. */
export function classifyRemoteHostLink(raw: string): RemoteHostLinkVerdict | null {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return UNPARSABLE_REMOTE_HOSTS.test(raw) ? { ok: false } : null;
	}
	if (url.protocol !== "ao-app:" || url.hostname !== "remote-hosts") return null;
	const link = raw.length <= MAX_LINK && url.pathname.replace(/\/+$/, "") === "/add" ? readAddLink(url.searchParams) : null;
	return link ? { ok: true, link } : { ok: false };
}

function readAddLink(params: URLSearchParams): RemoteHostAddLink | null {
	const address = (params.get("address") ?? "").trim();
	if (!address || address.length > MAX_ADDRESS || UNSAFE.test(address)) return null;
	let parsed: URL;
	try {
		parsed = new URL(address);
	} catch {
		return null;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
	if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
	const name = (params.get("name") ?? "").trim();
	if (name.length > MAX_LABEL || UNSAFE.test(name)) return null;
	const code = (params.get("code") ?? "").trim();
	if (code.length > MAX_CODE || UNSAFE.test(code)) return null;
	return {
		label: name || parsed.hostname.slice(0, MAX_LABEL),
		url: `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, ""),
		code,
	};
}
