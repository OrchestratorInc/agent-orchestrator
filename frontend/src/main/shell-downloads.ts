import type { Session } from "electron";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Where a download's bytes come from: a blob: URL's creator, or the URL's
 * own scheme and host. Null when that can't be known: a data: URL, or a
 * blob: made by a sandboxed frame (an opaque origin, blob:null/…).
 */
function downloadSource(url: string): URL | null {
	const inner = url.toLowerCase().startsWith("blob:") ? url.slice(5) : url;
	let parsed: URL;
	try {
		parsed = new URL(inner);
	} catch {
		return null;
	}
	return parsed.host ? parsed : null;
}

/**
 * Whether the shell's session may save a download. A click always may: the
 * person asked for it, and Electron's save dialog lets them choose. Without
 * one, only what the app makes itself may: its renderer (appOrigins) and the
 * loopback daemon. A page shown in a frame, such as someone's shared page,
 * starting downloads by script would otherwise open one save dialog after
 * another as soon as it is viewed.
 */
export function shellDownloadAllowed(url: string, hasUserGesture: boolean, appOrigins: readonly string[]): boolean {
	if (hasUserGesture) return true;
	const source = downloadSource(url);
	if (!source) return false;
	if (appOrigins.some((origin) => origin.toLowerCase() === `${source.protocol}//${source.host}`.toLowerCase())) return true;
	return (source.protocol === "http:" || source.protocol === "https:") && LOOPBACK_HOSTS.has(source.hostname);
}

/**
 * Cancels the shell session's downloads that shellDownloadAllowed refuses.
 * The rest go on to Electron's default save dialog, as before.
 */
export function installShellDownloadGuard(target: Pick<Session, "on">, appOrigins: readonly string[]): void {
	target.on("will-download", (event, item) => {
		if (shellDownloadAllowed(item.getURL(), item.hasUserGesture(), appOrigins)) return;
		event.preventDefault();
		console.warn("shell: cancelled a download no click started");
	});
}
