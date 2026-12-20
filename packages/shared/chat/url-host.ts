/**
 * The host of an http(s) URL, as `new URL(url).host` gives it: lowercase, without
 * credentials, with the port only when it is not the scheme's default.
 *
 * Parsed by hand because React Native's `URL` does not implement `host`, so a
 * step named from a URL would read "URL" on the phone instead of the site.
 */
export function urlHost(url: string): string | undefined {
	const match = /^(https?):\/\/(?:[^@/?#]*@)?(\[[^\]]+\]|[^/?#:]+)(?::(\d*))?(?:[/?#]|$)/i.exec(url.trim());
	if (!match) return undefined;
	const scheme = match[1]!.toLowerCase();
	const hostname = match[2]!.toLowerCase();
	const port = match[3];
	const defaultPort = scheme === "https" ? "443" : "80";
	return port && port !== defaultPort ? `${hostname}:${port}` : hostname;
}
