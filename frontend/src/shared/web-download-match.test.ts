// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import { claimWebDownload, parseWebDownloadMatch, WEB_DOWNLOAD_MATCH_URL, webDownloadBuild } from "./web-download-match";

describe("website download match", () => {
	it("names the build the way the download page does", () => {
		expect(webDownloadBuild("darwin", "arm64")).toEqual({ platform: "mac", arch: "arm64" });
		expect(webDownloadBuild("win32", "x64")).toEqual({ platform: "windows", arch: "x64" });
		expect(webDownloadBuild("linux", "x64")).toEqual({ platform: "linux", arch: "x64" });
		expect(webDownloadBuild("freebsd", "x64")).toBeNull();
		expect(webDownloadBuild("win32", "ia32")).toBeNull();
	});

	it("accepts only a well-formed hit", () => {
		expect(parseWebDownloadMatch({ matched: true, website_distinct_id: "019a-b_c", minutes_since_download: 3 })).toEqual({ websiteDistinctId: "019a-b_c", minutesSinceDownload: 3 });
		expect(parseWebDownloadMatch({ matched: false })).toBeNull();
		expect(parseWebDownloadMatch({ matched: true, website_distinct_id: "a b", minutes_since_download: 3 })).toBeNull();
		expect(parseWebDownloadMatch({ matched: true, website_distinct_id: "a", minutes_since_download: -1 })).toBeNull();
		expect(parseWebDownloadMatch({ matched: true, website_distinct_id: "a", minutes_since_download: 1.5 })).toBeNull();
		expect(parseWebDownloadMatch(null)).toBeNull();
	});

	it("posts only the build, and treats any failure as no match", async () => {
		const fetchFn = vi.fn(async () => ({ ok: true, json: async () => ({ matched: true, website_distinct_id: "visitor", minutes_since_download: 0 }) }));
		await expect(claimWebDownload(fetchFn, { platform: "mac", arch: "arm64" })).resolves.toEqual({ websiteDistinctId: "visitor", minutesSinceDownload: 0 });
		const [url, init] = fetchFn.mock.calls[0] as unknown as [string, { method: string; body: string }];
		expect(url).toBe(WEB_DOWNLOAD_MATCH_URL);
		expect(init.method).toBe("POST");
		expect(JSON.parse(init.body)).toEqual({ platform: "mac", arch: "arm64" });

		await expect(claimWebDownload(async () => ({ ok: false, json: async () => ({}) }), { platform: "mac", arch: "arm64" })).resolves.toBeNull();
		await expect(claimWebDownload(async () => { throw new Error("offline"); }, { platform: "mac", arch: "arm64" })).resolves.toBeNull();
		const slow = (_url: string, init: { signal: AbortSignal }) => new Promise<never>((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
		await expect(claimWebDownload(slow, { platform: "mac", arch: "arm64" }, 10)).resolves.toBeNull();
	});
});
