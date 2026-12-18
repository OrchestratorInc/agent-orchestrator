// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ArtifactSnapshot } from "./api";
import { cloudPageFiles, cloudPageFilesNow, cloudPageFingerprints, cloudPageText, committedShare, linkOutdated, publishMachineSnapshot, shareDocument, shareVersionRows, snapshotEditedAt, verifiedShareLink, type PublishCloud, type PublishMachine } from "./artifactPublish";
import { CloudError } from "./cloud/errors";
import type { CloudArtifactShare } from "./cloud/types";

const share = (id: string, extra: Partial<CloudArtifactShare> = {}): CloudArtifactShare => ({
	id, name: "report.html", sha256: "a".repeat(64), contentUrl: `https://${id}.share.example/report.html`, viewerUrl: `https://view.example/${id}`, ...extra,
});

describe("verifiedShareLink", () => {
	it("never shows a URL the machine reports unless the person's own list has it", () => {
		const shares = [share("s1"), share("s2", { revokedAt: "2026-12-01T00:00:00Z" })];
		expect(verifiedShareLink(shares, { machineUrl: "https://evil.example/phish" })).toBeUndefined();
		expect(verifiedShareLink(shares, { machineUrl: "https://view.example/s1" })?.id).toBe("s1");
		expect(verifiedShareLink(shares, { machineUrl: "https://s1.share.example/report.html" })?.id).toBe("s1");
		// A revoked link serves nothing.
		expect(verifiedShareLink(shares, { machineUrl: "https://view.example/s2" })).toBeUndefined();
		expect(verifiedShareLink(shares, { recordedShareId: "s2" })).toBeUndefined();
		expect(verifiedShareLink(shares, { recordedShareId: "s1", machineUrl: "https://evil.example" })?.id).toBe("s1");
		expect(verifiedShareLink([], { machineUrl: "https://view.example/s1" })).toBeUndefined();
	});
});

describe("shareDocument", () => {
	it("names the document as the desktop does", () => {
		expect(shareDocument("proj", "sess-1", "report.html")).toEqual({ project: "proj", feature: "sess-1" });
		expect(shareDocument("proj", "sess-1", "site/a/index.html")).toEqual({ project: "proj", feature: "sess-1/site/a" });
	});
});

function snapshotOf(files: ArtifactSnapshot["files"]): ArtifactSnapshot {
	return { id: "snap", path: "site/index.html", name: "index.html", size: 20, sha256: "b".repeat(64), fingerprint: "20:1", files, skipped: [{ reference: "../x.png", reason: "outside" }], sentBytes: 0, totalBytes: 40, uploads: [] };
}

/**
 * A machine that sends whatever it is handed and reports each part done, or
 * failed where `fails` names the part and how many sends of it fail.
 */
function fakeMachine(fails: Record<string, number> = {}) {
	const sent = new Map<string, Array<{ partNumber: number; url: string }>>();
	const stateOf = (file: string, partNumber: number) => {
		const sends = (sent.get(file) ?? []).filter((part) => part.partNumber === partNumber).length;
		return sends <= (fails[`${file}#${partNumber}`] ?? 0)
			? { partNumber, state: "failed" as const, error: "storage answered 500" }
			: { partNumber, state: "done" as const, etag: `etag-${file}-${partNumber}` };
	};
	const machine: PublishMachine = {
		partHashes: vi.fn(async (file: string, partSize: number) => {
			const count = file === "" ? 2 : 1;
			return Array.from({ length: count }, (_, i) => ({ partNumber: i + 1, sha256: `${file || "main"}-${partSize}-${i + 1}` }));
		}),
		upload: vi.fn(async (file: string, parts: Array<{ partNumber: number; url: string }>) => {
			sent.set(file, [...(sent.get(file) ?? []), ...parts.map((part) => ({ partNumber: part.partNumber, url: part.url }))]);
			return snapshotOf([]);
		}),
		get: vi.fn(async () => ({
			...snapshotOf([]),
			sentBytes: 10,
			uploads: [...sent].map(([file, parts]) => ({ file, partSize: 8, parts: [...new Set(parts.map((part) => part.partNumber))].map((partNumber) => stateOf(file, partNumber)) })),
		})),
	};
	return { machine, sent };
}

