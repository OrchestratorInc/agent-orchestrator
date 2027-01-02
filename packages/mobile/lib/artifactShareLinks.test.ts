// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: vi.fn(async () => null), setItem: vi.fn(async () => undefined), removeItem: vi.fn(async () => undefined) } }));
vi.mock("expo-secure-store", () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));

import { parseArtifacts } from "./artifacts";
import { forgetShare, forgetShareRecords, loadSharePageFiles, loadShareRecords, recordShare, shareRecordsGeneration, verifyShareLinks } from "./artifactShareLinks";
import type { CloudArtifactShareList } from "./cloud/types";

const shares: CloudArtifactShareList = {
	limit: 10,
	used: 2,
	shares: [
		{ id: "s1", name: "report.html", sha256: "a".repeat(64), contentUrl: "https://s1.share.example/report.html", viewerUrl: "https://view.example/s1" },
		{ id: "s2", name: "notes.md", sha256: "b".repeat(64), contentUrl: "https://s2.share.example/notes.md", viewerUrl: "https://view.example/s2" },
	],
};

describe("verifyShareLinks", () => {
	// What a machine's daemon reports: a link per file, written by anything on that machine.
	const files = parseArtifacts([
		{ path: "notes.md", kind: "markdown", size: 1, updatedAt: "", shareUrl: "https://evil.example/phish" },
		{ path: "report.html", kind: "html", size: 1, updatedAt: "", shareUrl: "https://view.example/s1" },
		{ path: "chart.png", kind: "file", size: 1, updatedAt: "" },
	]);

	it("never shows a link the machine reports on its own", () => {
		expect(files.map((file) => file.shareUrl)).toEqual([undefined, undefined, undefined]);
		const shown = verifyShareLinks(files, shares, {}, "host-1", "sess-1");
		expect(shown.map((file) => [file.path, file.shareUrl])).toEqual([
			["notes.md", undefined],
			["report.html", "https://view.example/s1"],
			["chart.png", undefined],
		]);
	});

	it("shows the link the phone published a file to, and none signed out", () => {
		const records = { [JSON.stringify(["host-1", "sess-1", "notes.md"])]: "s2" };
		expect(verifyShareLinks(files, shares, records, "host-1", "sess-1").find((file) => file.path === "notes.md")?.shareUrl).toBe("https://view.example/s2");
		// Another machine's record of the same path is not this file's.
		expect(verifyShareLinks(files, shares, records, "host-2", "sess-1").find((file) => file.path === "notes.md")?.shareUrl).toBeUndefined();
		expect(verifyShareLinks(files, null, records, "host-1", "sess-1").every((file) => !file.shareUrl)).toBe(true);
	});

	it("says who each verified link opens for", () => {
		const withPrivate = { ...shares, shares: [{ ...shares.shares[0]!, access: "restricted" as const }, shares.shares[1]!] };
		const records = { [JSON.stringify(["host-1", "sess-1", "notes.md"])]: "s2" };
		expect(verifyShareLinks(files, withPrivate, records, "host-1", "sess-1").map((file) => [file.path, file.shareAccess])).toEqual([
			["notes.md", "anyone"],
			["report.html", "restricted"],
			["chart.png", undefined],
		]);
	});

	it("follows a rename to its link, unless a new file took the old path", () => {
		const records = { [JSON.stringify(["host-1", "sess-1", "draft.md"])]: "s2" };
		const renamed = parseArtifacts([{ path: "final.md", previousPaths: ["draft.md"], kind: "markdown", size: 1, updatedAt: "" }]);
		expect(verifyShareLinks(renamed, shares, records, "host-1", "sess-1")[0]?.shareUrl).toBe("https://view.example/s2");
		const fresh = parseArtifacts([
			{ path: "final.md", previousPaths: ["draft.md"], kind: "markdown", size: 1, updatedAt: "" },
			{ path: "draft.md", kind: "markdown", size: 1, updatedAt: "" },
		]);
		expect(verifyShareLinks(fresh, shares, records, "host-1", "sess-1").map((file) => [file.path, file.shareUrl])).toEqual([
			["final.md", undefined],
			["draft.md", "https://view.example/s2"],
		]);
	});

	it("drops a link already on a file unless it verifies", () => {
		const stale = [{ ...files[0]!, shareUrl: "https://evil.example/phish" }];
		expect(verifyShareLinks(stale, shares, {}, "host-1", "sess-1")[0]?.shareUrl).toBeUndefined();
	});
});

describe("records from before Cloud links needed a publish", () => {
	it("keeps a machine's and drops Cloud's, which may be another session's link", async () => {
		const machine = JSON.stringify(["host.1", "sess-1", "notes.md"]);
		const cloud = JSON.stringify([JSON.stringify(["cloud", "https://cloud.example", "org"]), "sess-1", "notes.md"]);
		vi.resetModules();
		const { default: storage } = await import("@react-native-async-storage/async-storage");
		vi.mocked(storage.getItem).mockImplementation(async (key) => key === "ao.artifactShareLinks.v1" ? JSON.stringify({ [machine]: "s1", [cloud]: "s2" }) : null);
		const fresh = await import("./artifactShareLinks");
		expect(await fresh.loadShareRecords()).toEqual({ [machine]: "s1" });
		vi.mocked(storage.getItem).mockImplementation(async () => null);
	});
});

describe("page file records", () => {
	it("keeps the files a page link was published with until it is unpublished", async () => {
		await recordShare("host-1", "sess-1", "site/index.html", "s1", { since: shareRecordsGeneration(), files: { "chart.png": "c".repeat(64) } });
		await recordShare("host-1", "sess-1", "notes.md", "s2", { since: shareRecordsGeneration() });
		expect(await loadSharePageFiles()).toEqual({ s1: { "chart.png": "c".repeat(64) } });
		// Republished: the newest files replace the old.
		await recordShare("host-1", "sess-1", "site/index.html", "s1", { since: shareRecordsGeneration(), files: { "chart.png": "d".repeat(64) } });
		expect((await loadSharePageFiles()).s1).toEqual({ "chart.png": "d".repeat(64) });
		await forgetShare("s1");
		expect(await loadSharePageFiles()).toEqual({});
		await recordShare("host-1", "sess-1", "site/index.html", "s3", { since: shareRecordsGeneration(), files: {} });
		await forgetShareRecords();
		expect(await loadSharePageFiles()).toEqual({});
	});

	it("keeps every record when writes overlap", async () => {
		const since = shareRecordsGeneration();
		await Promise.all([
			recordShare("host-1", "sess-a", "a.md", "sa", { since }),
			recordShare("host-1", "sess-b", "b.md", "sb", { since }),
			recordShare("host-1", "sess-c", "c.md", "sc", { since }),
		]);
		expect(Object.values(await loadShareRecords()).sort()).toEqual(["sa", "sb", "sc"]);
		await forgetShareRecords();
	});

	it("drops a write begun before the account's records were forgotten", async () => {
		const since = shareRecordsGeneration();
		await forgetShareRecords();
		await recordShare("host-1", "sess-1", "site/index.html", "s4", { since, files: { "chart.png": "c".repeat(64) } });
		expect(await loadShareRecords()).toEqual({});
		expect(await loadSharePageFiles()).toEqual({});
	});
});

