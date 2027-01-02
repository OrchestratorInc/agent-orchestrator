import { describe, expect, it } from "vitest";
import { artifactCacheEvictions } from "./artifacts";
import { localAssetName, manifestStamps, MAX_PAGE_FOLDERS_BYTES, pageFolderEntry, pageManifestCurrent, parsePageManifest, type PageManifest } from "./artifactPageFolderModel";

describe("pageFolderEntry", () => {
	it("names one folder per page version, all sharing the page's prefix", () => {
		const first = pageFolderEntry("h_1", "ao-1", "report.html", "2026-12-21T08:00:00Z");
		const second = pageFolderEntry("h_1", "ao-1", "report.html", "2026-12-21T09:00:00Z");
		expect(first.prefix).toBe(second.prefix);
		expect(first.name).not.toBe(second.name);
		expect(first.name.startsWith(`${first.prefix}-`)).toBe(true);
		expect(first.name).not.toMatch(/\./);
	});

	it("keeps pages of other machines, sessions and paths apart", () => {
		const page = pageFolderEntry("h_1", "ao-1", "report.html", "v").prefix;
		expect(pageFolderEntry("h_2", "ao-1", "report.html", "v").prefix).not.toBe(page);
		expect(pageFolderEntry("h_1", "ao-2", "report.html", "v").prefix).not.toBe(page);
		expect(pageFolderEntry("h_1", "ao-1", "other.html", "v").prefix).not.toBe(page);
	});

	it("lets the cache's eviction drop a page's older versions and keep the one just built", () => {
		const old = pageFolderEntry("h_1", "ao-1", "report.html", "v1");
		const kept = pageFolderEntry("h_1", "ao-1", "report.html", "v2");
		const other = pageFolderEntry("h_1", "ao-1", "other.html", "v1");
		const folders = [old, kept, other, { name: `${kept.name}.part` }].map((entry, index) => ({ name: entry.name, size: 10, modified: index }));
		expect(artifactCacheEvictions(folders, kept, (name) => name === kept.name, MAX_PAGE_FOLDERS_BYTES)).toEqual([old.name]);
	});
});

describe("localAssetName", () => {
	it("gives each path one flat name, keeping its extension for the web view", () => {
		expect(localAssetName("shots/a.PNG")).toMatch(/^f-[0-9a-f]{24}\.png$/);
		expect(localAssetName("demo.mp4")).toMatch(/\.mp4$/);
		expect(localAssetName("shots/a.png")).not.toBe(localAssetName("other/a.png"));
		expect(localAssetName("shots/a.png")).toBe(localAssetName("shots/a.png"));
		expect(localAssetName("LICENSE")).toMatch(/\.bin$/);
	});
});

describe("page manifests", () => {
	const manifest: PageManifest = { v: 2, html: "<img src=\"f-1.png\">", files: { "a.png": "t1", "shots/b.png": "stamp:\"5-99\"" } };

	it("is current while every copied file is as it was copied", () => {
		const versions: Record<string, string> = { "a.png": "t1" };
		expect(pageManifestCurrent(manifest, (path) => versions[path])).toBe(true);
	});

	it("is stale once the agent rewrote a file the page links, or a once-unlisted one is listed", () => {
		expect(pageManifestCurrent(manifest, (path) => ({ "a.png": "t2" } as Record<string, string>)[path])).toBe(false);
		expect(pageManifestCurrent(manifest, (path) => ({ "a.png": "t1", "shots/b.png": "t9" } as Record<string, string>)[path])).toBe(false);
	});

	it("lists the unlisted files it was built from with their stamps, for the machine to check", () => {
		expect(manifestStamps(manifest)).toEqual([{ path: "shots/b.png", stamp: '"5-99"' }]);
	});

	it("is stale for a file recorded with nothing to tell when it changes", () => {
		expect(pageManifestCurrent({ v: 2, html: "", files: { "a.png": "" } }, () => undefined)).toBe(false);
	});

	it("reads back what was written, and nothing cut short or from another format", () => {
		expect(parsePageManifest(JSON.stringify(manifest))).toEqual(manifest);
		expect(parsePageManifest(JSON.stringify(manifest).slice(0, 20))).toBeUndefined();
		expect(parsePageManifest(JSON.stringify({ ...manifest, v: 1 }))).toBeUndefined();
		expect(parsePageManifest(JSON.stringify({ ...manifest, files: { "a.png": 1 } }))).toBeUndefined();
		expect(parsePageManifest("null")).toBeUndefined();
	});
});