function fakeCloud(overrides: Partial<PublishCloud> = {}) {
	const cloud: PublishCloud = {
		startArtifactShareUpload: vi.fn(async () => ({ uploadToken: "page-upload", expiresAt: "", partSize: 8, partCount: 2 })),
		startArtifactShareFileUpload: vi.fn(async ({ path }) => {
			if (path === "clip.mp4") throw new CloudError("video", { status: 415, code: "artifact_share_type_unsupported" });
			return { uploadToken: `file-upload-${path}`, expiresAt: "", partSize: 8, partCount: 1 };
		}),
		presignArtifactShareParts: vi.fn(async ({ uploadToken, parts }: { uploadToken: string; parts: Array<{ partNumber: number }> }) => ({
			parts: parts.map((part) => ({ partNumber: part.partNumber, method: "PUT", url: `https://storage.example/${uploadToken}/${part.partNumber}`, headers: {}, size: 8 })),
		})),
		completeArtifactShareFileUpload: vi.fn(async ({ uploadToken }) => ({ fileToken: `token-${uploadToken}` })),
		finalizeArtifactShare: vi.fn(async () => ({ share: share("new"), replaced: false })),
		abortArtifactShareUpload: vi.fn(async () => undefined),
		...overrides,
	};
	return cloud;
}

