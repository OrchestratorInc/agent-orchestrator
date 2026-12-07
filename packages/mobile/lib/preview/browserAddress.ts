/**
 * Where the browser is, short enough for a header: the site's host without
 * `www.`, so a person can check which site they are about to type into. Only
 * a web page has one; `about:blank` and the like have none.
 */
export function browserAddress(url: string | undefined): string | undefined {
	if (!url) return undefined;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
	const host = parsed.hostname.replace(/^www\./, "");
	if (!host) return undefined;
	// A page that isn't encrypted says so where its address is shown.
	return parsed.protocol === "http:" && host !== "localhost" && host !== "127.0.0.1" ? `Not secure · ${host}` : host;
}
