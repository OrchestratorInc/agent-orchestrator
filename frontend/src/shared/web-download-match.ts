// The desktop half of the website download match (orchestrator.inc,
// functions/api/install-match in OrchestratorInc/ao-landing).
//
// When a visitor who accepted analytics on orchestrator.inc clicks an
// installer on /download, the site keeps their website PostHog id for a few
// hours, keyed by a hash of their network and the build they downloaded. On
// the install's first open, a release build asks once whether its own network
// downloaded its own build. A hit hands back that website id, and the renderer
// sends `ao.app.web_download_matched` so the install can be joined to the
// website visit. The request carries only the platform and architecture: no
// install id, no account, nothing else about the machine.

export const WEB_DOWNLOAD_MATCH_URL = "https://orchestrator.inc/api/install-match/claim";
export const WEB_DOWNLOAD_MATCH_TIMEOUT_MS = 5_000;

export type WebDownloadBuild = { platform: "mac" | "windows" | "linux"; arch: "arm64" | "x64" };
export type WebDownloadMatch = { websiteDistinctId: string; minutesSinceDownload: number };

/** The same shape the site accepts for a website distinct_id. */
const WEBSITE_DISTINCT_ID = /^[A-Za-z0-9._$:-]{1,200}$/;

/** The build as the download page names it, or null for one it never offers. */
export function webDownloadBuild(platform: string, arch: string): WebDownloadBuild | null {
	const name = platform === "darwin" ? "mac" : platform === "win32" ? "windows" : platform === "linux" ? "linux" : null;
	if (!name || (arch !== "arm64" && arch !== "x64")) return null;
	return { platform: name, arch };
}

export function parseWebDownloadMatch(body: unknown): WebDownloadMatch | null {
	if (typeof body !== "object" || body === null) return null;
	const { matched, website_distinct_id: id, minutes_since_download: minutes } = body as Record<string, unknown>;
	if (matched !== true || typeof id !== "string" || !WEBSITE_DISTINCT_ID.test(id)) return null;
	if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 0 || minutes > 24 * 60) return null;
	return { websiteDistinctId: id, minutesSinceDownload: minutes };
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

/** Asks the site once. Any failure, slow answer or odd body is "no match". */
export async function claimWebDownload(fetchFn: Fetch, build: WebDownloadBuild, timeoutMs = WEB_DOWNLOAD_MATCH_TIMEOUT_MS): Promise<WebDownloadMatch | null> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetchFn(WEB_DOWNLOAD_MATCH_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(build),
			signal: controller.signal,
		});
		if (!response.ok) return null;
		return parseWebDownloadMatch(await response.json());
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}