describe("publishMachineSnapshot", () => {
	it("uploads a page's files, then the page, and finalizes with the person's choices", async () => {
		const cloud = fakeCloud();
		const { machine, sent } = fakeMachine();
		const snapshot = snapshotOf([
			{ path: "img/a.png", artifactPath: "site/img/a.png", size: 8, sha256: "c".repeat(64) },
			{ path: "clip.mp4", artifactPath: "site/clip.mp4", size: 8, sha256: "d".repeat(64) },
		]);
		const outcome = await publishMachineSnapshot(cloud, machine, { snapshot, document: shareDocument("proj", "s1", snapshot.path), access: "restricted" });

		expect(cloud.startArtifactShareUpload).toHaveBeenCalledWith({ name: "index.html", size: 20, sha256: snapshot.sha256, project: "proj", feature: "s1/site" }, undefined);
		// The machine is handed presigned part URLs only.
		expect(sent.get("img/a.png")).toEqual([{ partNumber: 1, url: "https://storage.example/file-upload-img/a.png/1" }]);
		expect(sent.get("")?.map((part) => part.partNumber)).toEqual([1, 2]);
		expect(cloud.completeArtifactShareFileUpload).toHaveBeenCalledWith({ uploadToken: "file-upload-img/a.png", parts: [{ partNumber: 1, sha256: "img/a.png-8-1", etag: "etag-img/a.png-1" }] }, undefined);
		expect(cloud.finalizeArtifactShare).toHaveBeenCalledWith({
			uploadToken: "page-upload",
			parts: [{ partNumber: 1, sha256: "main-8-1", etag: "etag--1" }, { partNumber: 2, sha256: "main-8-2", etag: "etag--2" }],
			access: "restricted",
			files: [{ fileToken: "token-file-upload-img/a.png" }],
		}, undefined);
		expect(outcome.pageFiles).toEqual({ included: 1, skipped: 2 });
		expect(cloud.abortArtifactShareUpload).not.toHaveBeenCalled();
	});

	it("discards the upload when anything fails before the link is finalized", async () => {
		const cloud = fakeCloud({ finalizeArtifactShare: vi.fn(async () => { throw new CloudError("limit", { status: 409, code: "artifact_share_limit_reached" }); }) });
		const { machine } = fakeMachine();
		await expect(publishMachineSnapshot(cloud, machine, { snapshot: snapshotOf([]), document: { project: "p", feature: "s" } })).rejects.toThrow("limit");
		expect(cloud.abortArtifactShareUpload).toHaveBeenCalledWith("page-upload");
	});

	it("presigns and sends a failed part once more, keeping the parts already done", async () => {
		const cloud = fakeCloud();
		const { machine, sent } = fakeMachine({ "#2": 1 });
		await publishMachineSnapshot(cloud, machine, { snapshot: snapshotOf([]), document: { project: "p", feature: "s" } });
		expect(sent.get("")?.map((part) => part.partNumber)).toEqual([1, 2, 2]);
		expect(vi.mocked(cloud.presignArtifactShareParts).mock.calls.map(([input]) => input.parts.map((part) => part.partNumber))).toEqual([[1, 2], [2]]);
		expect(vi.mocked(cloud.finalizeArtifactShare).mock.calls[0]?.[0].parts).toEqual([
			{ partNumber: 1, sha256: "main-8-1", etag: "etag--1" },
			{ partNumber: 2, sha256: "main-8-2", etag: "etag--2" },
		]);
	});

	it("gives up and discards the upload when a part fails twice", async () => {
		const cloud = fakeCloud();
		const { machine, sent } = fakeMachine({ "#1": 2 });
		await expect(publishMachineSnapshot(cloud, machine, { snapshot: snapshotOf([]), document: { project: "p", feature: "s" } }))
			.rejects.toThrow("Uploading this file failed: storage answered 500.");
		expect(sent.get("")?.filter((part) => part.partNumber === 1)).toHaveLength(2);
		expect(cloud.finalizeArtifactShare).not.toHaveBeenCalled();
		expect(cloud.abortArtifactShareUpload).toHaveBeenCalledWith("page-upload");
	});

	it("stops and discards the upload when the person cancels", async () => {
		const cloud = fakeCloud();
		const { machine } = fakeMachine();
		const controller = new AbortController();
		vi.mocked(machine.upload).mockImplementationOnce(async () => {
			controller.abort();
			return snapshotOf([]);
		});
		await expect(publishMachineSnapshot(cloud, machine, { snapshot: snapshotOf([]), document: { project: "p", feature: "s" }, signal: controller.signal }))
			.rejects.toMatchObject({ name: "AbortError" });
		expect(machine.get).not.toHaveBeenCalled();
		expect(cloud.finalizeArtifactShare).not.toHaveBeenCalled();
		expect(cloud.abortArtifactShareUpload).toHaveBeenCalledWith("page-upload");
	});

	it("refuses a file the machine splits differently from the upload", async () => {
		const cloud = fakeCloud({ startArtifactShareUpload: vi.fn(async () => ({ uploadToken: "page-upload", expiresAt: "", partSize: 8, partCount: 3 })) });
		const { machine } = fakeMachine();
		await expect(publishMachineSnapshot(cloud, machine, { snapshot: snapshotOf([]), document: { project: "p", feature: "s" } }))
			.rejects.toThrow("split this file differently");
		expect(machine.upload).not.toHaveBeenCalled();
		expect(cloud.abortArtifactShareUpload).toHaveBeenCalledWith("page-upload");
	});

	it("publishes a page alone where the control plane predates page files", async () => {
		const cloud = fakeCloud({ startArtifactShareFileUpload: vi.fn(async () => { throw new CloudError("not found", { status: 404 }); }) });
		const { machine, sent } = fakeMachine();
		const snapshot = snapshotOf([
			{ path: "a.png", artifactPath: "site/a.png", size: 8, sha256: "c".repeat(64) },
			{ path: "b.png", artifactPath: "site/b.png", size: 8, sha256: "d".repeat(64) },
		]);
		const outcome = await publishMachineSnapshot(cloud, machine, { snapshot, document: { project: "p", feature: "s" } });
		expect(cloud.startArtifactShareFileUpload).toHaveBeenCalledTimes(1);
		expect([...sent.keys()]).toEqual([""]);
		expect(vi.mocked(cloud.finalizeArtifactShare).mock.calls[0]?.[0]).not.toHaveProperty("files");
		expect(outcome.pageFiles).toEqual({ included: 0, skipped: 3 });
	});

	it("clears a page's files when it uses none, only where the control plane takes a files list", async () => {
		const { machine } = fakeMachine();
		const snapshot = { ...snapshotOf([]), skipped: [] };
		const finalized = async (status: number) => {
			const cloud = fakeCloud({ startArtifactShareFileUpload: vi.fn(async () => { throw new CloudError("refused", { status }); }) });
			await publishMachineSnapshot(cloud, machine, { snapshot, document: { project: "p", feature: "s" }, shareId: "s1" });
			expect(cloud.startArtifactShareFileUpload).toHaveBeenCalledWith({ uploadToken: "page-upload", path: "", size: 0, sha256: "0".repeat(64) }, undefined);
			return vi.mocked(cloud.finalizeArtifactShare).mock.calls[0]?.[0];
		};
		// It checks a page file's path (400): it takes files, so an empty list drops the old ones.
		expect(await finalized(400)).toMatchObject({ files: [] });
		// No such route (404): it predates page files and would refuse the field.
		expect(await finalized(404)).not.toHaveProperty("files");
	});

	it("republishes into the same link, and sends access only when chosen", async () => {
		const cloud = fakeCloud();
		const { machine } = fakeMachine();
		const snapshot = { ...snapshotOf([]), path: "notes.md", name: "notes.md" };
		const outcome = await publishMachineSnapshot(cloud, machine, { snapshot, document: { project: "p", feature: "s" }, shareId: "s1" });
		expect(vi.mocked(cloud.startArtifactShareUpload).mock.calls[0]?.[0]).toMatchObject({ name: "notes.md", shareId: "s1" });
		expect(vi.mocked(cloud.finalizeArtifactShare).mock.calls[0]?.[0]).not.toHaveProperty("access");
		expect(vi.mocked(cloud.finalizeArtifactShare).mock.calls[0]?.[0]).not.toHaveProperty("files");
		expect(outcome).not.toHaveProperty("pageFiles");
	});
});

