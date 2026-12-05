import { describe, expect, it, vi } from "vitest";
import { artifactMimeType, readArtifactAsFile, type ArtifactReadDeps } from "./artifact-attachment";
import type { ArtifactRow } from "./artifacts";

function deps(overrides: Partial<ArtifactReadDeps> = {}): ArtifactReadDeps {
	return {
		fetch: vi.fn(async () => new Response("local", { headers: { "content-type": "text/csv; charset=utf-8" } })),
		fetchCloudFile: vi.fn(async () => new TextEncoder().encode("cloud")),
		fetchSharedFile: vi.fn(async () => new TextEncoder().encode("shared")),
		cloudBaseUrl: "https://cp.example.com/",
		createSessionArtifactAccess: vi.fn(async () => ({ filesPrefix: "/api/cloud/v1/artifact-files/tok/", expiresAt: "2026-12-05T00:00:00Z" })),
		viewArtifactShare: vi.fn(async () => ({ linkId: "l1", name: "q4-roadmap.html", contentType: "text/html", size: 6, updatedAt: "", contentUrl: "https://abc.share.example.com/?vt=t" })),
		...overrides,
	};
}

const base: ArtifactRow = { path: "out/churn q3.csv", name: "churn q3.csv", kind: "file", updatedAt: "", sessionId: "s1", sessionTitle: "S", rawUrl: "http://127.0.0.1:3000/raw/churn.csv" };

describe("readArtifactAsFile", () => {
	it("reads a local session's file from its daemon", async () => {
		const reader = deps();
		const file = await readArtifactAsFile(base, reader);
		expect(reader.fetch).toHaveBeenCalledWith("http://127.0.0.1:3000/raw/churn.csv", expect.objectContaining({ cache: "no-store" }));
		expect(file.name).toBe("churn q3.csv");
		expect(file.type).toBe("text/csv");
		expect(await file.text()).toBe("local");
	});

	it("reports a daemon refusal", async () => {
		await expect(readArtifactAsFile(base, deps({ fetch: async () => new Response("", { status: 404 }) }))).rejects.toThrow("404");
	});

	it("reads a cloud session's file under a fresh file root", async () => {
		const reader = deps();
		const file = await readArtifactAsFile({ ...base, cloud: { orgId: "org1" } as ArtifactRow["cloud"] }, reader);
		expect(reader.createSessionArtifactAccess).toHaveBeenCalledWith("org1", "s1", expect.anything());
		expect(reader.fetchCloudFile).toHaveBeenCalledWith("https://cp.example.com/api/cloud/v1/artifact-files/tok/out/churn%20q3.csv");
		expect(await file.text()).toBe("cloud");
	});

	it("reads a shared link through a fresh view, under the link's name", async () => {
		const reader = deps();
		const file = await readArtifactAsFile({ ...base, name: "q4-roadmap.html", shared: { linkId: "l1", access: "restricted" } }, reader);
		expect(reader.viewArtifactShare).toHaveBeenCalledWith("l1", expect.anything());
		expect(reader.fetchSharedFile).toHaveBeenCalledWith("https://abc.share.example.com/?vt=t");
		expect(file.name).toBe("q4-roadmap.html");
		expect(file.type).toBe("text/html");
	});

	it("refuses a shared or cloud artifact while signed out of Cloud", async () => {
		const signedOut = deps({ viewArtifactShare: undefined, createSessionArtifactAccess: undefined, cloudBaseUrl: "" });
		await expect(readArtifactAsFile({ ...base, shared: { linkId: "l1", access: "anyone" } }, signedOut)).rejects.toThrow();
		await expect(readArtifactAsFile({ ...base, cloud: { orgId: "org1" } as ArtifactRow["cloud"] }, signedOut)).rejects.toThrow();
	});
});

describe("artifactMimeType", () => {
	it("prefers a declared type, else the extension", () => {
		expect(artifactMimeType("a.bin", "image/png")).toBe("image/png");
		expect(artifactMimeType("a.PNG", "application/octet-stream")).toBe("image/png");
		expect(artifactMimeType("notes")).toBe("");
	});
});
