// @vitest-environment node
import { createHash } from "node:crypto";
import { openSync, closeSync, writeSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ ipcMain: {} }));
vi.mock("./cloud-auth", () => ({ getCloudAccessToken: vi.fn(async () => "token-1") }));

import { CLOUD_SHARE_PROGRESS_CHANNEL, MAX_LISTED_PAGE_FILE_SKIPS, MAX_SCANNED_PAGE } from "../shared/cloud-share";
import { registerCloudShareIpc } from "./cloud-share-ipc";
import { artifactRecordKey, DaemonShareLinkRecords, shareRecordKey } from "./cloud-share-links";
import { FileShareLinkRecords } from "./test-fixtures/share-link-records";

// Built at runtime so the repository's secret scanner does not flag the fixture.
const SHARE_ID = "0b6e7a3c-2f4d-4a51-9c8e-1d2f3a4b5c6d";
const ORG_ID = "a1a1a1a1-0000-4000-8000-000000000001";
const CLOUD_SESSION_ID = "a1a1a1a1-0000-4000-8000-0000000000a1";
const CLOUD_SESSION_PATH = `/api/cloud/v1/orgs/${ORG_ID}/sessions/${CLOUD_SESSION_ID}`;
const CLOUD_SHA256 = "0".repeat(64);
const GRANT_ID = "6f1c3a1e-2b4d-4c5e-8f7a-9b0c1d2e3f40";

let dataDir: string;

beforeEach(async () => {
	dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ao-share-ipc-"));
	await fs.mkdir(path.join(dataDir, "artifacts", "sess-1", "docs"), { recursive: true });
	await fs.writeFile(path.join(dataDir, "artifacts", "sess-1", "docs", "report.html"), "<h1>quarterly</h1>!!");
	await fs.writeFile(path.join(dataDir, "artifacts", "sess-1", "clip.mp4"), "video");
	await fs.writeFile(path.join(dataDir, "artifacts", "sess-1", "clip.mkv"), "video");
	await fs.writeFile(path.join(dataDir, "artifacts", "sess-1", "clip.ogv"), "video");
});

afterEach(async () => {
	await fs.rm(dataDir, { recursive: true, force: true });
});

const HOST_ID = "https://h-vm.useao.dev";
/** The part size the fake control plane hands out, as a real one sizes a page's parts. */
const PART_SIZE = 8 << 20;
const HOST_PROXY = "http://127.0.0.1:9/proxy-token";

/** A remote host's artifact as its daemon serves it: bytes, and the modification time its tag names. */
type HostArtifact = { body: string; mtimeNs: bigint; tag?: boolean; shortBy?: number; served?: () => void; status?: number; resolvesTo?: string; sendsResolved?: false };

function setup(options: { token?: string | null; finalizeStatus?: number; finalizeCode?: string; shareStatus?: number; shareCode?: string; listStatus?: number; unreachable?: boolean; shares?: unknown[]; listGate?: Promise<void>; hostFiles?: Map<string, HostArtifact>; files?: boolean; refuseVideos?: boolean; cloudFiles?: Map<string, string>; cloudListStatus?: number; cloudListUnreachable?: boolean; sharePredatesFiles?: boolean; sharePageFiles?: unknown; pageEntries?: boolean; pageFileBatches?: boolean; keeps?: string[]; pageLibraries?: boolean; libraries?: Record<string, { type: string; body: string }> } = {}) {
	const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
	const requests: string[] = [];
	const bodies = new Map<string, unknown>();
	// Every body a path was sent, in order: a batched page's requests repeat.
	const posted = new Map<string, unknown[]>();
	const records = new FileShareLinkRecords(path.join(dataDir, "share-links.json"));
	const sent: unknown[] = [];
	// The bytes storage received, every part of every upload.
	const stored = { bytes: 0 };
	// What storage received for each upload, by its token ("tok" for the page), its parts in order.
	const uploaded = new Map<string, string>();
	const authorizations: Array<string | null> = [];
	const sender = { id: 7, isDestroyed: () => false, send: vi.fn((channel: string, value: unknown) => channel === CLOUD_SHARE_PROGRESS_CHANNEL && sent.push(value)) };
	const hostFiles = options.hostFiles ?? new Map<string, HostArtifact>();
	const hostRequests: string[] = [];
	// The CDNs a page's libraries are downloaded from.
	const libraryRequests: string[] = [];
	registerCloudShareIpc({
		fetchLibrary: vi.fn(async (url: string) => {
			libraryRequests.push(url);
			const served = options.libraries?.[url];
			return served ? new Response(served.body, { headers: { "content-type": served.type } }) : new Response("", { status: 404 });
		}),
		ipcMain: { handle: vi.fn((channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, handler)) },
		daemonDataDir: () => dataDir,
		snapshotDir: () => path.join(dataDir, "snapshots"),
		getToken: async () => (options.token === undefined ? "token-1" : options.token),
		records,
		hostApiBase: (hostId) => (hostId === HOST_ID ? HOST_PROXY : undefined),
		// The host's daemon, behind its proxy: the artifact route serves exact bytes tagged "<size>-<mtime ns>".
		fetchHost: vi.fn(async (url: string, init: RequestInit) => {
			const parsed = new URL(url);
			hostRequests.push(`${init.method ?? "GET"} ${parsed.pathname}${parsed.search}`);
			const prefix = "/proxy-token/api/v1/sessions/";
			const match = parsed.pathname.startsWith(prefix) ? /^([^/]+)\/preview\/files\/(.+)$/.exec(parsed.pathname.slice(prefix.length)) : null;
			const requested = match?.[2]?.split("/").map(decodeURIComponent).join("/") ?? "";
			const artifact = match && parsed.searchParams.get("source") === "artifact" ? hostFiles.get(`${decodeURIComponent(match[1] ?? "")}/${requested}`) : undefined;
			// The real route is GET-only: a HEAD is refused before the file is looked up.
			if (init.method === "HEAD") return new Response('{"error":"method not allowed"}', { status: 405 });
			if (!artifact) return new Response("", { status: 404 });
			if (artifact.status) return new Response("", { status: artifact.status });
			const bytes = Buffer.from(artifact.body);
			const headers = new Headers(artifact.tag === false
				? { "content-length": String(bytes.length), "last-modified": new Date(Number(artifact.mtimeNs / 1_000_000n)).toUTCString() }
				: { etag: `"${bytes.length}-${artifact.mtimeNs}"` });
			// The path the file resolves to once its symlinks are followed, as the daemon names it.
			if (artifact.sendsResolved !== false) headers.set("x-ao-artifact-path", (artifact.resolvesTo ?? requested).split("/").map(encodeURIComponent).join("/"));
			artifact.served?.();
			return new Response(bytes.subarray(0, bytes.length - (artifact.shortBy ?? 0)), { headers });
		}),
		fetch: vi.fn(async (url: string, init: RequestInit) => {
			const { pathname } = new URL(url);
			requests.push(`${init.method ?? "GET"} ${pathname}`);
			if (typeof init.body === "string") {
				bodies.set(pathname, JSON.parse(init.body));
				posted.set(pathname, [...(posted.get(pathname) ?? []), JSON.parse(init.body)]);
			}
			const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
			if (pathname.endsWith("/me/artifact-shares")) {
				if (options.unreachable) throw new TypeError("fetch failed");
				authorizations.push(new Headers(init.headers).get("authorization"));
				if (options.listStatus) return json({ code: "not_found" }, options.listStatus);
				// A list read the test holds back: it answers with the links as they were when requested.
				const shares = options.shares ?? [];
				if (options.listGate) await options.listGate;
				return json({ shares, limit: 3, used: 1, ...(options.pageEntries ? { pageEntries: true } : {}), ...(options.pageFileBatches ? { pageFileBatches: true } : {}), ...(options.pageLibraries ? { pageLibraries: true } : {}) });
			}
			// A control plane that does not serve videos yet (its CDN is off) refuses them.
			const video = (name: string) => options.refuseVideos && /\.(mp4|webm)$/.test(name);
			if (pathname.endsWith("/uploads/files") && options.files) {
				const { path: served } = JSON.parse(String(init.body)) as { path: string };
				if (served === "") return json({ code: "invalid_request", message: "path" }, 400);
				if (video(served)) return json({ code: "artifact_share_type_unsupported", message: "Videos can't be included in a shared page yet." }, 415);
				return json({ uploadToken: `file:${served}`, partSize: 1024, partCount: 1 }, 201);
			}
			if (pathname.endsWith("/uploads/files/complete") && options.files) {
				const { uploadToken } = JSON.parse(String(init.body)) as { uploadToken: string };
				return json({ fileToken: `ft:${uploadToken.slice("file:".length)}`, path: uploadToken.slice("file:".length), expiresAt: "" });
			}
			// A control plane that takes a page's files in batches: it keeps those named in keeps, and attaches the rest.
			if (pathname.endsWith("/uploads/files/keep") && options.pageFileBatches) {
				const { files } = JSON.parse(String(init.body)) as { files: Array<{ path: string }> };
				return json({ kept: files.map((kept) => kept.path).filter((kept) => options.keeps?.includes(kept)) });
			}
			if (pathname.endsWith("/uploads/files/attach") && options.pageFileBatches) {
				const { files } = JSON.parse(String(init.body)) as { files: unknown[] };
				return json({ attached: files.length });
			}
			if (pathname.endsWith("/uploads")) {
				const { name } = JSON.parse(String(init.body)) as { name: string };
				if (video(name)) return json({ code: "artifact_share_type_unsupported", message: "Sharing videos is coming soon." }, 415);
				// Parts as a real control plane sizes them, so a large page is sent whole.
				const { size } = JSON.parse(String(init.body)) as { size: number };
				return json({ uploadToken: "tok", partSize: PART_SIZE, partCount: Math.max(1, Math.ceil(size / PART_SIZE)) }, 201);
			}
			if (pathname.endsWith("/uploads/parts")) {
				const { uploadToken, parts } = JSON.parse(String(init.body)) as { uploadToken: string; parts: Array<{ partNumber: number }> };
				return json({ parts: parts.map(({ partNumber }) => ({ partNumber, method: "PUT", url: `https://s3.test/p?n=${partNumber}&t=${encodeURIComponent(uploadToken)}`, headers: {}, size: 0 })) });
			}
			if (pathname === "/p") {
				stored.bytes += (init.body as Uint8Array | undefined)?.byteLength ?? 0;
				const uploadToken = new URL(url).searchParams.get("t") ?? "";
				uploaded.set(uploadToken, (uploaded.get(uploadToken) ?? "") + Buffer.from((init.body as Uint8Array | undefined) ?? []).toString());
				return new Response("", { headers: { etag: '"e1"' } });
			}
			if (pathname.endsWith("/finalize")) {
				if (options.finalizeStatus) return json({ code: options.finalizeCode, message: "Free plan: up to 3 active links. Upgrade to share more." }, options.finalizeStatus);
				return json({ share: { id: SHARE_ID, slug: "abc", contentUrl: "https://abc.share.test/" }, replaced: false }, 201);
			}
			if (pathname.endsWith("/uploads/abort")) return new Response(null, { status: 204 });
			if (pathname === `${CLOUD_SESSION_PATH}/artifacts`) {
				// A dropped connection: fetch itself rejects.
				if (options.cloudListUnreachable) throw new TypeError("fetch failed");
				if (options.cloudListStatus) return json({ code: "unavailable", message: "Try again later." }, options.cloudListStatus);
				// A session's committed files: the plan, and any the test names, each with its SHA-256.
				const listed = [...(options.cloudFiles ?? [])].map(([name, body]) => ({ path: name, name: name.split("/").pop(), kind: "file", size: Buffer.byteLength(body), sha256: createHash("sha256").update(body).digest("hex") }));
				return json({ artifacts: [{ path: "reports/q3 plan.md", name: "q3 plan.md", kind: "markdown", size: 4096, sha256: "0".repeat(64) }, ...listed] });
			}
			if (pathname === `${CLOUD_SESSION_PATH}/artifacts/access`) return json({ filesPrefix: "/api/cloud/v1/artifact-files/acc-tok/", expiresAt: "" });
			if (pathname.startsWith("/api/cloud/v1/artifact-files/acc-tok/")) {
				const body = options.cloudFiles?.get(pathname.slice("/api/cloud/v1/artifact-files/acc-tok/".length).split("/").map(decodeURIComponent).join("/"));
				return body === undefined ? new Response("", { status: 404 }) : new Response(body);
			}
			if (pathname === `${CLOUD_SESSION_PATH}/artifacts/share/files` && options.pageFileBatches) {
				const { files, stageToken } = JSON.parse(String(init.body)) as { files: unknown[]; stageToken?: string };
				return json({ stageToken: stageToken ?? "stage-1", pageFiles: { included: files.length, refusedVideos: [], tooLargeVideos: [], missing: [] } });
			}
			if (pathname === `${CLOUD_SESSION_PATH}/artifacts/share`) {
				if (options.shareStatus) return json({ code: options.shareCode, message: "Refused." }, options.shareStatus);
				const listsFiles = "files" in (JSON.parse(String(init.body)) as object);
				// A control plane that predates a page's files refuses the field, as its strict decoder does.
				if (listsFiles && options.sharePredatesFiles) return json({ code: "invalid_request", message: "The request body is invalid." }, 400);
				return json({ share: { id: SHARE_ID, slug: "abc", contentUrl: "https://abc.share.test/" }, replaced: false, ...(listsFiles && !options.sharePredatesFiles ? { pageFiles: options.sharePageFiles } : {}) }, 201);
			}
			if (pathname === `/api/cloud/v1/me/artifact-shares/${SHARE_ID}/grants`) {
				const body = init.method === "POST" ? (JSON.parse(String(init.body)) as { emails?: string[]; orgId?: string; teamIds?: string[]; workspace?: boolean }) : { emails: ["maya@acme.co"] };
				const grants = (body.emails ?? []).map((email, index) => ({ id: `${GRANT_ID.slice(0, -1)}${index}`, email: email.toLowerCase(), createdAt: "" }));
				// Answering without teams, as a control plane that predates team sharing does.
				if (!body.orgId) return json({ grants });
				const subject = (teamId?: string) => ({ id: GRANT_ID, orgId: body.orgId, ...(teamId ? { teamId } : {}), name: teamId ? "Design" : "Acme", memberCount: 3, createdAt: "" });
				return json({ grants, teams: (body.teamIds ?? []).map(subject), workspaces: body.workspace ? [subject()] : [] });
			}
			if (init.method === "PATCH" && pathname === `/api/cloud/v1/me/artifact-shares/${SHARE_ID}`) {
				return json({ id: SHARE_ID, slug: "abc", contentUrl: "https://abc.share.test/", ...(JSON.parse(String(init.body)) as object) });
			}
			if (init.method === "DELETE" && pathname.includes("/me/artifact-shares/")) return new Response(null, { status: 204 });
			return new Response("", { status: 404 });
		}),
	});
	const invoke = (channel: string, value?: unknown, ...rest: unknown[]) => handlers.get(channel)!({ sender }, value, ...rest);
	const file = { baseUrl: "https://cp.test", sessionId: "sess-1", path: "docs/report.html", projectId: "proj-1" };
	const cloudFile = { source: "cloud", baseUrl: "https://cp.test", orgId: ORG_ID, sessionId: CLOUD_SESSION_ID, path: "reports/q3 plan.md", projectId: "" };
	// Publishes as the popover does: with the fingerprint of the inspection it shows.
	const publish = async (target: Record<string, unknown> = file) => {
		const { fingerprint } = (await invoke("cloudShare:inspect", target)) as { fingerprint: string };
		return invoke("cloudShare:publish", { ...target, fingerprint });
	};
	const hostFile = { source: "host", hostId: HOST_ID, baseUrl: "https://cp.test", sessionId: "sess-1", path: "docs/deck.html", projectId: "proj-9", artifactId: "art-7" };
	return { invoke, publish, file, cloudFile, hostFile, hostFiles, hostRequests, libraryRequests, requests, bodies, posted, records, sent, stored, uploaded, handlers, sender, authorizations };
}

async function snapshots(): Promise<string[]> {
	return fs.readdir(path.join(dataDir, "snapshots")).catch(() => []);
}