describe("linkOutdated", () => {
	const link = { name: "index.html", sha256: "a".repeat(64) };
	const images = [{ path: "chart.png", sha256: "c".repeat(64) }];

	it("offers Republish when the content changed", () => {
		expect(linkOutdated(link, { sha256: "a".repeat(64), name: "index.html" })).toBe(false);
		expect(linkOutdated(link, { sha256: "b".repeat(64), name: "index.html" })).toBe(true);
	});

	it("offers Republish once a machine's file was renamed, so the link takes its new name", () => {
		expect(linkOutdated(link, { sha256: "a".repeat(64), name: "report.html" })).toBe(true);
		// A Cloud session's file: Cloud names the link, so only its content counts.
		expect(linkOutdated(link, { sha256: "a".repeat(64) })).toBe(false);
	});

	it("offers Republish when a file the page uses changed, was added or removed", () => {
		const published = { "chart.png": "c".repeat(64) };
		expect(linkOutdated(link, { sha256: "a".repeat(64), name: "index.html", pageFiles: images }, published)).toBe(false);
		expect(linkOutdated(link, { sha256: "a".repeat(64), name: "index.html", pageFiles: [{ path: "chart.png", sha256: "d".repeat(64) }] }, published)).toBe(true);
		expect(linkOutdated(link, { sha256: "a".repeat(64), name: "index.html", pageFiles: [...images, { path: "logo.png", sha256: "e".repeat(64) }] }, published)).toBe(true);
		expect(linkOutdated(link, { sha256: "a".repeat(64), name: "index.html", pageFiles: [] }, published)).toBe(true);
		// Published elsewhere: what the page went with is unknown, so it doesn't count.
		expect(linkOutdated(link, { sha256: "a".repeat(64), name: "index.html", pageFiles: images })).toBe(false);
	});
});


