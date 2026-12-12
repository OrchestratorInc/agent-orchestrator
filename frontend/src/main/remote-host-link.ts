// ao-app://remote-hosts/add?address=…&name=…&code=… from another app on this
// computer, such as a tool that installed a host on a cloud machine. It only
// fills in Settings → Remote hosts → Add host: the user still checks the
// fields and clicks Add host, so a link from anywhere can never add a host.

export type RemoteHostAddLink = {
	/** The name the form shows; the address's host when the link names none. */
	label: string;
	/** The host's http(s) address, as the form takes it. */
	url: string;
	/** The one-time pairing code, or "" when the link has none. */
	code: string;
};

export type RemoteHostLinkVerdict =
	| { ok: true; link: RemoteHostAddLink }
	| { ok: false };

const MAX_LINK = 4096;
const MAX_ADDRESS = 2048;
// The form's own limit for a name.
const MAX_LABEL = 64;
const MAX_CODE = 256;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Null when the URL is not a remote-hosts link at all, so other handlers get
 * it. `{ ok: false }` for a remote-hosts link that is malformed.
 */
export function classifyRemoteHostLink(raw: string): RemoteHostLinkVerdict | null {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return null;
	}
	if (url.protocol !== "ao-app:" || url.hostname !== "remote-hosts") return null;
	const link = raw.length <= MAX_LINK && url.pathname.replace(/\/+$/, "") === "/add" ? readAddLink(url.searchParams) : null;
	return link ? { ok: true, link } : { ok: false };
}

function readAddLink(params: URLSearchParams): RemoteHostAddLink | null {
	const address = (params.get("address") ?? "").trim();
	if (!address || address.length > MAX_ADDRESS || CONTROL.test(address)) return null;
	let parsed: URL;
	try {
		parsed = new URL(address);
	} catch {
		return null;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
	// A login in the address would be sent to the host as is; a fragment never
	// reaches it. Neither belongs in a host's address.
	if (parsed.username || parsed.password || parsed.hash) return null;
	const name = (params.get("name") ?? "").trim();
	if (name.length > MAX_LABEL || CONTROL.test(name)) return null;
	const code = (params.get("code") ?? "").trim();
	if (code.length > MAX_CODE || CONTROL.test(code)) return null;
	return { label: name || parsed.hostname.slice(0, MAX_LABEL), url: address, code };
}
