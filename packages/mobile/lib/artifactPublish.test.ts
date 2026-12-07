// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { ArtifactSnapshot } from "./api";
import { publishMachineSnapshot, shareDocument, verifiedShareLink, type PublishCloud, type PublishMachine } from "./artifactPublish";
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

/** A machine that sends whatever it is handed and reports each part done. */
function fakeMachine() {
	const sent = new Map<string, Array<{ partNumber: number; url: string }>>();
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
			uploads: [...sent].map(([file, parts]) => ({ file, partSize: 8, parts: parts.map((part) => ({ partNumber: part.partNumber, state: "done" as const, etag: `etag-${file}-${part.partNumber}` })) })),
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
});