describe("cloudShare IPC", () => {
	it("inspects a file from its metadata, without reading it, uploading it or calling the control plane", async () => {
		const { invoke, file, requests } = setup();
		const read = vi.spyOn(fs, "readFile");
		await expect(invoke("cloudShare:inspect", file)).resolves.toEqual({
			name: "report.html", size: 20, unsupported: false, fingerprint: expect.stringMatching(/^20:\d+$/),
		});
		// Only this computer's publish records are read, never the file.
		expect(read.mock.calls.map(([target]) => String(target)).filter((target) => target.endsWith("report.html"))).toEqual([]);
		expect(requests).toEqual([]);
		read.mockRestore();
	});

	it("tells whether a published file changed since, from its size and modification time", async () => {
		const { invoke, publish, file, requests } = setup();
		await publish();
		requests.length = 0;
		const unchanged = await invoke("cloudShare:inspect", file) as { fingerprint: string; publishedFingerprint?: string; shareId?: string };
		expect(unchanged).toMatchObject({ shareId: SHARE_ID, publishedFingerprint: unchanged.fingerprint });
		// Rewritten since: its size and modification time differ from the published fingerprint's.
		const later = new Date(Date.now() + 60_000);
		await fs.writeFile(path.join(dataDir, "artifacts", "sess-1", "docs", "report.html"), "new content");
		await fs.utimes(path.join(dataDir, "artifacts", "sess-1", "docs", "report.html"), later, later);
		const changed = await invoke("cloudShare:inspect", file) as { fingerprint: string; publishedFingerprint?: string };
		expect(changed.fingerprint).not.toBe(changed.publishedFingerprint);
		expect(requests).toEqual([]);
	});

	it("compares a cloud file's listed SHA-256 with the published one, with no request", async () => {
		const { invoke, cloudFile, requests } = setup();
		await invoke("cloudShare:publish", { ...cloudFile, fingerprint: CLOUD_SHA256 });
		requests.length = 0;
		await expect(invoke("cloudShare:inspect", { ...cloudFile, fingerprint: CLOUD_SHA256 })).resolves.toEqual({
			name: "q3 plan.md", unsupported: false, fingerprint: CLOUD_SHA256, shareId: SHARE_ID, publishedFingerprint: CLOUD_SHA256,
		});
		await expect(invoke("cloudShare:inspect", { ...cloudFile, fingerprint: "1".repeat(64) })).resolves.toMatchObject({ fingerprint: "1".repeat(64), publishedFingerprint: CLOUD_SHA256 });
		expect(requests).toEqual([]);
	});

	it("says whether a file's bytes are the ones its link serves, however it was published", async () => {
		const mtimeNs = 1_790_000_000_123_456_789n;
		const { invoke, file: page, cloudFile, hostFile: hostPageFile } = setup({ hostFiles: new Map<string, HostArtifact>([["sess-1/docs/deck.html", { body: "<h1>deck</h1>", mtimeNs }], ["sess-1/docs/deck.md", { body: "<h1>deck</h1>", mtimeNs }]]) });
		await fs.writeFile(path.join(dataDir, "artifacts", "sess-1", "docs", "report.md"), "<h1>quarterly</h1>!!");
		const file = { ...page, path: "docs/report.md" };
		const hostFile = { ...hostPageFile, path: "docs/deck.md" };
		const content = (body: string) => ({ published: { size: Buffer.byteLength(body), sha256: createHash("sha256").update(body).digest("hex") } });
		const matches = async (target: unknown, options: unknown) => ((await invoke("cloudShare:inspect", target, options)) as { contentMatches?: boolean }).contentMatches;
		// Nothing was published from this computer: only the bytes are compared.
		await expect(matches(file, content("<h1>quarterly</h1>!!"))).resolves.toBe(true);
		await expect(matches(file, content("<h1>quarterly</h1>??"))).resolves.toBe(false);
		await expect(matches(file, content("<h1>q</h1>"))).resolves.toBe(false);
		await expect(matches(file, undefined)).resolves.toBeUndefined();
		await expect(matches(hostFile, content("<h1>deck</h1>"))).resolves.toBe(true);
		await expect(matches(hostFile, content("<h1>desk</h1>"))).resolves.toBe(false);
		// A page's link may serve it rewritten to load copied libraries, which only the publisher's record tells.
		await expect(matches(page, content("<h1>quarterly</h1>!!"))).resolves.toBe(true);
		await expect(matches(page, content("<h1>quarterly</h1>??"))).resolves.toBeUndefined();
		await expect(matches(page, content("<h1>q</h1>"))).resolves.toBeUndefined();
		await expect(matches(hostPageFile, content("<h1>deck</h1>"))).resolves.toBe(true);
		await expect(matches(hostPageFile, content("<h1>desk</h1>"))).resolves.toBeUndefined();
		await expect(matches({ ...cloudFile, fingerprint: CLOUD_SHA256 }, { published: { size: 1, sha256: CLOUD_SHA256 } })).resolves.toBe(true);
		await expect(matches({ ...cloudFile, fingerprint: CLOUD_SHA256 }, { published: { size: 1, sha256: "1".repeat(64) } })).resolves.toBe(false);
	});

	it("reads a large file once per version to compare it with its link, and a small one each time", async () => {
		const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
		const large = "a".repeat(1024 * 1024 + 1);
		await fs.writeFile(path.join(docs, "report.md"), large);
		const hostFiles = new Map<string, HostArtifact>([["sess-1/docs/deck.md", { body: large, mtimeNs: 1_790_000_000_000_000_000n }]]);
		const { invoke, publish, hostRequests, ...pages } = setup({ hostFiles });
		const file = { ...pages.file, path: "docs/report.md" };
		const hostFile = { ...pages.hostFile, path: "docs/deck.md" };
		const linked = (body: string) => ({ published: { size: body.length, sha256: createHash("sha256").update(body).digest("hex") } });
		const compared = async (target: unknown, body: string) => {
			const before = hostRequests.length;
			const { contentMatches } = (await invoke("cloudShare:inspect", target, linked(body))) as { contentMatches?: boolean };
			return { contentMatches, requests: hostRequests.length - before };
		};
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "published" });
		// Hashed as it was published: only its headers are asked for.
		await expect(compared(hostFile, large)).resolves.toEqual({ contentMatches: true, requests: 1 });
		// The link was republished from elsewhere.
		await expect(compared(hostFile, large.replace("a", "b"))).resolves.toEqual({ contentMatches: false, requests: 1 });
		const other = large.replace("a", "c");
		hostFiles.set("sess-1/docs/deck.md", { body: other, mtimeNs: 1_790_000_001_000_000_000n });
		await expect(compared(hostFile, large)).resolves.toEqual({ contentMatches: false, requests: 3 });
		await expect(compared(hostFile, other)).resolves.toEqual({ contentMatches: true, requests: 1 });
		// A small one rewritten under the same size and time is still told apart.
		hostFiles.set("sess-1/docs/deck.md", { body: "one", mtimeNs: 1_790_000_002_000_000_000n });
		await expect(compared(hostFile, "one")).resolves.toMatchObject({ contentMatches: true });
		hostFiles.set("sess-1/docs/deck.md", { body: "two", mtimeNs: 1_790_000_002_000_000_000n });
		await expect(compared(hostFile, "one")).resolves.toMatchObject({ contentMatches: false });

		const open = vi.spyOn(fs, "open");
		await expect(compared(file, large)).resolves.toMatchObject({ contentMatches: true });
		const first = open.mock.calls.length;
		await expect(compared(file, large)).resolves.toMatchObject({ contentMatches: true });
		expect(open.mock.calls.length - first).toBe(first - 1);
		open.mockRestore();
		// Rewritten, its size and modification time put back.
		const { atime, mtime } = await fs.stat(path.join(docs, "report.md"));
		await fs.writeFile(path.join(docs, "report.md"), other);
		await fs.utimes(path.join(docs, "report.md"), atime, mtime);
		await expect(compared(file, large)).resolves.toMatchObject({ contentMatches: false });
	});

	it("does not say whether a file written to while it was read matches its link", async () => {
		const body = "<h1>deck</h1>";
		const hostFiles = new Map<string, HostArtifact>();
		let served = 0;
		// Rewritten once its bytes were sent, under the size and content first served.
		hostFiles.set("sess-1/docs/deck.html", { body, mtimeNs: 1_790_000_000_000_000_000n, served: () => {
			served += 1;
			if (served === 2) hostFiles.get("sess-1/docs/deck.html")!.mtimeNs += 5_000_000_000n;
		} });
		const { invoke, hostFile } = setup({ hostFiles });
		await expect(invoke("cloudShare:inspect", hostFile, { published: { size: body.length, sha256: createHash("sha256").update(body).digest("hex") } })).resolves.not.toHaveProperty("contentMatches");
	});

	it("publishes when the window asks, with no second confirmation", async () => {
		const { publish, requests, sent } = setup();
		const result = await publish();
		expect(result).toMatchObject({ status: "published", share: { id: SHARE_ID }, replaced: false });
		expect(requests).toContain("POST /api/cloud/v1/me/artifact-shares/finalize");
		// Preparing the snapshot is the first half of the progress, the upload the second.
		expect(sent).toEqual([
			{ sessionId: "sess-1", path: "docs/report.html", sentBytes: 20, totalBytes: 40 },
			{ sessionId: "sess-1", path: "docs/report.html", sentBytes: 40, totalBytes: 40 },
		]);
		expect(await snapshots()).toEqual([]);
	});

	it("remembers the link a file was published to until it is unpublished", async () => {
		const { invoke, publish, file, records } = setup();
		await expect(invoke("cloudShare:inspect", file)).resolves.not.toHaveProperty("shareId");
		await publish();
		await expect(invoke("cloudShare:inspect", file)).resolves.toMatchObject({ shareId: SHARE_ID });
		const reopened = new FileShareLinkRecords(path.join(dataDir, "share-links.json"));
		await expect(reopened.get(shareRecordKey("https://cp.test", "sess-1", "docs/report.html"))).resolves.toBe(SHARE_ID);
		// Another control plane's record is a different file.
		await expect(invoke("cloudShare:inspect", { ...file, baseUrl: "https://other.test" })).resolves.not.toHaveProperty("shareId");

		await invoke("cloudShare:unpublish", { baseUrl: "https://cp.test", shareId: SHARE_ID });
		await expect(invoke("cloudShare:inspect", file)).resolves.not.toHaveProperty("shareId");
		await expect(records.get(shareRecordKey("https://cp.test", "sess-1", "docs/report.html"))).resolves.toBeUndefined();
	});

	it("keeps an active link's URL in its record, which the daemon shows agents", async () => {
		const key = shareRecordKey("https://cp.test", "sess-1", "docs/report.html");
		const stored = async () => JSON.parse(await fs.readFile(path.join(dataDir, "share-links.json"), "utf8"))[key];
		await setup().publish();
		expect(await stored()).toMatchObject({ shareId: SHARE_ID, url: "https://abc.share.test/" });

		await fs.writeFile(path.join(dataDir, "share-links.json"), JSON.stringify({ [key]: SHARE_ID }));
		const share = { id: SHARE_ID, slug: "abc", name: "report.html", contentUrl: "https://abc.share.test/", viewerUrl: "https://share.test/abc" };
		await setup({ shares: [share] }).invoke("cloudShare:list", { baseUrl: "https://cp.test" });
		// With who it opens for: a link listed with no access is public.
		expect(await stored()).toEqual({ shareId: SHARE_ID, url: "https://share.test/abc", access: "anyone" });
		await setup({ shares: [{ ...share, access: "restricted" }] }).invoke("cloudShare:list", { baseUrl: "https://cp.test" });
		expect(await stored()).toEqual({ shareId: SHARE_ID, url: "https://share.test/abc", access: "restricted" });

		const { invoke, file } = setup({ shares: [{ ...share, revokedAt: "2026-11-01T00:00:00Z" }] });
		await invoke("cloudShare:list", { baseUrl: "https://cp.test" });
		expect(await stored()).toBe(SHARE_ID);
		await expect(invoke("cloudShare:inspect", file)).resolves.toMatchObject({ shareId: SHARE_ID });
	});

	it("drops a link's URL once the control plane no longer lists it, and keeps other control planes' links", async () => {
		const key = shareRecordKey("https://cp.test", "sess-1", "docs/report.html");
		const other = shareRecordKey("https://other.test", "sess-1", "docs/report.html");
		const recordsFile = path.join(dataDir, "share-links.json");
		await fs.writeFile(recordsFile, JSON.stringify({
			[key]: { shareId: SHARE_ID, url: "https://share.test/abc" },
			[other]: { shareId: "other-share", url: "https://other.share.test/" },
		}));
		await setup({ shares: [] }).invoke("cloudShare:list", { baseUrl: "https://cp.test" });
		const records = JSON.parse(await fs.readFile(recordsFile, "utf8"));
		expect(records[key]).toBe(SHARE_ID);
		expect(records[other]).toEqual({ shareId: "other-share", url: "https://other.share.test/" });
	});

	it("remembers what a file held when it was published, so a later change shows", async () => {
		const { invoke, publish, file } = setup();
		await expect(invoke("cloudShare:inspect", file)).resolves.not.toHaveProperty("publishedFingerprint");
		await publish();
		const published = await invoke("cloudShare:inspect", file) as { fingerprint: string; publishedFingerprint?: string };
		expect(published.publishedFingerprint).toBe(published.fingerprint);
		await fs.writeFile(path.join(dataDir, "artifacts", "sess-1", "docs", "report.html"), "a newer version of the report");
		const changed = await invoke("cloudShare:inspect", file) as { fingerprint: string; publishedFingerprint?: string };
		expect(changed.publishedFingerprint).toBe(published.fingerprint);
		expect(changed.fingerprint).not.toBe(published.fingerprint);
	});

	it("republishes a changed file to its link, which clears the change", async () => {
		const { invoke, publish, file, bodies } = setup();
		await publish();
		await fs.writeFile(path.join(dataDir, "artifacts", "sess-1", "docs", "report.html"), "a newer version of the report");
		const changed = await invoke("cloudShare:inspect", file) as { fingerprint: string };
		const result = await invoke("cloudShare:publish", { ...file, fingerprint: changed.fingerprint, shareId: SHARE_ID });
		expect(result).toMatchObject({ status: "published", share: { id: SHARE_ID } });
		// An update names the link, and where the file is now, so the link
		// follows a file moved to another folder.
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/uploads")).toMatchObject({ shareId: SHARE_ID, project: "proj-1", feature: "sess-1/docs" });
		await expect(invoke("cloudShare:inspect", file)).resolves.toMatchObject({ shareId: SHARE_ID, publishedFingerprint: changed.fingerprint, fingerprint: changed.fingerprint });
	});

	it("follows a renamed file to the link it was published to, by its artifact ID", async () => {
		const { invoke, publish, file, bodies } = setup();
		const artifact = { ...file, artifactId: "art-1" };
		const before = await invoke("cloudShare:inspect", artifact) as { fingerprint: string };
		await publish({ ...artifact, fingerprint: before.fingerprint });
		await fs.mkdir(path.join(dataDir, "artifacts", "sess-1", "final"), { recursive: true });
		await fs.rename(path.join(dataDir, "artifacts", "sess-1", "docs", "report.html"), path.join(dataDir, "artifacts", "sess-1", "final", "summary.html"));
		const renamed = { ...artifact, path: "final/summary.html" };
		const inspection = await invoke("cloudShare:inspect", renamed) as { fingerprint: string };
		expect(inspection).toMatchObject({ name: "summary.html", shareId: SHARE_ID, publishedFingerprint: before.fingerprint });
		// Republish updates that link under the file's new name.
		const result = await invoke("cloudShare:publish", { ...renamed, fingerprint: inspection.fingerprint, shareId: SHARE_ID });
		expect(result).toMatchObject({ status: "published", share: { id: SHARE_ID } });
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/uploads")).toMatchObject({ name: "summary.html", shareId: SHARE_ID });
	});

	it("moves a record kept by path to the file's artifact ID", async () => {
		const recordsFile = path.join(dataDir, "share-links.json");
		await fs.writeFile(recordsFile, JSON.stringify({ [shareRecordKey("https://cp.test", "sess-1", "docs/report.html")]: SHARE_ID }));
		const { invoke, file } = setup();
		await expect(invoke("cloudShare:inspect", { ...file, artifactId: "art-1" })).resolves.toMatchObject({ shareId: SHARE_ID });
		const records = JSON.parse(await fs.readFile(recordsFile, "utf8"));
		expect(records).toEqual({ [artifactRecordKey("https://cp.test", "sess-1", "art-1")]: SHARE_ID });
	});

	it("reads a record kept before fingerprints were, as a link with nothing to compare", async () => {
		await fs.writeFile(path.join(dataDir, "share-links.json"), JSON.stringify({ [shareRecordKey("https://cp.test", "sess-1", "docs/report.html")]: SHARE_ID }));
		const { invoke, file, records } = setup();
		const inspection = await invoke("cloudShare:inspect", file);
		expect(inspection).toMatchObject({ shareId: SHARE_ID });
		expect(inspection).not.toHaveProperty("publishedFingerprint");
		await records.forgetShare(SHARE_ID);
		await expect(records.get(shareRecordKey("https://cp.test", "sess-1", "docs/report.html"))).resolves.toBeUndefined();
	});

	it("names the document by project, session and folder", async () => {
		const { publish, bodies } = setup();
		await publish();
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/uploads")).toMatchObject({
			name: "report.html", size: 20, project: "proj-1", feature: "sess-1/docs",
		});
	});

	it("turns refusals into results the dialog can act on", async () => {
		// A video browsers cannot play is refused before anything is sent.
		const unplayable = setup();
		for (const name of ["clip.mkv", "clip.ogv"]) {
			await expect(unplayable.invoke("cloudShare:inspect", { ...unplayable.file, path: name })).resolves.toMatchObject({ unsupported: true });
			await expect(unplayable.invoke("cloudShare:publish", { ...unplayable.file, path: name })).resolves.toEqual({
				status: "unsupported", message: "This video format can't be played in a browser. Use MP4, MOV or WebM.",
			});
		}
		expect(unplayable.requests).toEqual([]);

		// A playable video goes to the control plane, which refuses it while it serves none.
		const video = setup({ refuseVideos: true });
		await expect(video.invoke("cloudShare:inspect", { ...video.file, path: "clip.mp4" })).resolves.toMatchObject({ unsupported: false });
		await expect(video.publish({ ...video.file, path: "clip.mp4" })).resolves.toEqual({ status: "unsupported", message: "Sharing videos is coming soon." });

		// One that serves videos publishes it as any other file.
		const served = setup();
		await expect(served.publish({ ...served.file, path: "clip.mp4" })).resolves.toMatchObject({ status: "published" });

		const limit = setup({ finalizeStatus: 409, finalizeCode: "artifact_share_limit_reached" });
		await expect(limit.publish()).resolves.toEqual({
			status: "limit", message: "Free plan: up to 3 active links. Upgrade to share more.",
		});
		expect(limit.requests).toContain("POST /api/cloud/v1/me/artifact-shares/uploads/abort");

		const signedOut = setup({ token: null });
		await expect(signedOut.invoke("cloudShare:publish", signedOut.file)).resolves.toEqual({ status: "signed_out" });
		expect(signedOut.requests).toEqual([]);

		// Other refusals carry a category for telemetry beside their message.
		const tooLarge = setup({ finalizeStatus: 413, finalizeCode: "payload_too_large" });
		await expect(tooLarge.publish()).resolves.toMatchObject({ status: "error", failure: "too_large" });
		const other = setup({ finalizeStatus: 400, finalizeCode: "invalid_request" });
		const refused = await other.publish();
		expect(refused).toMatchObject({ status: "error" });
		expect(refused).not.toHaveProperty("failure");
	});

	it("refuses malformed requests and files outside the artifacts folder", async () => {
		const { invoke, file } = setup();
		// A file outside the artifacts folder is a refusal the popover shows.
		await expect(invoke("cloudShare:publish", { ...file, path: "../../etc/passwd" })).resolves.toMatchObject({ status: "error" });
		await expect(invoke("cloudShare:publish", { ...file, projectId: 5 })).rejects.toThrow("Not a file to share");
		// An empty project would name a second document for the same file.
		await expect(invoke("cloudShare:publish", { ...file, projectId: "" })).rejects.toThrow("Not a file to share");
		await expect(invoke("cloudShare:list", {})).rejects.toThrow("Not a control plane");
		await expect(invoke("cloudShare:unpublish", { baseUrl: "https://cp.test", shareId: "../x" })).rejects.toThrow("Not a share link");
	});

	it("reads a cloud file's version from its session's list only when the renderer did not name it, and never downloads it", async () => {
		const { invoke, cloudFile, requests } = setup();
		await expect(invoke("cloudShare:inspect", cloudFile)).resolves.toEqual({
			name: "q3 plan.md", size: 4096, unsupported: false, fingerprint: CLOUD_SHA256,
		});
		expect(requests).toEqual([`GET ${CLOUD_SESSION_PATH}/artifacts`]);
	});

	it("publishes a cloud session's file without uploading it", async () => {
		const { invoke, cloudFile, requests, bodies, records } = setup();
		await expect(invoke("cloudShare:publish", { ...cloudFile, fingerprint: CLOUD_SHA256 })).resolves.toMatchObject({ status: "published", share: { id: SHARE_ID } });
		expect(requests).toEqual([`POST ${CLOUD_SESSION_PATH}/artifacts/share`]);
		// The control plane shares only the version the person was shown.
		expect(bodies.get(`${CLOUD_SESSION_PATH}/artifacts/share`)).toEqual({ path: "reports/q3 plan.md", sha256: CLOUD_SHA256 });
		// The link is remembered apart from any local session's file.
		await expect(invoke("cloudShare:inspect", cloudFile)).resolves.toMatchObject({ shareId: SHARE_ID, publishedFingerprint: CLOUD_SHA256 });
		await expect(records.get(shareRecordKey("https://cp.test", CLOUD_SESSION_ID, "reports/q3 plan.md"))).resolves.toBeUndefined();

		// Cancel does not stop a cloud share midway: the control plane may
		// already have made the link, so it is waited for and shown.
		const publishing = invoke("cloudShare:publish", { ...cloudFile, fingerprint: CLOUD_SHA256, shareId: SHARE_ID });
		await invoke("cloudShare:cancel");
		await expect(publishing).resolves.toMatchObject({ status: "published", share: { id: SHARE_ID } });
		expect(bodies.get(`${CLOUD_SESSION_PATH}/artifacts/share`)).toEqual({ path: "reports/q3 plan.md", sha256: CLOUD_SHA256, shareId: SHARE_ID });
	});

	describe("a cloud session's HTML page", () => {
		const PAGE = "site/index.html";
		const HTML = `<img src="img/a.png"><img src="img/b.png"><img src="gone.png"><img src="../up.png"><video src="clip.webm"></video>`;
		const sha = (body: string) => createHash("sha256").update(body).digest("hex");
		const page = { source: "cloud", baseUrl: "https://cp.test", orgId: ORG_ID, sessionId: CLOUD_SESSION_ID, path: PAGE, projectId: "", fingerprint: sha(HTML) };
		const session = () => new Map([[PAGE, HTML], ["site/img/a.png", "png-a"], ["site/img/b.png", "png-b"], ["site/clip.webm", "video"], ["up.png", "png"]]);

		it("lists the files it uses for the control plane to copy beside it, and says what was left out", async () => {
			const { invoke, requests, bodies } = setup({
				cloudFiles: session(),
				// The control plane no longer finds b.png and does not serve videos.
				sharePageFiles: { included: 1, refusedVideos: ["clip.webm"], tooLargeVideos: [], missing: ["img/b.png"] },
			});
			await expect(invoke("cloudShare:publish", page)).resolves.toMatchObject({
				status: "published", share: { id: SHARE_ID },
				// gone.png and ../up.png are left out here; b.png and the video by the control plane.
				pageFiles: { included: 1, skipped: 4, videos: 1, unsupported: false },
			});
			expect(bodies.get(`${CLOUD_SESSION_PATH}/artifacts/share`)).toEqual({
				path: PAGE, sha256: sha(HTML),
				// Each bound to the version listed, which the control plane copies or leaves out as missing.
				files: [
					{ path: "img/a.png", artifactPath: "site/img/a.png", sha256: sha("png-a") },
					{ path: "img/b.png", artifactPath: "site/img/b.png", sha256: sha("png-b") },
					{ path: "clip.webm", artifactPath: "site/clip.webm", sha256: sha("video") },
				],
			});
			// Only the page is read; its files are copied by the control plane, never downloaded here.
			expect(requests.filter((request) => request.includes("/artifact-files/"))).toEqual([`GET /api/cloud/v1/artifact-files/acc-tok/site/index.html`]);
		});

		it("does not copy what it loads from CDNs yet, and says so", async () => {
			const html = `<script src="${"https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js"}"></script><script src="https://evil.example/x.js"></script><img src="img/a.png">`;
			const { invoke, libraryRequests } = setup({
				cloudFiles: new Map([[PAGE, html], ["site/img/a.png", "png-a"]]),
				pageLibraries: true,
				sharePageFiles: { included: 1, refusedVideos: [], tooLargeVideos: [], missing: [] },
			});
			await expect(invoke("cloudShare:publish", { ...page, fingerprint: sha(html) })).resolves.toMatchObject({
				status: "published",
				pageFiles: { included: 1, skipped: 2, left: [
					{ reference: "https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js", reason: "cloud_session" },
					{ reference: "https://evil.example/x.js", reason: "library_host" },
				] },
			});
			expect(libraryRequests).toEqual([]);
		});

		it("includes a file beside the page's folder, serving the page at its own path, once the control plane can", async () => {
			const { invoke, bodies } = setup({ cloudFiles: session(), pageEntries: true, sharePageFiles: { included: 4, refusedVideos: [], tooLargeVideos: [], missing: [] } });
			await expect(invoke("cloudShare:publish", page)).resolves.toMatchObject({
				status: "published",
				pageFiles: { included: 4, skipped: 1, left: [{ reference: "gone.png", reason: "missing" }], outside: { count: 1, files: ["up.png"] } },
			});
			expect(bodies.get(`${CLOUD_SESSION_PATH}/artifacts/share`)).toMatchObject({
				entryPath: "site/index.html",
				files: [
					{ path: "site/img/a.png", artifactPath: "site/img/a.png" },
					{ path: "site/img/b.png", artifactPath: "site/img/b.png" },
					{ path: "up.png", artifactPath: "up.png" },
					{ path: "site/clip.webm", artifactPath: "site/clip.webm" },
				],
			});
		});

		it("sends what the page shows, not a file its links open, and never a name to save one under", async () => {
			const html = `<a href="img/a.png" download="Logo.png">Logo</a><img src="img/b.png">`;
			const cloudFiles = new Map([[PAGE, html], ["site/img/a.png", "png-a"], ["site/img/b.png", "png-b"]]);
			const sharePageFiles = { included: 1, refusedVideos: [], tooLargeVideos: [], missing: [] };
			const { invoke, bodies } = setup({ cloudFiles, sharePageFiles });
			const result = await invoke("cloudShare:publish", { ...page, fingerprint: sha(html) });
			expect(result).toMatchObject({ status: "published", pageFiles: { included: 1 } });
			expect((result as { pageFiles: object }).pageFiles).not.toHaveProperty("downloads");
			expect(bodies.get(`${CLOUD_SESSION_PATH}/artifacts/share`)).toMatchObject({ files: [
				{ path: "img/b.png", artifactPath: "site/img/b.png" },
			] });
			const files = (bodies.get(`${CLOUD_SESSION_PATH}/artifacts/share`) as { files: object[] }).files;
			expect(files.some((sent) => "downloadName" in sent)).toBe(false);
		});

		it("copies a page's files in batches under one stage token, past what one list takes, once the control plane can", async () => {
			const many = new Map([[PAGE, Array.from({ length: 450 }, (_, index) => `<img src="img/${index}.png">`).join("")]]);
			for (let index = 0; index < 450; index++) many.set(`site/img/${index}.png`, `png-${index}`);
			const { invoke, requests, posted } = setup({ cloudFiles: many, pageFileBatches: true });
			const result = await invoke("cloudShare:publish", { ...page, fingerprint: sha(many.get(PAGE)!) });
			// Every file is included: none left out for being past one list.
			expect(result).toMatchObject({ status: "published", share: { id: SHARE_ID }, pageFiles: { included: 450, skipped: 0 } });
			const staged = posted.get(`${CLOUD_SESSION_PATH}/artifacts/share/files`) as Array<{ files: unknown[]; stageToken?: string }>;
			expect(staged.map((batch) => batch.files.length)).toEqual([200, 200, 50]);
			// The first batch starts the stage; the others carry its token.
			expect(staged.map((batch) => batch.stageToken)).toEqual([undefined, "stage-1", "stage-1"]);
			// The share names the stage, not the files.
			const shared = posted.get(`${CLOUD_SESSION_PATH}/artifacts/share`) as Array<Record<string, unknown>>;
			expect(shared).toHaveLength(1);
			expect(shared[0]).toMatchObject({ path: PAGE, stageToken: "stage-1" });
			expect(shared[0]).not.toHaveProperty("files");
			expect(requests.filter((request) => request.endsWith("/me/artifact-shares"))).toHaveLength(1);
		});

		it("lists at most one list's files to a control plane that takes no batches", async () => {
			const many = new Map([[PAGE, Array.from({ length: 250 }, (_, index) => `<img src="img/${index}.png">`).join("")]]);
			for (let index = 0; index < 250; index++) many.set(`site/img/${index}.png`, `png-${index}`);
			const { invoke, bodies, posted } = setup({ cloudFiles: many, sharePageFiles: { included: 200, refusedVideos: [], tooLargeVideos: [], missing: [] } });
			await expect(invoke("cloudShare:publish", { ...page, fingerprint: sha(many.get(PAGE)!) })).resolves.toMatchObject({ status: "published", pageFiles: { included: 200 } });
			expect((bodies.get(`${CLOUD_SESSION_PATH}/artifacts/share`) as { files: unknown[] }).files).toHaveLength(200);
			expect(posted.get(`${CLOUD_SESSION_PATH}/artifacts/share/files`)).toBeUndefined();
		});

		it("offers to republish the page when a file it uses is committed again, deleted or appears, though the page did not", async () => {
			const files = session();
			const { invoke, records } = setup({ cloudFiles: files, sharePageFiles: { included: 3, refusedVideos: [], tooLargeVideos: [], missing: [] } });
			await expect(invoke("cloudShare:publish", page)).resolves.toMatchObject({ status: "published" });
			const inspect = () => invoke("cloudShare:inspect", page) as Promise<{ pageFilesChanged?: boolean }>;
			expect((await inspect()).pageFilesChanged).toBeUndefined();
			// Each file the page used, by its path in the session, with its committed SHA-256; a missing one as "".
			await expect(records.publishedPageFiles(shareRecordKey("https://cp.test", `cloud:${ORG_ID}/${CLOUD_SESSION_ID}`, PAGE))).resolves.toEqual({
				"site/img/a.png": sha("png-a"), "site/img/b.png": sha("png-b"), "site/clip.webm": sha("video"), "site/gone.png": "",
			});
			files.set("site/img/a.png", "png-a-v2");
			expect((await inspect()).pageFilesChanged).toBe(true);
			files.set("site/img/a.png", "png-a");
			expect((await inspect()).pageFilesChanged).toBeUndefined();
			files.delete("site/img/b.png");
			expect((await inspect()).pageFilesChanged).toBe(true);
			files.set("site/img/b.png", "png-b");
			// gone.png was missing when the page was published.
			files.set("site/gone.png", "png");
			expect((await inspect()).pageFilesChanged).toBe(true);
			// A delete that unpublishes the link reads the link alone.
			await expect(invoke("cloudShare:inspect", page, { linkOnly: true })).resolves.not.toHaveProperty("pageFilesChanged");
		});

		it("still shows the page's link when its files cannot be looked up", async () => {
			const options: Parameters<typeof setup>[0] = { cloudFiles: session(), sharePageFiles: { included: 3, refusedVideos: [], tooLargeVideos: [], missing: [] } };
			const { invoke } = setup(options);
			await expect(invoke("cloudShare:publish", page)).resolves.toMatchObject({ status: "published" });
			options.cloudListStatus = 503;
			const inspection = await invoke("cloudShare:inspect", page);
			expect(inspection).toMatchObject({ shareId: SHARE_ID, fingerprint: sha(HTML), publishedFingerprint: sha(HTML) });
			expect(inspection).toMatchObject({ pageFilesUnknown: true });
			expect(inspection).not.toHaveProperty("pageFilesChanged");
			options.cloudListStatus = undefined;
			options.cloudListUnreachable = true;
			await expect(invoke("cloudShare:inspect", page)).resolves.toMatchObject({ shareId: SHARE_ID, fingerprint: sha(HTML), pageFilesUnknown: true });
			options.cloudListUnreachable = false;
			await expect(invoke("cloudShare:inspect", page)).resolves.not.toHaveProperty("pageFilesUnknown");
		});

		it("does not take a page's files for unchanged when the daemon's record of them cannot be read", async () => {
			const { invoke, records } = setup({ cloudFiles: session(), sharePageFiles: { included: 3, refusedVideos: [], tooLargeVideos: [], missing: [] } });
			await expect(invoke("cloudShare:publish", page)).resolves.toMatchObject({ status: "published" });
			const compare = () => invoke("cloudShare:inspect", page, { published: { size: HTML.length, sha256: sha(HTML) } });
			await expect(compare()).resolves.not.toHaveProperty("pageFilesUnknown");
			const unreachable = new DaemonShareLinkRecords(async () => { throw new TypeError("fetch failed"); });
			vi.spyOn(records, "publishedPageFiles").mockImplementation((key) => unreachable.publishedPageFiles(key));
			await expect(compare()).resolves.toMatchObject({ contentMatches: true, pageFilesUnknown: true });
			vi.spyOn(records, "get").mockImplementation((key) => unreachable.get(key));
			await expect(compare()).resolves.toMatchObject({ contentMatches: true, pageFilesUnknown: true });
		});

		it("publishes the page alone, and says so, to a control plane that predates a page's files", async () => {
			const { invoke, bodies } = setup({ cloudFiles: session(), sharePredatesFiles: true });
			await expect(invoke("cloudShare:publish", page)).resolves.toMatchObject({
				status: "published", pageFiles: { included: 0, skipped: 2, unsupported: true },
			});
			expect(bodies.get(`${CLOUD_SESSION_PATH}/artifacts/share`)).toEqual({ path: PAGE, sha256: sha(HTML) });
		});

		it("shares nothing when the session committed another version of the page since it was shown", async () => {
			const files = session();
			const { invoke, requests } = setup({ cloudFiles: files });
			files.set(PAGE, `${HTML}<p>rewritten</p>`);
			await expect(invoke("cloudShare:publish", page)).resolves.toMatchObject({ status: "changed", inspection: { fingerprint: sha(`${HTML}<p>rewritten</p>`) } });
			expect(requests).not.toContain(`POST ${CLOUD_SESSION_PATH}/artifacts/share`);
		});

		it("shares nothing when the page read is not the version its list names", async () => {
			const files = session();
			// The list still names the shown version, but the bytes served are a newer one.
			const { invoke, requests } = setup({ cloudFiles: files });
			const listedGet = files.get.bind(files);
			files.get = (key: string) => (key === PAGE ? "<p>newer</p>" : listedGet(key));
			await expect(invoke("cloudShare:publish", page)).resolves.toMatchObject({ status: "changed" });
			expect(requests).not.toContain(`POST ${CLOUD_SESSION_PATH}/artifacts/share`);
		});

		it("offers to republish a page whose stylesheet could not be read at its listed version", async () => {
			const html = `<link rel="stylesheet" href="site.css">`;
			const files = new Map([[PAGE, html], ["site/site.css", "body { background: url(a.png) }"], ["site/a.png", "png"]]);
			// The list names the stylesheet's version, but the bytes served are a newer one: what it uses is not found.
			const { invoke } = setup({ cloudFiles: files, sharePageFiles: { included: 1, refusedVideos: [], tooLargeVideos: [], missing: [] } });
			const listedGet = files.get.bind(files);
			files.get = (key: string) => (key === "site/site.css" ? "body { background: url(b.png) }" : listedGet(key));
			const shown = { ...page, fingerprint: sha(html) };
			await expect(invoke("cloudShare:publish", shown)).resolves.toMatchObject({ status: "published" });
			files.get = listedGet;
			// Though the stylesheet is the version listed, the publish never looked in it.
			expect(((await invoke("cloudShare:inspect", shown)) as { pageFilesChanged?: boolean }).pageFilesChanged).toBe(true);
		});
	});

	it("turns a cloud file's refusals into results the popover can act on", async () => {
		const limit = setup({ shareStatus: 409, shareCode: "artifact_share_limit_reached" });
		await expect(limit.publish(limit.cloudFile)).resolves.toEqual({ status: "limit", message: "Refused." });

		// Another member's session: only its creator shares its files.
		const notOwner = setup({ shareStatus: 403, shareCode: "artifact_share_not_owner" });
		await expect(notOwner.publish(notOwner.cloudFile)).resolves.toEqual({ status: "not_owner" });

		// A file the session changed since it was shown is shown again.
		const changed = setup({ shareStatus: 409, shareCode: "artifact_share_source_changed" });
		await expect(changed.publish(changed.cloudFile)).resolves.toMatchObject({ status: "changed", inspection: { name: "q3 plan.md", fingerprint: CLOUD_SHA256 } });
		const unseen = setup();
		await expect(unseen.invoke("cloudShare:publish", unseen.cloudFile)).resolves.toMatchObject({ status: "changed" });
		expect(unseen.requests.filter((request) => request.endsWith("/share"))).toEqual([]);

		const unplayable = setup();
		await expect(unplayable.invoke("cloudShare:publish", { ...unplayable.cloudFile, path: "demo.mkv" })).resolves.toMatchObject({ status: "unsupported" });
		expect(unplayable.requests).toEqual([]);

		// A playable one is the control plane's to refuse.
		const video = setup({ shareStatus: 415, shareCode: "artifact_share_type_unsupported" });
		await expect(video.publish(video.cloudFile)).resolves.toEqual({ status: "unsupported", message: "Refused." });

		const signedOut = setup({ token: null });
		await expect(signedOut.invoke("cloudShare:publish", signedOut.cloudFile)).resolves.toEqual({ status: "signed_out" });

		const malformed = setup();
		await expect(malformed.invoke("cloudShare:publish", { ...malformed.cloudFile, orgId: "../x", fingerprint: CLOUD_SHA256 })).resolves.toEqual({ status: "error", message: "Not a cloud session's artifact." });
		await expect(malformed.invoke("cloudShare:publish", { ...malformed.cloudFile, orgId: undefined })).rejects.toThrow("Not a file to share");
		await expect(malformed.invoke("cloudShare:inspect", { ...malformed.cloudFile, path: "missing.md" })).rejects.toThrow("no longer available");
	});

	it("uploads the images a page uses with it and says what it left out", async () => {
		const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
		await fs.mkdir(path.join(docs, "images"));
		await fs.writeFile(path.join(docs, "images", "chart.png"), "png");
		await fs.writeFile(path.join(docs, "photo.jpg"), "jpeg");
		await fs.writeFile(path.join(docs, "clip.webm"), "video");
		await fs.writeFile(path.join(docs, "report.html"), `<img src="images/chart.png"><img src="photo.jpg"><video src="clip.webm"></video><img src="../clip.mp4"><img src="https://cdn.test/x.png">`);
		const { publish, requests, bodies, sent, records } = setup({ files: true, refuseVideos: true });
		const result = await publish();
		// The video is refused by a control plane that serves none yet; the page goes without it.
		expect(result).toMatchObject({ status: "published", pageFiles: { included: 2, skipped: 3, videos: 1, unsupported: false } });
		// Each is named as the page writes it, with why.
		// ../clip.mp4 is beside the page's folder, which this control plane cannot serve the page beside;
		// cdn.test is not a CDN whose files are copied, so the shared page cannot load it.
		expect(result).toMatchObject({ pageFiles: { left: [
			{ reference: "../clip.mp4", reason: "cloud_outdated" },
			{ reference: "https://cdn.test/x.png", reason: "library_host" },
			{ reference: "clip.webm", reason: "video" },
		] } });
		const starts = requests.filter((request) => request.endsWith("/uploads/files"));
		expect(starts).toHaveLength(3);
		// Recorded as missing, so the control plane taking videos later offers a republish.
		expect((await records.publishedPageFiles(JSON.stringify(["https://cp.test", "sess-1", "docs/report.html"])))?.["docs/clip.webm"]).toBe("");
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).toMatchObject({ files: [{ fileToken: "ft:images/chart.png" }, { fileToken: "ft:photo.jpg" }] });
		// Progress ends at the page's and its files' bytes, copied and sent.
		const last = sent.at(-1) as { sentBytes: number; totalBytes: number };
		const pageSize = (await fs.stat(path.join(docs, "report.html"))).size;
		expect(last).toMatchObject({ sentBytes: (pageSize + 3 + 4 + 5) * 2, totalBytes: (pageSize + 3 + 4 + 5) * 2 });
		expect(await snapshots()).toEqual([]);
	});

	it("uploads a file beside the page's folder and serves the page at its own path, once the control plane can", async () => {
		const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
		await fs.mkdir(path.join(docs, "images"));
		await fs.mkdir(path.join(dataDir, "artifacts", "sess-1", "shared"));
		await fs.writeFile(path.join(docs, "images", "chart.png"), "png");
		await fs.writeFile(path.join(dataDir, "artifacts", "sess-1", "shared", "logo.png"), "logo");
		await fs.writeFile(path.join(docs, "report.html"), `<img src="images/chart.png"><img src="../shared/logo.png">`);
		const { publish, bodies } = setup({ files: true, pageEntries: true });
		await expect(publish()).resolves.toMatchObject({ status: "published", pageFiles: { included: 2, skipped: 0, outside: { count: 1, files: ["shared/logo.png"] } } });
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).toMatchObject({
			entryPath: "docs/report.html",
			files: [{ fileToken: "ft:docs/images/chart.png" }, { fileToken: "ft:shared/logo.png" }],
		});
		expect(await snapshots()).toEqual([]);
	});

	it("sends no entry path for a page whose files are all in its folder", async () => {
		const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
		await fs.writeFile(path.join(docs, "a.png"), "png");
		await fs.writeFile(path.join(docs, "report.html"), `<img src="a.png">`);
		const { publish, bodies, requests } = setup({ files: true, pageEntries: true });
		const result = await publish();
		expect(result).toMatchObject({ status: "published", pageFiles: { included: 1 } });
		expect((result as { pageFiles: object }).pageFiles).not.toHaveProperty("outside");
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).not.toHaveProperty("entryPath");
		// Nothing beside the folder, so the control plane is not asked whether it can serve one.
		expect(requests.filter((request) => request.endsWith("/me/artifact-shares"))).toEqual([]);
	});

	describe("a page whose videos some browsers can't play", () => {
		/** An ISO box: its size, type and body. */
		const box = (type: string, ...body: Buffer[]): Buffer => {
			const inner = Buffer.concat(body);
			const header = Buffer.alloc(8);
			header.writeUInt32BE(8 + inner.length, 0);
			header.write(type, 4, "latin1");
			return Buffer.concat([header, inner]);
		};
		/** A video file whose one track is in format. */
		const video = (format: string) => Buffer.concat([
			box("ftyp", Buffer.from("isom\0\0\0\0isom")),
			box("moov", box("trak", box("mdia", box("minf", box("stbl", box("stsd", Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), box(format, Buffer.alloc(78)))))))),
			box("mdat", Buffer.alloc(64)),
		]);

		it("publishes them, and names those in HEVC or ProRes", async () => {
			const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
			await fs.writeFile(path.join(docs, "drone.mov"), video("hvc1"));
			await fs.writeFile(path.join(docs, "intro.mp4"), video("avc1"));
			await fs.writeFile(path.join(docs, "report.html"), `<video src="drone.mov"></video><video src="intro.mp4"></video>`);
			const { publish } = setup({ files: true });
			await expect(publish()).resolves.toMatchObject({
				status: "published",
				pageFiles: { included: 2, skipped: 0, limitedVideos: { count: 1, files: ["docs/drone.mov"] } },
			});
		});

		it("says nothing when every video plays everywhere", async () => {
			const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
			await fs.writeFile(path.join(docs, "intro.mp4"), video("avc1"));
			await fs.writeFile(path.join(docs, "report.html"), `<video src="intro.mp4"></video>`);
			const result = await setup({ files: true }).publish();
			expect(result).toMatchObject({ status: "published", pageFiles: { included: 1 } });
			expect((result as { pageFiles: object }).pageFiles).not.toHaveProperty("limitedVideos");
		});
	});

	describe("a page whose links open files", () => {
		it("uploads the pages its links open and leaves every other linked file behind", async () => {
			const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
			await fs.writeFile(path.join(docs, "data.csv"), "a,b");
			await fs.writeFile(path.join(docs, "report.pdf"), "pdf");
			await fs.writeFile(path.join(docs, "more.html"), "<p>More</p>");
			await fs.writeFile(path.join(docs, "report.html"), `<a href="data.csv" download="Q3 data.csv">CSV</a><a href="report.pdf">PDF</a><a href="more.html">More</a>`);
			const { publish, posted } = setup({ files: true });
			const result = await publish();
			expect(result).toMatchObject({ status: "published", pageFiles: { included: 1, skipped: 0 } });
			expect((result as { pageFiles: object }).pageFiles).not.toHaveProperty("downloads");
			const starts = posted.get("/api/cloud/v1/me/artifact-shares/uploads/files") as Array<{ path: string; downloadName?: string }>;
			expect(starts.map(({ path: at, downloadName }) => [at, downloadName])).toEqual([["more.html", undefined]]);
			expect(await snapshots()).toEqual([]);
		});
	});

	describe("a page that loads libraries from CDNs", () => {
		const FONTS = "https://fonts.googleapis.com/css2?family=Inter";
		const FONT = "https://fonts.gstatic.com/s/inter/v13/a.woff2";
		const CHART = "https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js";
		const HTML = `<link rel="stylesheet" href="${FONTS}"><script src="${CHART}"></script><img src="a.png">`;
		const libraries = {
			[FONTS]: { type: "text/css", body: `@font-face { src: url(${FONT}) }` },
			[FONT]: { type: "font/woff2", body: "wOF2" },
			[CHART]: { type: "text/javascript", body: "window.Chart = 1;" },
		};
		const sha = (body: string) => createHash("sha256").update(body).digest("hex");
		const writePage = async () => {
			const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
			await fs.writeFile(path.join(docs, "a.png"), "png");
			await fs.writeFile(path.join(docs, "report.html"), HTML);
		};

		it("copies them into its link and uploads the page rewritten to load the copies, once the control plane can", async () => {
			await writePage();
			const { publish, invoke, file, posted, bodies, sent, uploaded } = setup({ files: true, pageLibraries: true, libraries });
			const result = await publish();
			expect(result).toMatchObject({
				status: "published",
				pageFiles: { included: 4, skipped: 0, libraries: { count: 3, hosts: ["cdn.jsdelivr.net", "fonts.googleapis.com", "fonts.gstatic.com"], files: expect.arrayContaining([CHART, FONT]) } },
			});
			// Each copy names the URL it came from; the page's own file names none.
			const starts = posted.get("/api/cloud/v1/me/artifact-shares/uploads/files") as Array<{ path: string; sourceUrl?: string }>;
			expect(starts.map(({ path: at, sourceUrl }) => [at, sourceUrl])).toEqual(expect.arrayContaining([
				["a.png", undefined],
				["~lib/cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js", CHART],
				["~lib/fonts.gstatic.com/s/inter/v13/a.woff2", FONT],
				[expect.stringMatching(/^~lib\/fonts\.googleapis\.com\/css2~[0-9a-f]{8}\.css$/), FONTS],
			]));
			// The page uploaded loads the copies it uploaded, by the paths their uploads started at.
			const page = bodies.get("/api/cloud/v1/me/artifact-shares/uploads") as { size: number; sha256: string };
			const uploadedPage = uploaded.get("tok") ?? "";
			expect(page.sha256).toBe(sha(uploadedPage));
			expect(uploadedPage).toBe(HTML.replace(FONTS, `./${starts.find((start) => start.sourceUrl === FONTS)?.path}`).replace(CHART, `./${starts.find((start) => start.sourceUrl === CHART)?.path}`));
			// And the stylesheet copied loads the font copied.
			const fontsCopy = starts.find((start) => start.sourceUrl === FONTS)!.path;
			expect(uploaded.get(`file:${fontsCopy}`)).toContain(starts.find((start) => start.sourceUrl === FONT)!.path.split("/").pop());
			// Yet the record is the file's own version, so the page does not read as changed.
			const inspection = (await invoke("cloudShare:inspect", file)) as { fingerprint: string; publishedFingerprint?: string };
			expect(inspection.publishedFingerprint).toBe(inspection.fingerprint);
			// Nor does its content, though the link's copy is not byte for byte the file.
			await expect(invoke("cloudShare:inspect", file, { published: page })).resolves.toMatchObject({ contentMatches: true });
			await fs.writeFile(path.join(dataDir, "artifacts", "sess-1", "docs", "report.html"), HTML.replace("a.png", "b.png"));
			await expect(invoke("cloudShare:inspect", file, { published: page })).resolves.toMatchObject({ contentMatches: false });
			const last = sent.at(-1) as { sentBytes: number; totalBytes: number };
			expect(last.sentBytes).toBe(last.totalBytes);
			expect(await snapshots()).toEqual([]);
		});

		it("copies nothing for a control plane that takes no copies, and says what it left out", async () => {
			await writePage();
			const { publish, libraryRequests } = setup({ files: true, libraries });
			const result = await publish();
			expect(result).toMatchObject({ status: "published", pageFiles: { included: 1, skipped: 2, left: [
				{ reference: CHART, reason: "cloud_outdated" },
				{ reference: FONTS, reason: "cloud_outdated" },
			] } });
			expect((result as { pageFiles: object }).pageFiles).not.toHaveProperty("libraries");
			expect(libraryRequests).toEqual([]);
			expect(await snapshots()).toEqual([]);
		});

		it("copies a bare import only when a script left in imports it, not for one gone before it was copied", async () => {
			const THREE = "https://esm.sh/three@1";
			const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
			for (const keptImports of [false, true]) {
				await fs.writeFile(path.join(docs, "gone.js"), `import "three";`);
				await fs.writeFile(path.join(docs, "kept.js"), keptImports ? `import "three";` : `export {};`);
				await fs.writeFile(path.join(docs, "report.html"), `<script type="importmap">{"imports":{"three":"${THREE}"}}</script><script type="module" src="gone.js"></script><script type="module" src="kept.js"></script>`);
				// gone.js is read for what it imports, then removed before it is copied.
				const open = fs.open.bind(fs);
				let opened = 0;
				const spy = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
					if (String(args[0]).endsWith("gone.js") && ++opened === 2) await fs.rm(path.join(docs, "gone.js"));
					return open(...args);
				});
				const { publish, libraryRequests } = setup({ files: true, pageLibraries: true, libraries: { [THREE]: { type: "text/javascript", body: "export default 3;" } } });
				try {
					await expect(publish()).resolves.toMatchObject({ status: "published", pageFiles: { included: keptImports ? 2 : 1 } });
				} finally {
					spy.mockRestore();
				}
				expect(libraryRequests).toEqual(keptImports ? [THREE] : []);
			}
		});

		it("copies no bare import whose import map's page is gone before it was copied, though the script that names it stays", async () => {
			const THREE = "https://esm.sh/three@1";
			const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
			await fs.writeFile(path.join(docs, "shared.js"), `import "three";`);
			await fs.writeFile(path.join(docs, "frame.html"), `<script type="importmap">{"imports":{"three":"${THREE}"}}</script><script type="module" src="shared.js"></script>`);
			await fs.writeFile(path.join(docs, "report.html"), `<script type="module" src="shared.js"></script><iframe src="frame.html"></iframe>`);
			// frame.html is read for its import map, then removed before it is copied.
			const open = fs.open.bind(fs);
			let opened = 0;
			const spy = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
				if (String(args[0]).endsWith("frame.html") && ++opened === 2) await fs.rm(path.join(docs, "frame.html"));
				return open(...args);
			});
			const { publish, libraryRequests } = setup({ files: true, pageLibraries: true, libraries: { [THREE]: { type: "text/javascript", body: "export default 3;" } } });
			try {
				await expect(publish()).resolves.toMatchObject({ status: "published", pageFiles: { included: 1 } });
			} finally {
				spy.mockRestore();
			}
			expect(libraryRequests).toEqual([]);
		});

		it("publishes the page without what cannot be downloaded, and says so", async () => {
			await writePage();
			const { publish } = setup({ files: true, pageLibraries: true, libraries: { [CHART]: libraries[CHART] } });
			await expect(publish()).resolves.toMatchObject({ status: "published", pageFiles: {
				included: 2, skipped: 1, left: [{ reference: FONTS, reason: "library_unreachable" }], libraries: { count: 1, files: [CHART] },
			} });
			expect(await snapshots()).toEqual([]);
		});
	});

	it("keeps an update's unchanged files at its link and attaches the rest in batches, once the control plane can", async () => {
		const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
		await fs.writeFile(path.join(docs, "a.png"), "png-a");
		await fs.writeFile(path.join(docs, "b.png"), "png-b");
		await fs.writeFile(path.join(docs, "report.html"), `<img src="a.png"><img src="b.png">`);
		const { invoke, file, requests, posted, sent } = setup({ files: true, pageFileBatches: true, keeps: ["a.png"] });
		const { fingerprint } = (await invoke("cloudShare:inspect", file)) as { fingerprint: string };
		const result = await invoke("cloudShare:publish", { ...file, fingerprint, shareId: SHARE_ID });
		expect(result).toMatchObject({ status: "published", pageFiles: { included: 2, skipped: 0 } });
		// a.png is kept as its link serves it; only b.png is uploaded and attached.
		expect(posted.get("/api/cloud/v1/me/artifact-shares/uploads/files/keep")).toEqual([{
			uploadToken: "tok",
			files: [
				{ path: "a.png", size: 5, sha256: createHash("sha256").update("png-a").digest("hex") },
				{ path: "b.png", size: 5, sha256: createHash("sha256").update("png-b").digest("hex") },
			],
		}]);
		expect(requests.filter((request) => request.endsWith("/uploads/files"))).toHaveLength(1);
		expect(posted.get("/api/cloud/v1/me/artifact-shares/uploads/files/attach")).toEqual([{ uploadToken: "tok", files: [{ fileToken: "ft:b.png" }] }]);
		const finalize = posted.get("/api/cloud/v1/me/artifact-shares/finalize")?.[0];
		expect(finalize).toMatchObject({ uploadToken: "tok", stagedFiles: true });
		expect(finalize).not.toHaveProperty("files");
		// Progress still ends at every byte: a kept file counts as sent.
		const last = sent.at(-1) as { sentBytes: number; totalBytes: number };
		expect(last.sentBytes).toBe(last.totalBytes);
		expect(await snapshots()).toEqual([]);
	});

	it("lists a first publish's few files as before, asking nothing about batches", async () => {
		const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
		await fs.writeFile(path.join(docs, "a.png"), "png-a");
		await fs.writeFile(path.join(docs, "report.html"), `<img src="a.png">`);
		const { publish, requests, posted } = setup({ files: true, pageFileBatches: true });
		await expect(publish()).resolves.toMatchObject({ status: "published", pageFiles: { included: 1 } });
		expect(posted.get("/api/cloud/v1/me/artifact-shares/finalize")?.[0]).toMatchObject({ files: [{ fileToken: "ft:a.png" }] });
		expect(posted.get("/api/cloud/v1/me/artifact-shares/uploads/files/attach")).toBeUndefined();
		expect(requests.filter((request) => request.endsWith("/me/artifact-shares"))).toEqual([]);
	});

	it("uploads every file a page uses, past one list's, once the control plane takes them in batches", async () => {
		const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
		await fs.mkdir(path.join(docs, "img"));
		await Promise.all(Array.from({ length: 230 }, (_, index) => fs.writeFile(path.join(docs, "img", `${index}.png`), `png-${index}`)));
		await fs.writeFile(path.join(docs, "report.html"), Array.from({ length: 230 }, (_, index) => `<img src="img/${index}.png">`).join(""));
		const { publish, posted } = setup({ files: true, pageFileBatches: true });
		await expect(publish()).resolves.toMatchObject({ status: "published", pageFiles: { included: 230, skipped: 0 } });
		// A first publish keeps nothing: there is no link yet.
		expect(posted.get("/api/cloud/v1/me/artifact-shares/uploads/files/keep")).toBeUndefined();
		const attached = posted.get("/api/cloud/v1/me/artifact-shares/uploads/files/attach") as Array<{ files: Array<{ fileToken: string }> }>;
		expect(attached.flatMap((batch) => batch.files)).toHaveLength(230);
		// In the page's order, though uploaded several at a time.
		expect(attached[0]?.files.slice(0, 3)).toEqual([{ fileToken: "ft:img/0.png" }, { fileToken: "ft:img/1.png" }, { fileToken: "ft:img/2.png" }]);
		expect(posted.get("/api/cloud/v1/me/artifact-shares/finalize")?.[0]).toMatchObject({ stagedFiles: true });
		expect(await snapshots()).toEqual([]);
	});

	it("names at most a hundred of the files a page left out, and counts them all", async () => {
		const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
		const missing = Array.from({ length: 150 }, (_, index) => `<img src="gone-${index}.png">`).join("");
		await fs.writeFile(path.join(docs, "report.html"), missing);
		const { publish } = setup({ files: true });
		const result = await publish();
		expect(result).toMatchObject({ status: "published", pageFiles: { included: 0, skipped: 150 } });
		const left = (result as { pageFiles?: { left?: unknown[] } }).pageFiles?.left;
		expect(left).toHaveLength(MAX_LISTED_PAGE_FILE_SKIPS);
		expect(left?.[0]).toEqual({ reference: "gone-0.png", reason: "missing" });
	});

	it("says a page too large to look in was published alone, without looking for its files", async () => {
		const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
		await fs.writeFile(path.join(docs, "photo.jpg"), "jpeg");
		await fs.writeFile(path.join(docs, "report.html"), `<img src="photo.jpg">`.padEnd(MAX_SCANNED_PAGE + 1, " "));
		const { publish, requests, bodies, stored } = setup({ files: true });
		await expect(publish()).resolves.toMatchObject({ status: "published", pageFiles: { included: 0, skipped: 0, left: [], unscanned: true } });
		expect(requests.filter((request) => request.endsWith("/uploads/files"))).toHaveLength(0);
		// The whole page went to storage, in parts.
		expect(stored.bytes).toBe(MAX_SCANNED_PAGE + 1);
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).not.toHaveProperty("files");
	});

	it("leaves a republished page too large to look in no files, as the popover says", async () => {
		const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
		await fs.writeFile(path.join(docs, "report.html"), `<img src="photo.jpg">`.padEnd(MAX_SCANNED_PAGE + 1, " "));
		const { invoke, file, bodies } = setup({ files: true });
		const { fingerprint } = (await invoke("cloudShare:inspect", file)) as { fingerprint: string };
		await expect(invoke("cloudShare:publish", { ...file, fingerprint, shareId: SHARE_ID })).resolves.toMatchObject({ status: "published", pageFiles: { unscanned: true } });
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).toMatchObject({ files: [] });
	});

	it("uploads a page's video with it once the control plane serves videos", async () => {
		const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
		await fs.writeFile(path.join(docs, "clip.webm"), "video");
		await fs.writeFile(path.join(docs, "take.mkv"), "video");
		await fs.writeFile(path.join(docs, "theora.ogv"), "video");
		await fs.writeFile(path.join(docs, "report.html"), `<video src="clip.webm"></video><video src="take.mkv"></video><video src="theora.ogv"></video>`);
		const { publish, bodies, requests } = setup({ files: true });
		// A format browsers cannot play is left out, though not as a video the control plane refused.
		await expect(publish()).resolves.toMatchObject({ status: "published", pageFiles: { included: 1, skipped: 2, videos: 0, unsupported: false } });
		expect(requests.filter((request) => request.endsWith("/uploads/files"))).toHaveLength(1);
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).toMatchObject({ files: [{ fileToken: "ft:clip.webm" }] });
	});

	it("leaves out a page's file that is removed before it is copied, and still publishes the page", async () => {
		const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
		await fs.writeFile(path.join(docs, "photo.jpg"), "jpeg");
		await fs.writeFile(path.join(docs, "chart.png"), "png");
		await fs.writeFile(path.join(docs, "report.html"), `<img src="photo.jpg"><img src="chart.png">`);
		const { publish, bodies } = setup({ files: true });
		// Removed once the page's files were found, as the page's copy is written.
		const open = fs.open;
		const spy = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
			if (path.dirname(String(args[0])) === path.join(dataDir, "snapshots")) await fs.rm(path.join(docs, "photo.jpg"), { force: true });
			return open(...args);
		});
		try {
			await expect(publish()).resolves.toMatchObject({ status: "published", pageFiles: { included: 1, skipped: 1, unsupported: false } });
		} finally {
			spy.mockRestore();
		}
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).toMatchObject({ files: [{ fileToken: "ft:chart.png" }] });
		expect(await snapshots()).toEqual([]);
	});

	it("publishes nothing when a stylesheet the page uses is rewritten between being read and being copied", async () => {
		const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
		await fs.writeFile(path.join(docs, "site.css"), `body { background: url(old.png) }`);
		await fs.writeFile(path.join(docs, "old.png"), "png");
		await fs.writeFile(path.join(docs, "report.html"), `<link rel="stylesheet" href="site.css">`);
		const { publish, requests } = setup({ files: true });
		// Rewritten once its uses were found, as the page's copy is written: the copy would use new.png, never looked for.
		const open = fs.open;
		let rewritten = false;
		const spy = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
			if (!rewritten && path.dirname(String(args[0])) === path.join(dataDir, "snapshots")) {
				rewritten = true;
				await fs.writeFile(path.join(docs, "site.css"), `body { background: url(new-and-longer.png) }`);
			}
			return open(...args);
		});
		try {
			await expect(publish()).resolves.toMatchObject({ status: "changed" });
		} finally {
			spy.mockRestore();
		}
		expect(requests.filter((request) => request.endsWith("/finalize"))).toEqual([]);
		expect(await snapshots()).toEqual([]);
	});

	it("publishes nothing when a stylesheet is rewritten at the same size and modification time between being read and being copied", async () => {
		const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
		const css = path.join(docs, "site.css");
		// A whole second, which every filesystem keeps as it is set.
		const time = new Date("2026-01-01T00:00:00Z");
		await fs.writeFile(css, `body { background: url(old.png) }`);
		await fs.utimes(css, time, time);
		await fs.writeFile(path.join(docs, "old.png"), "png");
		await fs.writeFile(path.join(docs, "report.html"), `<link rel="stylesheet" href="site.css">`);
		const { publish, requests } = setup({ files: true });
		// Its fingerprint stays as it was read: only its bytes tell.
		const open = fs.open;
		let rewritten = false;
		const spy = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
			if (!rewritten && path.dirname(String(args[0])) === path.join(dataDir, "snapshots")) {
				rewritten = true;
				await fs.writeFile(css, `body { background: url(new.png) }`);
				await fs.utimes(css, time, time);
			}
			return open(...args);
		});
		try {
			await expect(publish()).resolves.toMatchObject({ status: "changed" });
		} finally {
			spy.mockRestore();
		}
		expect(requests.filter((request) => request.endsWith("/finalize"))).toEqual([]);
		expect(await snapshots()).toEqual([]);
	});

	it("publishes a page alone to a control plane that cannot serve its images, and says so", async () => {
		const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
		await fs.writeFile(path.join(docs, "photo.jpg"), "jpeg");
		await fs.writeFile(path.join(docs, "report.html"), `<img src="photo.jpg">`);
		const { publish, bodies } = setup();
		await expect(publish()).resolves.toMatchObject({ status: "published", pageFiles: { included: 0, skipped: 0, unsupported: true } });
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).not.toHaveProperty("files");
		expect(await snapshots()).toEqual([]);
	});

	it("says what a page left out though the control plane cannot take its files", async () => {
		const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
		await fs.writeFile(path.join(docs, "report.html"), `<video src="clip.mkv"></video><img src="../outside.png">`);
		const { publish } = setup();
		await expect(publish()).resolves.toMatchObject({ status: "published", pageFiles: { included: 0, skipped: 2, videos: 0, unsupported: false } });
	});

	it("offers to republish a page when a file it uses changes, appears or goes, though the page did not", async () => {
		const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
		await fs.writeFile(path.join(docs, "chart.svg"), "<svg>one</svg>");
		await fs.writeFile(path.join(docs, "report.html"), `<img src="chart.svg"><img src="later.png">`);
		const { invoke, publish, file, records } = setup({ files: true });
		await publish();
		const inspect = () => invoke("cloudShare:inspect", file) as Promise<{ fingerprint: string; publishedFingerprint?: string; pageFilesChanged?: boolean }>;
		const unchanged = await inspect();
		expect(unchanged.fingerprint).toBe(unchanged.publishedFingerprint);
		expect(unchanged.pageFilesChanged).toBeUndefined();

		// Only the image is rewritten.
		const later = new Date(Date.now() + 60_000);
		await fs.writeFile(path.join(docs, "chart.svg"), "<svg>two, longer</svg>");
		await fs.utimes(path.join(docs, "chart.svg"), later, later);
		const changed = await inspect();
		expect(changed.fingerprint).toBe(changed.publishedFingerprint);
		expect(changed.pageFilesChanged).toBe(true);

		// Republishing records the files as they are now.
		await publish();
		expect((await inspect()).pageFilesChanged).toBeUndefined();

		// A file the page used that was missing appears, or one goes.
		await fs.writeFile(path.join(docs, "later.png"), "png");
		expect((await inspect()).pageFilesChanged).toBe(true);
		await publish();
		await fs.rm(path.join(docs, "chart.svg"));
		expect((await inspect()).pageFilesChanged).toBe(true);
		// The record names each file in the session's artifacts, the page's own fingerprint apart.
		expect(Object.keys((await records.publishedPageFiles(JSON.stringify(["https://cp.test", "sess-1", "docs/report.html"]))) ?? {}).sort()).toEqual(["docs/chart.svg", "docs/later.png"]);
	});

	it("offers to republish a page when a symlink it uses is pointed at another file", async () => {
		const docs = path.join(dataDir, "artifacts", "sess-1", "docs");
		await fs.writeFile(path.join(docs, "old.png"), "old");
		await fs.writeFile(path.join(docs, "new.png"), "new");
		await fs.symlink("old.png", path.join(docs, "chart.png"));
		await fs.writeFile(path.join(docs, "report.html"), `<img src="chart.png">`);
		const { invoke, publish, file, records } = setup({ files: true });
		await publish();
		const inspect = () => invoke("cloudShare:inspect", file) as Promise<{ pageFilesChanged?: boolean }>;
		expect((await inspect()).pageFilesChanged).toBeUndefined();
		// Kept by the path the page names, not the file it led to.
		expect(Object.keys((await records.publishedPageFiles(JSON.stringify(["https://cp.test", "sess-1", "docs/report.html"]))) ?? {})).toEqual(["docs/chart.png"]);

		// Neither the page nor old.png changes: only where chart.png leads.
		await fs.rm(path.join(docs, "chart.png"));
		await fs.symlink("new.png", path.join(docs, "chart.png"));
		expect((await inspect()).pageFilesChanged).toBe(true);
	});

	it("publishes nothing when the file is rewritten while it is being copied", async () => {
		const { invoke, file, requests, sender } = setup();
		const big = path.join(dataDir, "artifacts", "sess-1", "docs", "report.html");
		await fs.writeFile(big, Buffer.alloc(2 << 20, 1));
		const past = new Date("2020-01-01T00:00:00Z");
		await fs.utimes(big, past, past);
		const shown = (await invoke("cloudShare:inspect", file)) as { fingerprint: string };
		// The first progress report comes after the first MiB is copied: rewrite the second.
		sender.send.mockImplementationOnce(() => {
			const handle = openSync(big, "r+");
			writeSync(handle, Buffer.alloc(1 << 20, 2), 0, 1 << 20, 1 << 20);
			closeSync(handle);
			return false;
		});
		const result = await invoke("cloudShare:publish", { ...file, fingerprint: shown.fingerprint }) as { status: string; inspection?: { fingerprint: string; size: number } };
		expect(result.status).toBe("changed");
		expect(result.inspection?.size).toBe(2 << 20);
		expect(result.inspection?.fingerprint).not.toBe(shown.fingerprint);
		expect(requests).toEqual([]);
		expect(await snapshots()).toEqual([]);
	});

	it("publishes nothing when the file changed since it was inspected", async () => {
		const { invoke, file, requests } = setup();
		const shown = (await invoke("cloudShare:inspect", file)) as { fingerprint: string };
		await fs.writeFile(path.join(dataDir, "artifacts", "sess-1", "docs", "report.html"), "a rewritten report, longer than before");
		const result = await invoke("cloudShare:publish", { ...file, fingerprint: shown.fingerprint });
		expect(result).toMatchObject({ status: "changed", inspection: { name: "report.html", size: 38 } });
		expect((result as { inspection: { fingerprint: string } }).inspection.fingerprint).not.toBe(shown.fingerprint);
		expect(requests).toEqual([]);
		expect(await snapshots()).toEqual([]);
		// A publish with no inspection at all is refused the same way.
		await expect(invoke("cloudShare:publish", file)).resolves.toMatchObject({ status: "changed" });
		expect(requests).toEqual([]);
	});

	it("sends who a new link opens for only when asked, so an older control plane is not refused", async () => {
		const plain = setup();
		await expect(plain.publish()).resolves.toMatchObject({ status: "published" });
		expect(plain.bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).not.toHaveProperty("access");
		expect(plain.bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).not.toHaveProperty("emails");

		const restricted = setup();
		await expect(restricted.publish({ ...restricted.file, access: "restricted", emails: ["dev@acme.co"] })).resolves.toMatchObject({ status: "published" });
		expect(restricted.bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).toMatchObject({ access: "restricted", emails: ["dev@acme.co"] });

		const cloud = setup();
		await expect(cloud.invoke("cloudShare:publish", { ...cloud.cloudFile, fingerprint: CLOUD_SHA256, access: "restricted" })).resolves.toMatchObject({ status: "published" });
		expect(cloud.bodies.get(`${CLOUD_SESSION_PATH}/artifacts/share`)).toEqual({ path: "reports/q3 plan.md", sha256: CLOUD_SHA256, access: "restricted" });

		await expect(plain.invoke("cloudShare:publish", { ...plain.file, access: "everyone" })).rejects.toThrow("Not who a link opens for");
		await expect(plain.invoke("cloudShare:publish", { ...plain.file, emails: "dev@acme.co" })).rejects.toThrow("Not a list of emails");
	});

	it("records a live link's new access, so the daemon marks its artifact at once", async () => {
		const key = shareRecordKey("https://cp.test", "sess-1", "docs/report.html");
		await fs.writeFile(path.join(dataDir, "share-links.json"), JSON.stringify({ [key]: { shareId: SHARE_ID, url: "https://share.test/abc", access: "restricted" } }));
		const { invoke } = setup();
		await invoke("cloudShare:setAccess", { baseUrl: "https://cp.test", shareId: SHARE_ID, access: "anyone" });
		const stored = JSON.parse(await fs.readFile(path.join(dataDir, "share-links.json"), "utf8"))[key];
		expect(stored).toEqual({ shareId: SHARE_ID, url: "https://share.test/abc", access: "anyone" });
	});

	it("never lets a list read that was in flight undo an access change made meanwhile", async () => {
		const key = shareRecordKey("https://cp.test", "sess-1", "docs/report.html");
		const recordsFile = path.join(dataDir, "share-links.json");
		await fs.writeFile(recordsFile, JSON.stringify({ [key]: { shareId: SHARE_ID, url: "https://share.test/abc", access: "restricted" } }));
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		// The list is requested while the link is still private.
		const { invoke } = setup({ shares: [{ id: SHARE_ID, slug: "abc", name: "report.html", contentUrl: "https://abc.share.test/", viewerUrl: "https://share.test/abc", access: "restricted" }], listGate: gate });
		const listing = invoke("cloudShare:list", { baseUrl: "https://cp.test" });
		// Meanwhile the person makes it public, and that is recorded.
		await invoke("cloudShare:setAccess", { baseUrl: "https://cp.test", shareId: SHARE_ID, access: "anyone" });
		const stored = async () => JSON.parse(await fs.readFile(recordsFile, "utf8"))[key];
		expect(await stored()).toMatchObject({ access: "anyone" });
		// The older list answers last: the newer access stands.
		release();
		await listing;
		expect(await stored()).toMatchObject({ access: "anyone" });
		// A list requested after the change still corrects the record as usual.
		const later = setup({ shares: [{ id: SHARE_ID, slug: "abc", name: "report.html", contentUrl: "https://abc.share.test/", viewerUrl: "https://share.test/abc", access: "restricted" }] });
		await later.invoke("cloudShare:list", { baseUrl: "https://cp.test" });
		expect(await stored()).toMatchObject({ access: "restricted" });
	});

	it("changes a live link's access and who it is shared with", async () => {
		const { invoke, requests, bodies } = setup();
		await expect(invoke("cloudShare:setAccess", { baseUrl: "https://cp.test", shareId: SHARE_ID, access: "anyone" })).resolves.toMatchObject({ id: SHARE_ID, access: "anyone" });
		expect(bodies.get(`/api/cloud/v1/me/artifact-shares/${SHARE_ID}`)).toEqual({ access: "anyone" });
		await expect(invoke("cloudShare:grants", { baseUrl: "https://cp.test", shareId: SHARE_ID })).resolves.toEqual({ people: [{ id: `${GRANT_ID.slice(0, -1)}0`, email: "maya@acme.co", createdAt: "" }], teams: [], workspaces: [] });
		await expect(invoke("cloudShare:invite", { baseUrl: "https://cp.test", shareId: SHARE_ID, emails: ["Dev@acme.co"] })).resolves.toEqual({ people: [{ id: `${GRANT_ID.slice(0, -1)}0`, email: "dev@acme.co", createdAt: "" }], teams: [], workspaces: [] });
		expect(bodies.get(`/api/cloud/v1/me/artifact-shares/${SHARE_ID}/grants`)).toEqual({ emails: ["Dev@acme.co"] });
		await expect(invoke("cloudShare:removeGrant", { baseUrl: "https://cp.test", shareId: SHARE_ID, grantId: GRANT_ID })).resolves.toBeUndefined();
		expect(requests).toEqual([
			`PATCH /api/cloud/v1/me/artifact-shares/${SHARE_ID}`,
			`GET /api/cloud/v1/me/artifact-shares/${SHARE_ID}/grants`,
			`POST /api/cloud/v1/me/artifact-shares/${SHARE_ID}/grants`,
			`DELETE /api/cloud/v1/me/artifact-shares/${SHARE_ID}/grants/${GRANT_ID}`,
		]);
		await expect(invoke("cloudShare:setAccess", { baseUrl: "https://cp.test", shareId: SHARE_ID, access: "public" })).rejects.toThrow("Not who a link opens for");
		await expect(invoke("cloudShare:setAccess", { baseUrl: "https://cp.test", shareId: "../x", access: "anyone" })).rejects.toThrow("Not a share link");
		await expect(invoke("cloudShare:invite", { baseUrl: "https://cp.test", shareId: SHARE_ID, emails: [] })).rejects.toThrow("Not a list of emails");
		await expect(invoke("cloudShare:removeGrant", { baseUrl: "https://cp.test", shareId: SHARE_ID, grantId: "../x" })).rejects.toThrow("Not someone the link is shared with");
	});

	it("shares a link with a team workspace's teams and everyone in it", async () => {
		const { invoke, bodies } = setup();
		const orgId = "0c6e6d0a-7a3b-4c39-9a51-5d0f3c1d2e41";
		const teamId = "1d7f7e1b-8b4c-4d4a-8b62-6e1a4d2e3f52";
		const shared = await invoke("cloudShare:invite", { baseUrl: "https://cp.test", shareId: SHARE_ID, orgId, teamIds: [teamId], workspace: true });
		// Only what is set is sent: no empty emails.
		expect(bodies.get(`/api/cloud/v1/me/artifact-shares/${SHARE_ID}/grants`)).toEqual({ orgId, teamIds: [teamId], workspace: true });
		expect(shared).toMatchObject({ people: [], teams: [{ orgId, teamId, name: "Design" }], workspaces: [{ orgId, name: "Acme" }] });
		// A team needs the workspace it belongs to.
		await expect(invoke("cloudShare:invite", { baseUrl: "https://cp.test", shareId: SHARE_ID, teamIds: [teamId] })).rejects.toThrow("Not a team or workspace");
		await expect(invoke("cloudShare:invite", { baseUrl: "https://cp.test", shareId: SHARE_ID, orgId: "../x", workspace: true })).rejects.toThrow("Not a team or workspace");
		await expect(invoke("cloudShare:invite", { baseUrl: "https://cp.test", shareId: SHARE_ID, orgId, workspace: "yes" })).rejects.toThrow("Not a workspace");
	});

	it("changes access, invites and removes people only from the app's main frame", async () => {
		const { handlers } = setup();
		const subframe = { sender: { id: 7 }, senderFrame: { parent: {} } };
		for (const [channel, value] of [
			["cloudShare:setAccess", { baseUrl: "https://cp.test", shareId: SHARE_ID, access: "anyone" }],
			["cloudShare:invite", { baseUrl: "https://cp.test", shareId: SHARE_ID, emails: ["a@b.co"] }],
			["cloudShare:removeGrant", { baseUrl: "https://cp.test", shareId: SHARE_ID, grantId: GRANT_ID }],
		] as const) {
			await expect(Promise.resolve().then(() => handlers.get(channel)!(subframe, value))).rejects.toThrow("only available from the app window");
		}
	});

	it("refuses a second publish from the same window at once", async () => {
		const { invoke, file } = setup();
		const { fingerprint } = (await invoke("cloudShare:inspect", file)) as { fingerprint: string };
		const first = invoke("cloudShare:publish", { ...file, fingerprint });
		await expect(invoke("cloudShare:publish", { ...file, fingerprint })).resolves.toEqual({ status: "error", message: "Another file is being shared." });
		await expect(first).resolves.toMatchObject({ status: "published" });
	});

	it("answers only the window's main frame", async () => {
		const { handlers, sender, file } = setup();
		// A subframe has a parent; the main frame has none. No frame objects are compared.
		const fromSubframe = { sender, senderFrame: { parent: {} } };
		await expect(Promise.resolve().then(() => handlers.get("cloudShare:inspect")!(fromSubframe, file))).rejects.toThrow("only available from the app window");
		await expect(Promise.resolve().then(() => handlers.get("cloudShare:publish")!(fromSubframe, file))).rejects.toThrow("only available from the app window");
		await expect(Promise.resolve().then(() => handlers.get("cloudShare:inspect")!({ sender, senderFrame: { parent: null } }, file))).resolves.toMatchObject({ name: "report.html" });
		await expect(Promise.resolve().then(() => handlers.get("cloudShare:inspect")!({ sender, senderFrame: null }, file))).rejects.toThrow("only available from the app window");
	});

	it("says whether the control plane serves share links, signed in or not", async () => {
		const on = setup();
		await expect(on.invoke("cloudShare:available", { baseUrl: "https://cp.test" })).resolves.toBe(true);
		expect(on.authorizations).toEqual(["Bearer token-1"]);
		// Its share routes 404 while its share flag is off.
		const off = setup({ listStatus: 404 });
		await expect(off.invoke("cloudShare:available", { baseUrl: "https://cp.test" })).resolves.toBe(false);
		// Signed out, a control plane that serves them answers 401.
		const signedOut = setup({ token: null, listStatus: 401 });
		await expect(signedOut.invoke("cloudShare:available", { baseUrl: "https://cp.test" })).resolves.toBe(true);
		expect(signedOut.authorizations).toEqual([null]);
		const unreachable = setup({ unreachable: true });
		await expect(unreachable.invoke("cloudShare:available", { baseUrl: "https://cp.test" })).resolves.toBeNull();
	});
});