describe("cloudPageFiles", () => {
	const listed = [
		{ path: "site/index.html", sha256: "1".repeat(64) },
		{ path: "site/img/a.png", sha256: "2".repeat(64) },
		{ path: "site/b c.png", sha256: "3".repeat(64) },
		{ path: "secret.png", sha256: "4".repeat(64) },
	];

	it("lists the files the page uses inside its folder, bound to the version listed", () => {
		const html = `<img src="img/a.png"><img srcset="img/a.png 1x, b%20c.png 2x"><img src="../secret.png"><img src="/abs.png">
			<img src="missing.png"><img src="https://cdn.example/x.png"><svg><use href="icons.svg#i"></use></svg><a href="index.html">self</a>`;
		expect(cloudPageFiles("site/index.html", html, listed)).toEqual({
			files: [
				{ path: "img/a.png", artifactPath: "site/img/a.png", sha256: "2".repeat(64) },
				{ path: "b c.png", artifactPath: "site/b c.png", sha256: "3".repeat(64) },
			],
			// ../secret.png and /abs.png leave the folder, missing.png isn't listed, a <use> never loads.
			skipped: 4,
			missing: ["missing.png"],
		});
	});

	it("reads a page at the session's root", () => {
		expect(cloudPageFiles("index.html", `<img src="secret.png">`, listed).files).toEqual([{ path: "secret.png", artifactPath: "secret.png", sha256: "4".repeat(64) }]);
	});
});

describe("cloudPageText", () => {
	const digest = async (bytes: ArrayBuffer) => createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
	const bytesOf = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

	it("reads the page only when its bytes are the version being published", async () => {
		const page = bytesOf(`\uFEFF<img src="chart.png">`);
		const sha = await digest(page);
		// The hash is of the bytes as stored, byte-order mark and all.
		await expect(cloudPageText(page, sha.toUpperCase(), digest)).resolves.toBe(`<img src="chart.png">`);
		// Another version's markup is never sent under this hash.
		await expect(cloudPageText(bytesOf(`<img src="secret.png">`), sha, digest)).rejects.toMatchObject({ code: "SHARE_PAGE_CHANGED" });
	});
});

describe("cloudPageFilesNow", () => {
	it("offers Republish when only a file a Cloud page uses changed, and keeps an unchanged set published", () => {
		const link = share("s1", { name: "index.html", sha256: "a".repeat(64) });
		const published = { "chart.png": "1".repeat(64), "data/table.csv": "2".repeat(64) };
		const listed = (chart: string) => [
			{ path: "site/index.html", sha256: "a".repeat(64) },
			{ path: "site/chart.png", sha256: chart },
			{ path: "site/data/table.csv", sha256: "2".repeat(64) },
		];
		const outdated = (now: ReadonlyArray<{ path: string; sha256?: string }>) => linkOutdated(link, { sha256: "a".repeat(64), pageFiles: cloudPageFilesNow("site/index.html", published, now) }, published);
		expect(outdated(listed("1".repeat(64)))).toBe(false);
		expect(outdated(listed("9".repeat(64)))).toBe(true);
		// A file the page was published with that is gone from the session.
		expect(outdated(listed("1".repeat(64)).filter((file) => file.path !== "site/data/table.csv"))).toBe(true);
	});
});

describe("cloudPageFingerprints", () => {
	const link = share("s1", { name: "index.html", sha256: "a".repeat(64) });
	const outdated = (published: Record<string, string>, now: ReadonlyArray<{ path: string; sha256?: string }>) =>
		linkOutdated(link, { sha256: "a".repeat(64), pageFiles: cloudPageFilesNow("index.html", published, now) }, published);
	const page = { path: "index.html", sha256: "a".repeat(64) };

	it("offers Republish once a file the page named but the session lacked is listed", () => {
		const published = cloudPageFingerprints(cloudPageFiles("index.html", `<img src="chart.png">`, [page]));
		expect(published).toEqual({ "chart.png": "" });
		expect(outdated(published, [page])).toBe(false);
		expect(outdated(published, [page, { path: "chart.png", sha256: "1".repeat(64) }])).toBe(true);
	});

	it("offers Republish once a file Cloud didn't copy is back, even at the version sent", () => {
		const listed = [page, { path: "chart.png", sha256: "1".repeat(64) }];
		const published = cloudPageFingerprints(cloudPageFiles("index.html", `<img src="chart.png">`, listed), ["chart.png", "not-named.png"]);
		expect(published).toEqual({ "chart.png": "" });
		expect(outdated(published, listed)).toBe(true);
	});

	it("keeps a file of any name, \"__proto__\" too", () => {
		const published = cloudPageFingerprints({ files: [{ path: "__proto__", sha256: "1".repeat(64) }], missing: ["toString"] }, ["constructor"]);
		expect(Object.keys(published).sort()).toEqual(["__proto__", "toString"]);
		expect(outdated(published, [page, { path: "__proto__", sha256: "1".repeat(64) }])).toBe(false);
		expect(outdated(published, [page, { path: "__proto__", sha256: "9".repeat(64) }])).toBe(true);
	});
});

