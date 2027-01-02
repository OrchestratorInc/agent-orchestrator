/**
 * `fetch()` for browser_run scripts. It leaves from this process, so without
 * these headers Orchestrator's daemon would take a script for the `ao` CLI and
 * let it use the control API. As in a browser, a script can set neither header.
 * Both rules hold across redirects.
 */
export const scriptFetch: typeof fetch = (input, init) => {
	const headers = new Headers(init?.headers);
	headers.delete("Origin");
	headers.set("Sec-Fetch-Site", "none");
	return fetch(input, { ...init, headers });
};