describe("cloudShare IPC for a remote host's file", () => {
	const MTIME_NS = 1_763_000_000_123_456_789n;
	const deck = (artifact: Partial<HostArtifact> = {}) => new Map([["sess-1/docs/deck.html", { body: "<h1>remote deck</h1>", mtimeNs: MTIME_NS, ...artifact }]]);

	it("inspects it from the host's headers alone, with the fingerprint a local file's metadata would give", async () => {
		const { invoke, hostFile, hostRequests, requests } = setup({ hostFiles: deck() });
		await expect(invoke("cloudShare:inspect", hostFile)).resolves.toEqual({
			name: "deck.html", size: 20, unsupported: false, fingerprint: `20:${MTIME_NS / 1_000_000n}`,
		});
		expect(hostRequests).toEqual(["GET /proxy-token/api/v1/sessions/sess-1/preview/files/docs/deck.html?source=artifact&raw=true"]);
		expect(requests).toEqual([]);
	});

	it("falls back to Content-Length and Last-Modified on a host that sends no tag", async () => {
		const { invoke, hostFile } = setup({ hostFiles: deck({ tag: false }) });
		const inspection = await invoke("cloudShare:inspect", hostFile) as { fingerprint: string };
		// Last-Modified has only seconds.
		expect(inspection.fingerprint).toBe(`20:${(MTIME_NS / 1_000_000_000n) * 1000n}`);
	});

	it("publishes it by downloading it through the host's proxy, and keeps its record apart from this computer's sessions", async () => {
		const { publish, invoke, hostFile, hostRequests, requests, records, sent } = setup({ hostFiles: deck() });
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "published", share: { id: SHARE_ID } });
		// The panel's inspect, publish's own version check and the check after the download each read only a GET's headers;
		// the third GET is the download. The route refuses HEAD.
		expect(hostRequests.filter((request) => request.startsWith("GET "))).toHaveLength(4);
		expect(hostRequests.some((request) => request.startsWith("HEAD "))).toBe(false);
		expect(requests).toContain("POST /api/cloud/v1/me/artifact-shares/finalize");
		expect(sent.at(-1)).toEqual({ sessionId: "sess-1", path: "docs/deck.html", sentBytes: 40, totalBytes: 40 });
		expect(await snapshots()).toEqual([]);
		// Recorded under the host's session, never under this computer's sess-1.
		await expect(records.get(artifactRecordKey("https://cp.test", `host:${HOST_ID}/sess-1`, "art-7"))).resolves.toBe(SHARE_ID);
		await expect(records.get(artifactRecordKey("https://cp.test", "sess-1", "art-7"))).resolves.toBeUndefined();
		await expect(invoke("cloudShare:inspect", hostFile)).resolves.toMatchObject({ shareId: SHARE_ID });
		await expect(invoke("cloudShare:inspect", { ...hostFile, hostId: "https://other-vm.useao.dev" })).rejects.toThrow("isn't connected");
	});

	it("lists the links of remote hosts' files for the renderer to mark, for one control plane", async () => {
		const { publish, invoke, hostFile } = setup({ hostFiles: deck() });
		await publish(hostFile);
		await publish();
		await expect(invoke("cloudShare:hostLinks", { baseUrl: "https://cp.test" })).resolves.toEqual([
			{ hostId: HOST_ID, sessionId: "sess-1", artifactId: "art-7", url: "https://abc.share.test/", access: "anyone" },
		]);
		await expect(invoke("cloudShare:hostLinks", { baseUrl: "https://other.test" })).resolves.toEqual([]);
	});

	it("publishes nothing when the file changed on the host since it was inspected", async () => {
		const hostFiles = deck();
		const { invoke, hostFile, requests } = setup({ hostFiles });
		const { fingerprint } = await invoke("cloudShare:inspect", hostFile) as { fingerprint: string };
		hostFiles.set("sess-1/docs/deck.html", { body: "<h1>rewritten deck!</h1>", mtimeNs: MTIME_NS + 5_000_000_000n });
		await expect(invoke("cloudShare:publish", { ...hostFile, fingerprint })).resolves.toMatchObject({
			status: "changed", inspection: { size: 24, fingerprint: `24:${(MTIME_NS + 5_000_000_000n) / 1_000_000n}` },
		});
		expect(requests).not.toContain("POST /api/cloud/v1/me/artifact-shares/uploads");
	});

	it("publishes nothing when the download is not the whole version the host named", async () => {
		const { publish, hostFile, requests } = setup({ hostFiles: deck({ shortBy: 3 }) });
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "changed" });
		expect(requests).not.toContain("POST /api/cloud/v1/me/artifact-shares/uploads");
		expect(await snapshots()).toEqual([]);
	});

	it("publishes nothing when the file was rewritten on the host while it downloaded", async () => {
		const hostFiles = deck();
		let served = 0;
		// The download (the third read) gets the old version's tag and length; the file is rewritten in place, same length, as it streams.
		hostFiles.get("sess-1/docs/deck.html")!.served = () => {
			if (++served === 3) hostFiles.set("sess-1/docs/deck.html", { body: "<h1>REMOTE DECK</h1>", mtimeNs: MTIME_NS + 1_000_000_000n });
		};
		const { publish, hostFile, requests } = setup({ hostFiles });
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "changed" });
		expect(requests).not.toContain("POST /api/cloud/v1/me/artifact-shares/uploads");
		expect(await snapshots()).toEqual([]);
	});

	it("refuses paths outside the session's artifacts and its version history before asking the host", async () => {
		const { invoke, hostFile, hostRequests } = setup({ hostFiles: deck() });
		for (const bad of ["../../etc/passwd", "/etc/passwd", ".versions/deck.html/1", "docs/../../x", "docs\\deck.html"]) {
			await expect(invoke("cloudShare:publish", { ...hostFile, path: bad, fingerprint: "1:1" })).resolves.toMatchObject({ status: "error" });
		}
		await expect(invoke("cloudShare:publish", { ...hostFile, hostId: "" })).rejects.toThrow("Not a file to share");
		expect(hostRequests).toEqual([]);
	});

	// A page on the host and the files it links to, beside it in the host's session artifacts.
	const hostPage = (html: string, files: Record<string, Partial<HostArtifact> & { body: string }>) => new Map<string, HostArtifact>([
		["sess-1/docs/deck.html", { body: html, mtimeNs: MTIME_NS }],
		...Object.entries(files).map(([name, artifact]) => [`sess-1/docs/${name}`, { mtimeNs: MTIME_NS, ...artifact }] as [string, HostArtifact]),
	]);

	it("uploads the images a host's page links to with it, downloaded through the host's proxy, and says what it left out", async () => {
		const html = `<img src="img/a.png"><img src="img/b.png"><img src="img/a.png"><img src="gone.png"><img src="../outside.png"><video src="clip.webm"></video><img src="https://cdn.test/x.png">`;
		const { publish, hostFile, hostRequests, requests, bodies, sent } = setup({
			files: true,
			refuseVideos: true,
			hostFiles: hostPage(html, { "img/a.png": { body: "png-a" }, "img/b.png": { body: "png-bb" }, "clip.webm": { body: "video" } }),
		});
		// The missing images, in the page's folder and beside it, are left out, and another site's; the video is refused by a control plane that serves none yet.
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "published", pageFiles: { included: 2, skipped: 4, videos: 1, unsupported: false } });
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).toMatchObject({ files: [{ fileToken: "ft:img/a.png" }, { fileToken: "ft:img/b.png" }] });
		expect(requests.filter((request) => request.endsWith("/uploads/files"))).toHaveLength(3);
		// Each file is asked for once by its path on the host, one beside the page's folder too.
		const asked = (name: string) => hostRequests.filter((request) => request.includes(`/preview/files/${name}?`));
		expect(asked("docs/img/a.png").length).toBeGreaterThan(0);
		expect(asked("docs/gone.png")).toHaveLength(1);
		expect(asked("outside.png")).toHaveLength(1);
		// Progress ends at the page's and its files' bytes, downloaded and sent.
		const total = (html.length + 5 + 6 + 5) * 2;
		expect(sent.at(-1)).toEqual({ sessionId: "sess-1", path: "docs/deck.html", sentBytes: total, totalBytes: total });
		expect(await snapshots()).toEqual([]);
	});

	it("copies the libraries a host's page loads from CDNs into its link, as a local page's", async () => {
		const html = `<script src="https://unpkg.com/a@1/a.js"></script><img src="img/a.png">`;
		const { publish, hostFile, posted, sent, uploaded } = setup({
			files: true,
			pageLibraries: true,
			libraries: { "https://unpkg.com/a@1/a.js": { type: "text/javascript", body: "a" } },
			hostFiles: hostPage(html, { "img/a.png": { body: "png-a" } }),
		});
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "published", pageFiles: { included: 2, skipped: 0, libraries: { count: 1, hosts: ["unpkg.com"] } } });
		const starts = posted.get("/api/cloud/v1/me/artifact-shares/uploads/files") as Array<{ path: string; sourceUrl?: string }>;
		expect(starts.map(({ path: at, sourceUrl }) => [at, sourceUrl])).toEqual([["img/a.png", undefined], ["~lib/unpkg.com/a@1/a.js", "https://unpkg.com/a@1/a.js"]]);
		// The page uploaded loads the copy, by the path its upload started at.
		expect(uploaded.get("tok")).toBe(html.replace("https://unpkg.com/a@1/a.js", `./${starts[1].path}`));
		const last = sent.at(-1) as { sentBytes: number; totalBytes: number };
		expect(last.sentBytes).toBe(last.totalBytes);
		expect(await snapshots()).toEqual([]);
	});

	it.each(["local", "host"] as const)("still knows a %s page published with copied libraries after a restart", async (where) => {
		const script = "https://unpkg.com/a@1/a.js";
		const html = `<script src="${script}"></script><p>Orders</p>`;
		const report = path.join(dataDir, "artifacts", "sess-1", "docs", "report.html");
		await fs.writeFile(report, html);
		const hostFiles = hostPage(html, {});
		const restart = () => setup({ files: true, pageLibraries: true, libraries: { [script]: { type: "text/javascript", body: "a" } }, hostFiles });
		const linked = (body: string) => ({ size: Buffer.byteLength(body), sha256: createHash("sha256").update(body).digest("hex") });
		const compared = async (app: ReturnType<typeof setup>, published: { size: number; sha256: string }) =>
			((await app.invoke("cloudShare:inspect", where === "host" ? app.hostFile : app.file, { published })) as { contentMatches?: boolean }).contentMatches;
		const first = restart();
		await expect(first.publish(where === "host" ? first.hostFile : first.file)).resolves.toMatchObject({ status: "published", pageFiles: { libraries: { count: 1 } } });
		const copy = linked(first.uploaded.get("tok")!);
		expect(copy).not.toEqual(linked(html));

		await expect(compared(restart(), copy)).resolves.toBe(true);
		// Republished elsewhere: that copy may be of this page or of another.
		await expect(compared(restart(), linked("<p>Refunds</p>"))).resolves.toBeUndefined();
		// A record from before the two were kept, or one an older daemon saved.
		const recordsFile = path.join(dataDir, "share-links.json");
		const saved = await fs.readFile(recordsFile, "utf8");
		const old = JSON.parse(saved) as Record<string, Record<string, unknown>>;
		for (const record of Object.values(old)) {
			delete record.pageSha256;
			delete record.uploadedSha256;
		}
		await fs.writeFile(recordsFile, JSON.stringify(old));
		await expect(compared(restart(), copy)).resolves.toBeUndefined();
		await expect(compared(restart(), linked(html))).resolves.toBe(true);
		await fs.writeFile(recordsFile, saved);

		const edited = html.replace("Orders", "Sales!");
		await fs.writeFile(report, edited);
		for (const artifact of hostFiles.values()) if (artifact.body === html) artifact.body = edited;
		await expect(compared(restart(), copy)).resolves.toBe(false);
	});

	it("includes the pages a host's page's links open, as a local page's, and no other linked file", async () => {
		const html = `<a href="files/q3.csv" download>CSV</a><a href="files/q3.html">Q3</a>`;
		const { publish, hostFile, posted } = setup({ files: true, hostFiles: hostPage(html, { "files/q3.csv": { body: "a,b" }, "files/q3.html": { body: "<p>Q3</p>" } }) });
		const result = await publish(hostFile);
		expect(result).toMatchObject({ status: "published", pageFiles: { included: 1 } });
		expect((result as { pageFiles: object }).pageFiles).not.toHaveProperty("downloads");
		const starts = posted.get("/api/cloud/v1/me/artifact-shares/uploads/files") as Array<{ path: string; downloadName?: string }>;
		expect(starts.map(({ path: at, downloadName }) => [at, downloadName])).toEqual([["files/q3.html", undefined]]);
	});

	it("publishes nothing when a host's stylesheet was read through a symlink pointed elsewhere meanwhile", async () => {
		// Each download of css/site.css: looked up, scanned, then copied. Only the scan reads another file.
		let serves = 0;
		const css: HostArtifact = { body: ".a { color: red }", mtimeNs: MTIME_NS, served: () => {
			serves += 1;
			// The header is set before this runs, so this picks the next download's path: the scan's.
			css.resolvesTo = serves === 1 ? "docs/css/other.css" : undefined;
		} };
		const hostFiles = hostPage(`<link rel="stylesheet" href="css/site.css">`, {});
		hostFiles.set("sess-1/docs/css/site.css", css);
		const { publish, hostFile, requests } = setup({ files: true, hostFiles });
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "changed" });
		expect(requests.some((request) => request.endsWith("/finalize"))).toBe(false);
		expect(await snapshots()).toEqual([]);
	});

	it("publishes nothing when a host's stylesheet is rewritten under the same tag between being scanned and being copied", async () => {
		// Each download of css/site.css: looked up, scanned, then copied. The copy gets other bytes of the same size and time.
		let serves = 0;
		const css: HostArtifact = { body: "body { background: url(old.png) }", mtimeNs: MTIME_NS, served: () => {
			serves += 1;
			if (serves === 2) css.body = "body { background: url(new.png) }";
		} };
		const hostFiles = hostPage(`<link rel="stylesheet" href="css/site.css">`, { "css/old.png": { body: "png" } });
		hostFiles.set("sess-1/docs/css/site.css", css);
		const { publish, hostFile, requests } = setup({ files: true, hostFiles });
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "changed" });
		expect(requests.some((request) => request.endsWith("/finalize"))).toBe(false);
		expect(await snapshots()).toEqual([]);
	});

	it("includes a host page's file beside its folder, serving the page at its own path, once the control plane can", async () => {
		const hostFiles = hostPage(`<img src="img/a.png"><img src="../shared/logo.png">`, { "img/a.png": { body: "png-a" } });
		hostFiles.set("sess-1/shared/logo.png", { body: "logo", mtimeNs: MTIME_NS });
		const { publish, hostFile, bodies } = setup({ files: true, pageEntries: true, hostFiles });
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "published", pageFiles: { included: 2, skipped: 0, outside: { count: 1, files: ["shared/logo.png"] } } });
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).toMatchObject({
			entryPath: "docs/deck.html",
			files: [{ fileToken: "ft:docs/img/a.png" }, { fileToken: "ft:shared/logo.png" }],
		});
		expect(await snapshots()).toEqual([]);
	});

	it("leaves out a host page's file the host refuses to serve, and still publishes the page", async () => {
		const { publish, hostFile, bodies } = setup({
			files: true,
			hostFiles: hostPage(`<img src="a.png"><img src="secret.png">`, { "a.png": { body: "png" }, "secret.png": { body: "png", status: 403 } }),
		});
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "published", pageFiles: { included: 1, skipped: 1 } });
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).toMatchObject({ files: [{ fileToken: "ft:a.png" }] });
	});

	it("leaves out a host page's file removed after it was found, and still publishes the page", async () => {
		const hostFiles = hostPage(`<img src="a.png"><img src="b.png">`, { "a.png": { body: "png" }, "b.png": { body: "png" } });
		// Gone once it was looked up, before it is downloaded.
		hostFiles.get("sess-1/docs/a.png")!.served = () => hostFiles.delete("sess-1/docs/a.png");
		const { publish, hostFile, bodies } = setup({ files: true, hostFiles });
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "published", pageFiles: { included: 1, skipped: 1 } });
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).toMatchObject({ files: [{ fileToken: "ft:b.png" }] });
		expect(await snapshots()).toEqual([]);
	});

	it("leaves out a host page's file that is a symlink to a file outside the page's folder", async () => {
		const { publish, hostFile, bodies } = setup({
			files: true,
			hostFiles: hostPage(`<img src="a.png"><img src="link.png">`, { "a.png": { body: "png" }, "link.png": { body: "customer", resolvesTo: "private/customer.png" } }),
		});
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "published", pageFiles: { included: 1, skipped: 1 } });
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).toMatchObject({ files: [{ fileToken: "ft:a.png" }] });
	});

	it("leaves out a host page's file whose symlink is pointed elsewhere between its lookup and its download", async () => {
		const hostFiles = hostPage(`<img src="link.png">`, { "link.png": { body: "png" } });
		const link = hostFiles.get("sess-1/docs/link.png")!;
		link.served = () => { link.resolvesTo = "private/customer.png"; };
		const { publish, hostFile, bodies } = setup({ files: true, hostFiles });
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "published", pageFiles: { included: 0, skipped: 1 } });
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).toMatchObject({ files: [] });
		expect(await snapshots()).toEqual([]);
	});

	it("leaves out a host page's files when the host is too old to say where they resolve", async () => {
		const { publish, hostFile, bodies } = setup({
			files: true,
			hostFiles: hostPage(`<img src="a.png">`, { "a.png": { body: "png", sendsResolved: false } }),
		});
		// Said apart, so the panel can say to update the host.
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "published", pageFiles: { included: 0, skipped: 1, hostOutdated: 1 } });
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).toMatchObject({ files: [] });
	});

	it("offers to republish a host page whose files an outdated host left out, once it is updated", async () => {
		const hostFiles = hostPage(`<img src="a.png">`, { "a.png": { body: "png", sendsResolved: false } });
		const { invoke, publish, hostFile } = setup({ files: true, hostFiles });
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "published", pageFiles: { included: 0, hostOutdated: 1 } });
		await expect(invoke("cloudShare:inspect", hostFile)).resolves.not.toHaveProperty("pageFilesChanged");
		hostFiles.set("sess-1/docs/a.png", { body: "png", mtimeNs: MTIME_NS });
		await expect(invoke("cloudShare:inspect", hostFile)).resolves.toMatchObject({ pageFilesChanged: true });
	});

	it("looks up only the link, not the page's files, for a delete that unpublishes it", async () => {
		const hostFiles = hostPage(`<img src="a.png">`, { "a.png": { body: "png" } });
		const { invoke, publish, hostFile, hostRequests } = setup({ files: true, hostFiles });
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "published" });
		hostFiles.set("sess-1/docs/a.png", { body: "png2", mtimeNs: MTIME_NS + 1_000_000_000n });
		hostRequests.length = 0;
		const inspection = await invoke("cloudShare:inspect", hostFile, { linkOnly: true });
		expect(inspection).toMatchObject({ shareId: expect.any(String) });
		expect(inspection).not.toHaveProperty("pageFilesChanged");
		expect(hostRequests.some((request) => request.includes("a.png"))).toBe(false);
	});

	it("stops checking a host page's files at the first answer about the host, not a file", async () => {
		const names = Array.from({ length: 40 }, (_, index) => `${index}.png`);
		const hostFiles = hostPage(names.map((name) => `<img src="${name}">`).join(""), Object.fromEntries(names.map((name) => [name, { body: "png" }])));
		const { invoke, publish, hostFile, hostRequests } = setup({ files: true, hostFiles });
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "published", pageFiles: { included: 40 } });
		for (const name of names) hostFiles.get(`sess-1/docs/${name}`)!.status = 502;
		hostRequests.length = 0;
		const inspection = await invoke("cloudShare:inspect", hostFile);
		expect(inspection).toMatchObject({ pageFilesUnknown: true });
		expect(inspection).not.toHaveProperty("pageFilesChanged");
		// Only the lookups already started when the first failed.
		expect(hostRequests.filter((request) => /\/docs\/\d+\.png/.test(request)).length).toBeLessThanOrEqual(8);
	});

	it("leaves out a host page's file the host refuses once it is downloaded", async () => {
		const hostFiles = hostPage(`<img src="a.png"><img src="b.png">`, { "a.png": { body: "png" }, "b.png": { body: "png" } });
		const refused = hostFiles.get("sess-1/docs/a.png")!;
		// Found, then refused (403) when it is downloaded.
		refused.served = () => { refused.status = 403; };
		const { publish, hostFile, bodies } = setup({ files: true, hostFiles });
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "published", pageFiles: { included: 1, skipped: 1 } });
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/finalize")).toMatchObject({ files: [{ fileToken: "ft:b.png" }] });
		expect(await snapshots()).toEqual([]);
	});

	it("finds a symlinked host page's files beside the file it resolves to, as a local page's are", async () => {
		const hostFiles = hostPage(`<img src="logo.png">`, { "logo.png": { body: "wrong" } });
		hostFiles.get("sess-1/docs/deck.html")!.resolvesTo = "slides/deck.html";
		hostFiles.set("sess-1/slides/logo.png", { body: "right", mtimeNs: MTIME_NS });
		const { publish, hostFile, hostRequests, records } = setup({ files: true, hostFiles });
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "published", pageFiles: { included: 1, skipped: 0 } });
		expect(hostRequests.some((request) => request.includes("/preview/files/slides/logo.png?"))).toBe(true);
		expect(hostRequests.some((request) => request.includes("/preview/files/docs/logo.png?"))).toBe(false);
		await expect(records.publishedPageFiles(artifactRecordKey("https://cp.test", `host:${HOST_ID}/sess-1`, "art-7"))).resolves.toEqual({
			"slides/logo.png": `slides/logo.png\n5:${MTIME_NS / 1_000_000n}`,
		});
	});

	it("publishes nothing from a symlinked host page pointed elsewhere while it downloads", async () => {
		const hostFiles = hostPage(`<img src="logo.png">`, { "logo.png": { body: "png" } });
		const deck = hostFiles.get("sess-1/docs/deck.html")!;
		deck.resolvesTo = "slides/deck.html";
		let served = 0;
		// Checked in slides/ (by the panel, then by publish), downloaded once it points at docs/.
		deck.served = () => { if (++served === 2) deck.resolvesTo = "docs/deck.html"; };
		const { publish, hostFile, requests } = setup({ files: true, hostFiles });
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "changed" });
		expect(requests).not.toContain("POST /api/cloud/v1/me/artifact-shares/uploads");
		expect(await snapshots()).toEqual([]);
	});

	it("offers to republish a host page for a file it left out that now resolves beside its folder, only where a page can include it", async () => {
		for (const pageEntries of [true, false]) {
			const hostFiles = hostPage(`<img src="link.png">`, { "link.png": { body: "png" } });
			const link = hostFiles.get("sess-1/docs/link.png")!;
			// Pointed out of the folder between its lookup and its download: left out, recorded as "".
			link.served = () => { link.resolvesTo = "private/customer.png"; link.served = undefined; };
			const { invoke, publish, hostFile } = setup({ files: true, hostFiles, pageEntries });
			await expect(publish(hostFile)).resolves.toMatchObject({ status: "published", pageFiles: { included: 0, skipped: 1 } });
			const inspect = () => invoke("cloudShare:inspect", hostFile) as Promise<{ pageFilesChanged?: boolean }>;
			// Republishing includes it from where it resolves now, unless the link serves only the page's folder.
			expect((await inspect()).pageFilesChanged === true).toBe(pageEntries);
		}
	});

	it("never reports a host page's progress past its total when a file grew after it was listed", async () => {
		const hostFiles = hostPage(`<img src="a.png">`, { "a.png": { body: "png" } });
		const image = hostFiles.get("sess-1/docs/a.png")!;
		// Looked up at 3 bytes, downloaded at 30.
		image.served = () => { image.body = "p".repeat(30); image.served = undefined; };
		const { publish, hostFile, sent } = setup({ files: true, hostFiles });
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "published", pageFiles: { included: 1 } });
		const reports = sent as Array<{ sentBytes: number; totalBytes: number }>;
		expect(reports.every((report) => report.sentBytes <= report.totalBytes)).toBe(true);
		// The upload's total is the bytes it sent: the page and the file as downloaded.
		const total = (`<img src="a.png">`.length + 30) * 2;
		expect(reports.at(-1)).toEqual({ sessionId: "sess-1", path: "docs/deck.html", sentBytes: total, totalBytes: total });
	});

	it("returns a published host page though a snapshot could not be removed, and still removes the others", async () => {
		const { publish, hostFile } = setup({ files: true, hostFiles: hostPage(`<img src="a.png"><img src="b.png">`, { "a.png": { body: "png" }, "b.png": { body: "png" } }) });
		const realRm = fs.rm.bind(fs);
		let attempts = 0;
		const rm = vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
			if (++attempts === 1) throw Object.assign(new Error("busy"), { code: "EBUSY" });
			return realRm(target, options);
		});
		try {
			await expect(publish(hostFile)).resolves.toMatchObject({ status: "published", pageFiles: { included: 2 } });
			expect(attempts).toBe(3);
		} finally {
			rm.mockRestore();
		}
		expect(await snapshots()).toHaveLength(1);
	});

	it("offers to republish a host page when a file it uses changes, is pointed elsewhere or appears, though the page did not", async () => {
		const hostFiles = hostPage(`<img src="a.png"><img src="later.png">`, { "a.png": { body: "png" } });
		const { invoke, publish, hostFile, records } = setup({ files: true, hostFiles });
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "published", pageFiles: { included: 1, skipped: 1 } });
		const inspect = () => invoke("cloudShare:inspect", hostFile) as Promise<{ pageFilesChanged?: boolean }>;
		expect((await inspect()).pageFilesChanged).toBeUndefined();
		// The record names each file by the path the page uses, with where it resolved and its version; a missing one as "".
		const recorded = await records.publishedPageFiles(artifactRecordKey("https://cp.test", `host:${HOST_ID}/sess-1`, "art-7"));
		expect(recorded).toEqual({ "docs/a.png": `docs/a.png\n3:${MTIME_NS / 1_000_000n}`, "docs/later.png": "" });

		// The image is rewritten on the host.
		hostFiles.set("sess-1/docs/a.png", { body: "png2", mtimeNs: MTIME_NS + 1_000_000_000n });
		expect((await inspect()).pageFilesChanged).toBe(true);
		hostFiles.set("sess-1/docs/a.png", { body: "png", mtimeNs: MTIME_NS });
		expect((await inspect()).pageFilesChanged).toBeUndefined();
		// A symlink is pointed at another file of the same version.
		hostFiles.set("sess-1/docs/a.png", { body: "png", mtimeNs: MTIME_NS, resolvesTo: "docs/b.png" });
		expect((await inspect()).pageFilesChanged).toBe(true);
		hostFiles.set("sess-1/docs/a.png", { body: "png", mtimeNs: MTIME_NS });
		// A file the page used that was missing appears.
		hostFiles.set("sess-1/docs/later.png", { body: "png", mtimeNs: MTIME_NS });
		expect((await inspect()).pageFilesChanged).toBe(true);
	});

	it("publishes nothing when the host refuses the request, not a file, while a page's files download", async () => {
		for (const status of [401, 408, 429]) {
			const hostFiles = hostPage(`<img src="a.png"><img src="b.png">`, { "a.png": { body: "png" }, "b.png": { body: "png" } });
			// Found, then the host locks this device out or no longer takes its credential.
			const lockedOut = hostFiles.get("sess-1/docs/b.png")!;
			lockedOut.served = () => { lockedOut.status = status; };
			const { publish, hostFile, requests } = setup({ files: true, hostFiles });
			await expect(publish(hostFile), String(status)).resolves.toMatchObject({ status: "error" });
			expect(requests).not.toContain("POST /api/cloud/v1/me/artifact-shares/finalize");
			expect(await snapshots()).toEqual([]);
		}
	});

	it("publishes nothing when the host refuses the request while a page's files are looked up", async () => {
		const { publish, hostFile, requests } = setup({
			files: true,
			hostFiles: hostPage(`<img src="a.png">`, { "a.png": { body: "png", status: 401 } }),
		});
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "error" });
		expect(requests).not.toContain("POST /api/cloud/v1/me/artifact-shares/uploads");
	});

	it("does not offer to republish a host page because the host refused the check, not a file", async () => {
		const hostFiles = hostPage(`<img src="a.png">`, { "a.png": { body: "png" } });
		const { invoke, publish, hostFile } = setup({ files: true, hostFiles });
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "published", pageFiles: { included: 1 } });
		await expect(invoke("cloudShare:inspect", hostFile)).resolves.not.toHaveProperty("pageFilesUnknown");
		hostFiles.get("sess-1/docs/a.png")!.status = 429;
		await expect(invoke("cloudShare:inspect", hostFile)).resolves.not.toHaveProperty("pageFilesChanged");
		// One the host refuses on its own (403) is gone from the page, so it does offer it.
		hostFiles.get("sess-1/docs/a.png")!.status = 403;
		await expect(invoke("cloudShare:inspect", hostFile)).resolves.toMatchObject({ pageFilesChanged: true });
	});

	it("publishes nothing when the host stops answering while a page's files are found", async () => {
		const { publish, hostFile, requests } = setup({
			files: true,
			hostFiles: hostPage(`<img src="a.png">`, { "a.png": { body: "png", status: 502 } }),
		});
		await expect(publish(hostFile)).resolves.toMatchObject({ status: "error" });
		expect(requests).not.toContain("POST /api/cloud/v1/me/artifact-shares/uploads");
		expect(await snapshots()).toEqual([]);
	});

	it("says the file is gone when the host no longer has it", async () => {
		const { invoke, hostFile } = setup({ hostFiles: new Map() });
		await expect(invoke("cloudShare:inspect", hostFile)).rejects.toThrow("no longer available");
	});
});