describe("committedShare", () => {
	it("finds the one link a failed publish made, by this file's name and content", () => {
		const before = [share("old")];
		const file = { name: "report.html", sha256: "a".repeat(64) };
		expect(committedShare(before, [share("old"), share("made")], file)?.id).toBe("made");
		// Nothing new, another file's, a revoked one, or two that could be it: none.
		expect(committedShare(before, [share("old")], file)).toBeUndefined();
		expect(committedShare(before, [share("other", { sha256: "f".repeat(64) })], file)).toBeUndefined();
		expect(committedShare(before, [share("gone", { revokedAt: "2026-12-08T00:00:00Z" })], file)).toBeUndefined();
		expect(committedShare(before, [share("x"), share("y")], file)).toBeUndefined();
	});
});

describe("shareVersionRows", () => {
	const now = new Date(2026, 11, 18, 16, 30);
	const at = (hour: number, minute: number) => new Date(2026, 11, 18, hour, minute).toISOString();
	const MB = 1024 * 1024;

	it("says when the link's version went up, and the size, while the file is unchanged", () => {
		expect(shareVersionRows({ updatedAt: at(16, 12), size: 11.2 * MB }, { updatedAt: at(16, 0), size: 11.2 * MB }, false, now, "en-US"))
			.toEqual({ published: "Today, 4:12 PM", size: "11.2 MB" });
	});

	it("adds the file's edit and its size then and now once the file changed since", () => {
		expect(shareVersionRows({ updatedAt: at(15, 40), size: 10.8 * MB }, { updatedAt: at(16, 8), size: 11.2 * MB }, true, now, "en-US"))
			.toEqual({ published: "Today, 3:40 PM", current: "Today, 4:08 PM", size: "10.8 MB → 11.2 MB" });
	});

	it("keeps one size when the change doesn't move it", () => {
		expect(shareVersionRows({ updatedAt: at(15, 40), size: 2048 }, { updatedAt: at(16, 8), size: 2050 }, true, now, "en-US").size).toBe("2 KB");
	});

	it("leaves out an edit older than the publish: a file the page uses changed, or the file was renamed", () => {
		expect(shareVersionRows({ updatedAt: at(15, 40), size: 100 }, { updatedAt: at(15, 0), size: 100 }, true, now, "en-US").current).toBeUndefined();
	});

	it("leaves out a time it doesn't have", () => {
		expect(shareVersionRows({ size: 100 }, { size: 100 }, true, now, "en-US")).toEqual({ size: "100 B" });
		expect(shareVersionRows(undefined, { updatedAt: at(16, 8), size: 100 }, false, now, "en-US")).toEqual({ size: "100 B" });
	});
});

describe("snapshotEditedAt", () => {
	it("reads the edit time of the version the machine copied from its fingerprint (size:mtime ms)", () => {
		expect(snapshotEditedAt("11744051:1797591480000")).toBe(new Date(1797591480000).toISOString());
	});

	it("has none for a fingerprint it doesn't know", () => {
		expect(snapshotEditedAt(undefined)).toBeUndefined();
		expect(snapshotEditedAt("")).toBeUndefined();
		expect(snapshotEditedAt("abc")).toBeUndefined();
		expect(snapshotEditedAt("12:0")).toBeUndefined();
	});
});
