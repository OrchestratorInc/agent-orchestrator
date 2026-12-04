// The headers that name the desktop app on every AO Cloud request
// (contracts/cloud/openapi.yaml: the AOClient and AOClientVersion parameters).
// The control plane counts usage by client from them; they authorize nothing.
// The `ao` CLI sends X-AO-Client: cli the same way.
//
// Kept free of Electron imports so pure modules can use it; main.ts records
// the app version once at startup.

let clientVersion = "unknown";

/** Records the running app's version for X-AO-Client-Version. */
export function setCloudClientVersion(version: string): void {
	const trimmed = version.trim();
	if (trimmed) clientVersion = trimmed.slice(0, 64);
}

/** X-AO-Client: desktop and X-AO-Client-Version for a request to AO Cloud. */
export function cloudClientHeaders(): Record<string, string> {
	return { "X-AO-Client": "desktop", "X-AO-Client-Version": clientVersion };
}

/** Sets the client headers on h, replacing any value a caller put there. */
export function applyCloudClientHeaders(h: Headers): Headers {
	for (const [name, value] of Object.entries(cloudClientHeaders())) h.set(name, value);
	return h;
}