describe("canvas sharing", () => {
	const canvasFile = { source: "canvas", baseUrl: "https://cp.test", sessionId: "sess-1", path: "canvas.json", projectId: "proj-9" };

	async function writeCanvas(
		doc: { revision: number; frames: Array<{ id: string; title: string; x: number; y: number; width: number; height: number; revision: number; page?: string }>; comments?: unknown[] },
		pages: Record<string, string>,
	) {
		const dir = path.join(dataDir, "canvas", "sess-1");
		await fs.mkdir(path.join(dir, "frames"), { recursive: true });
		await fs.writeFile(path.join(dir, "canvas.json"), JSON.stringify({ comments: [], ...doc }));
		for (const [name, html] of Object.entries(pages)) {
			await fs.writeFile(path.join(dir, "frames", name), html);
		}
	}

	it("publishes a canvas manifest with its frames, records the link separately from artifacts, and cleans up snapshots", async () => {
		await writeCanvas(
			{
				revision: 2,
				frames: [
					{ id: "hero", title: "Hero <Landing>", x: 0, y: 0, width: 1440, height: 900, revision: 1, page: "hero.r1.html" },
					{ id: "card", title: "Pricing Card", x: 1520, y: 0, width: 400, height: 600, revision: 1, page: "card.r1.html" },
				],
			},
			{
				"hero.r1.html": "<!doctype html><h1>Hero</h1>",
				"card.r1.html": "<!doctype html><p>Card</p>",
			},
		);
		const { publish, bodies, records, uploaded } = setup({ files: true });
		const result = await publish(canvasFile);
		expect(result).toMatchObject({ status: "published", share: { id: SHARE_ID }, pageFiles: { included: 2, skipped: 0 } });
		expect(bodies.get("/api/cloud/v1/me/artifact-shares/uploads")).toMatchObject({
			name: "Canvas.json",
			project: "proj-9",
			feature: "sess-1/canvas",
		});
		const manifest = JSON.parse(uploaded.get("tok") ?? "{}") as { format: string; version: number; revision: number; frames: Array<Record<string, unknown>> };
		expect(manifest).toEqual({
			format: "orchestrator-canvas",
			version: 1,
			revision: 2,
			frames: [
				{ id: "hero", title: "Hero <Landing>", x: 0, y: 0, width: 1440, height: 900, revision: 1, path: "frames/hero.html" },
				{ id: "card", title: "Pricing Card", x: 1520, y: 0, width: 400, height: 600, revision: 1, path: "frames/card.html" },
			],
		});
		expect(await records.get(shareRecordKey("https://cp.test", "canvas:sess-1", "canvas.json"))).toBe(SHARE_ID);
		expect(await records.get(shareRecordKey("https://cp.test", "sess-1", "canvas.json"))).toBeUndefined();
		expect(await snapshots()).toEqual([]);
	});

	it("lists sessions with published canvases via cloudShare:canvasLinks", async () => {
		await writeCanvas(
			{ revision: 1, frames: [{ id: "hero", title: "Hero", x: 0, y: 0, width: 800, height: 600, revision: 1, page: "hero.r1.html" }] },
			{ "hero.r1.html": "<h1>v1</h1>" },
		);
		const { invoke, publish } = setup({ files: true });
		await expect(invoke("cloudShare:canvasLinks", { baseUrl: "https://cp.test" })).resolves.toEqual([]);
		await expect(publish(canvasFile)).resolves.toMatchObject({ status: "published" });
		await expect(invoke("cloudShare:canvasLinks", { baseUrl: "https://cp.test" })).resolves.toEqual(["sess-1"]);
		await invoke("cloudShare:unpublish", { baseUrl: "https://cp.test", shareId: SHARE_ID });
		await expect(invoke("cloudShare:canvasLinks", { baseUrl: "https://cp.test" })).resolves.toEqual([]);
	});

	it("detects frame changes for republishing, ignores local comments, and refuses stale fingerprints", async () => {
		const frame = { id: "hero", title: "Hero", x: 0, y: 0, width: 800, height: 600, revision: 1, page: "hero.r1.html" };
		await writeCanvas({ revision: 1, frames: [frame] }, { "hero.r1.html": "<h1>v1</h1>" });
		const { invoke, publish } = setup({ files: true });
		const initial = (await invoke("cloudShare:inspect", canvasFile)) as { fingerprint: string };
		await expect(publish(canvasFile)).resolves.toMatchObject({ status: "published" });

		await writeCanvas(
			{ revision: 2, frames: [frame], comments: [{ id: "c1", frameId: "hero", x: 10, y: 10, text: "tighten" }] },
			{ "hero.r1.html": "<h1>v1</h1>" },
		);
		const afterComment = (await invoke("cloudShare:inspect", canvasFile)) as { fingerprint: string; publishedFingerprint?: string };
		expect(afterComment.fingerprint).toBe(afterComment.publishedFingerprint);

		await writeCanvas(
			{ revision: 3, frames: [{ ...frame, revision: 2, page: "hero.r2.html" }] },
			{ "hero.r2.html": "<h1>v2</h1>" },
		);
		const afterEdit = (await invoke("cloudShare:inspect", canvasFile)) as { fingerprint: string; publishedFingerprint?: string };
		expect(afterEdit.fingerprint).not.toBe(afterEdit.publishedFingerprint);
		await expect(invoke("cloudShare:publish", { ...canvasFile, fingerprint: initial.fingerprint })).resolves.toMatchObject({
			status: "changed",
			inspection: { fingerprint: afterEdit.fingerprint, shareId: SHARE_ID },
		});
	});

	it("copies CDN libraries referenced inside canvas frames", async () => {
		const fontCss = "https://fonts.googleapis.com/css2?family=Inter";
		await writeCanvas(
			{ revision: 1, frames: [{ id: "hero", title: "Hero", x: 0, y: 0, width: 800, height: 600, revision: 1, page: "hero.r1.html" }] },
			{ "hero.r1.html": `<!doctype html><link rel="stylesheet" href="${fontCss}"><h1>Hi</h1>` },
		);
		const { publish, libraryRequests } = setup({
			files: true,
			pageLibraries: true,
			libraries: { [fontCss]: { type: "text/css", body: "body{font-family:Inter}" } },
		});
		const result = await publish(canvasFile);
		expect(result).toMatchObject({ status: "published", pageFiles: { included: 2, libraries: { count: 1 } } });
		expect(libraryRequests).toContain(fontCss);
	});

	it("returns no link on linkOnly inspect when a session has no canvas", async () => {
		const { invoke } = setup();
		await expect(invoke("cloudShare:inspect", canvasFile, { linkOnly: true })).resolves.toEqual({
			name: "Canvas.json",
			unsupported: false,
			fingerprint: "",
		});
	});
});
