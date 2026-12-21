/**
 * The host of an http(s) URL, as `new URL(url).host` gives it: lowercase, without
 * credentials, with the port only when it is not the scheme's default.
 *
 * Parsed by hand because React Native's `URL` does not implement `host`, so a
 * step named from a URL would read "URL" on the phone instead of the site.
 */
export function urlHost(url: string): string | undefined {
	// As `URL` parses http(s), a backslash ends the authority like a slash does, and
	// the userinfo runs to the authority's last `@`.
	const match = /^(https?):[\\/]{2}(?:[^/\\?#]*@)?(\[[^\]]+\]|[^/\\?#:]+)(?::(\d*))?(?:[/\\?#]|$)/i.exec(url.trim());
	if (!match) return undefined;
	const scheme = match[1]!.toLowerCase();
	const hostname = match[2]!.toLowerCase();
	if (!match[3]) return hostname;
	// A numeric port is read as a number: "00443" is the default 443, "08443" is 8443.
	const port = Number.parseInt(match[3], 10);
	if (port > 65_535) return undefined;
	return port === (scheme === "https" ? 443 : 80) ? hostname : `${hostname}:${port}`;
}
