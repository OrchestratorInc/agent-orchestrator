// @vitest-environment node
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ ipcMain: { handle: vi.fn(), on: vi.fn() }, app: { getPath: () => "" }, safeStorage: {}, shell: {} }));

import { createMoveArtifacts } from "./cloud-move-artifacts";

const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
// A placeholder key body the secret scanner allows in test fixtures.
const FAKE = "FAKE_TEST_VALUE";
const IMPORT = "0b5a6c1e-3f2d-4c8a-9e7b-1d2c3b4a5f60";

/** Orchestrator Cloud's side of the contract, over real HTTP. */
class FakeCloud {
	declared = new Map<string, { size: number; sha256: string; registered?: boolean }>();
	stored = new Map<string, Buffer>();
	uploads: string[] = [];
	headers: http.IncomingHttpHeaders[] = [];
	/** Answers a file's upload or download itself; false lets it through. */
	intercept: (name: string, response: http.ServerResponse, attempt: number) => boolean = () => false;
	skip = new Map<string, string>();
	private attempts = new Map<string, number>();
	readonly server = http.createServer((request, response) => void this.handle(request, response));

	private async handle(request: http.IncomingMessage, response: http.ServerResponse) {
		const url = new URL(request.url ?? "", "http://cloud");
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = Buffer.concat(chunks);
		const reply = (status: number, value?: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(value === undefined ? undefined : JSON.stringify(value));
		const attempt = (name: string) => {
			this.attempts.set(name, (this.attempts.get(name) ?? 0) + 1);
			return this.attempts.get(name)!;
		};
		if (url.pathname.endsWith("/files")) {
			const name = url.searchParams.get("path")!;
			this.uploads.push(name);
			this.headers.push(request.headers);
			if (this.intercept(name, response, attempt(name))) return;
			const want = this.declared.get(name.normalize("NFC"));
			if (!want) return reply(404, { code: "artifact_import_file_not_found" });
			if (body.length !== want.size) return reply(400, { code: "artifact_import_size_mismatch" });
			if (sha(body) !== want.sha256) return reply(422, { code: "checksum_mismatch" });
			this.stored.set(name.normalize("NFC"), body);
			return reply(204);
		}
		if (url.pathname.includes("/artifact-imports/")) {
			const { files } = JSON.parse(body.toString()) as { files: { path: string; size: number; sha256: string; registered?: boolean }[] };
			const skipped = files.filter((file) => this.skip.has(file.path)).map((file) => ({ path: file.path, reason: this.skip.get(file.path) }));
			this.declared = new Map(files.filter((file) => !this.skip.has(file.path)).map((file) => [file.path.normalize("NFC"), file]));
			const missing = [...this.declared].filter(([name, file]) => !this.stored.has(name) || sha(this.stored.get(name)!) !== file.sha256).map(([name]) => name);
			return reply(200, { missing, skipped, expiresAt: "2030-01-01T00:00:00Z" });
		}
		if (url.pathname.endsWith("/artifacts/access")) return reply(200, { filesPrefix: "/api/cloud/v1/artifact-files/token/", expiresAt: "2030-01-01T00:00:00Z" });
		const name = decodeURIComponent(url.pathname.replace("/api/cloud/v1/artifact-files/token/", ""));
		this.headers.push(request.headers);
		if (this.intercept(name, response, attempt(name))) return;
		const stored = this.stored.get(name);
		return stored ? response.writeHead(200).end(stored) : reply(404, { code: "not_found" });
	}
}

let cloud: FakeCloud;
let dataDir: string;
let baseUrl: string;
let transfers: ReturnType<typeof createMoveArtifacts>;
let account = "user-1";

beforeEach(async () => {
	cloud = new FakeCloud();
	await new Promise<void>((resolve) => cloud.server.listen(0, "127.0.0.1", resolve));
	baseUrl = `http://127.0.0.1:${(cloud.server.address() as AddressInfo).port}`;
	dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "move-artifacts-"));
	account = "user-1";
	transfers = createMoveArtifacts({ controlPlaneUrl: async () => baseUrl, getCredential: async () => ({ token: "secret", userId: account }), dataDir: () => dataDir, wait: async () => undefined });
});
afterEach(async () => {
	cloud.server.closeAllConnections();
	await new Promise((resolve) => cloud.server.close(resolve));
	await fs.rm(dataDir, { recursive: true, force: true });
});

async function artifacts(files: Record<string, string | Buffer>) {
	const root = path.join(dataDir, "artifacts", "app-1");
	for (const [name, data] of Object.entries(files)) {
		await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
		await fs.writeFile(path.join(root, name), data);
	}
	return Object.entries(files).map(([name, data]) => ({ path: name, size: Buffer.byteLength(data), registered: name.endsWith(".html") }));
}
const upload = (files: { path: string; size: number; registered?: boolean }[], onProgress?: (p: { doneBytes: number; totalBytes: number }) => void) =>
	transfers.upload({ requestId: "r", baseUrl, orgId: "org-1", account: "user-1", sessionId: "app-1", importId: IMPORT, files }, { signal: new AbortController().signal, onProgress });

describe("upload", () => {
	it("sends every file whole, with its length, and leaves the local copies alone", async () => {
		const video = Buffer.alloc(3 * 1024 * 1024 + 17, "v");
		const files = await artifacts({ "site/index.html": "<p>hi</p>", "cut 01.mp4": video, "empty.txt": "" });
		const progress: { doneBytes: number; totalBytes: number }[] = [];
		expect(await upload(files, (p) => progress.push(p))).toEqual({ importId: IMPORT, left: [] });
		expect(cloud.stored.get("cut 01.mp4")?.equals(video)).toBe(true);
		expect([...cloud.stored.keys()].sort()).toEqual(["cut 01.mp4", "empty.txt", "site/index.html"]);
		expect(cloud.declared.get("site/index.html")?.registered).toBe(true);
		expect(cloud.headers.every((headers) => headers["content-length"] !== undefined && headers["transfer-encoding"] === undefined)).toBe(true);
		expect(progress.at(-1)).toEqual({ doneBytes: video.length + 9, totalBytes: video.length + 9 });
		expect((await fs.readFile(path.join(dataDir, "artifacts", "app-1", "cut 01.mp4"))).equals(video)).toBe(true);
	});

	it("retries a dropped upload, and a second try sends only what is missing", async () => {
		const files = await artifacts({ "a.txt": "a", "b.txt": "b" });
		cloud.intercept = (name, response, attempt) => {
			if (name !== "b.txt" || attempt > 1) return false;
			response.destroy();
			return true;
		};
		expect((await upload(files)).left).toEqual([]);
		expect(cloud.uploads.filter((name) => name === "b.txt")).toHaveLength(2);
		cloud.uploads = [];
		expect(await upload(files)).toEqual({ importId: IMPORT, left: [] });
		expect(cloud.uploads).toEqual([]);
	});

	it("names what Cloud skips or never takes, and the import holds only files that arrived", async () => {
		const files = await artifacts({ "a.txt": "a", "CON.txt": "x", "bad.bin": "bad" });
		cloud.skip.set("CON.txt", "invalid_path");
		cloud.intercept = (name, response) => {
			if (name !== "bad.bin") return false;
			response.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ code: "artifact_store_unavailable" }));
			return true;
		};
		const result = await upload([...files, { path: "gone.txt", size: 4 }, { path: "../../../etc/hosts", size: 1 }]);
		expect(result.importId).toBe(IMPORT);
		expect(Object.fromEntries(result.left.map((file) => [file.path, file.reason]))).toEqual({
			"CON.txt": "invalid_path", "bad.bin": "artifact_store_unavailable", "gone.txt": "file_missing", "../../../etc/hosts": "file_missing",
		});
		expect([...cloud.declared.keys()]).toEqual(["a.txt"]);
	});

	it("sends a name that starts with two dots, and names the second of two that Cloud reads as one", async () => {
		const files = await artifacts({ "..notes.txt": "n", "caf\u00e9.txt": "c" });
		const result = await upload([...files, { path: "cafe\u0301.txt", size: 1 }]);
		expect(result.left).toEqual([{ path: "cafe\u0301.txt", size: 1, reason: "duplicate_path" }]);
		expect([...cloud.stored.keys()].sort()).toEqual(["..notes.txt", "caf\u00e9.txt"]);
	});

	it("sends a file that changed after it was declared as it is now", async () => {
		const files = await artifacts({ "a.txt": "old" });
		const full = path.join(dataDir, "artifacts", "app-1", "a.txt");
		let changed = false;
		transfers = createMoveArtifacts({
			controlPlaneUrl: async () => baseUrl, getCredential: async () => ({ token: "secret", userId: "user-1" }), dataDir: () => dataDir, wait: async () => undefined,
			fetch: async (input, init) => {
				const answer = await fetch(input, init);
				if (!changed && !String(input).includes("/files")) {
					changed = true;
					await fs.writeFile(full, "newer text");
				}
				return answer;
			},
		});
		expect((await upload(files)).left).toEqual([]);
		expect(cloud.stored.get("a.txt")?.toString()).toBe("newer text");
	});

	it("copies a chosen file from outside the worktree, and never a secret or a path it was not given", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "move-local-"));
		try {
			const write = async (name: string, data: string) => {
				const full = path.join(outside, name);
				await fs.mkdir(path.dirname(full), { recursive: true });
				await fs.writeFile(full, data);
				return { path: `local-files/root${full}`, size: Buffer.byteLength(data), registered: true, localPath: full };
			};
			const spec = await write("notes/spec.md", "# spec");
			const key = await write(".ssh/id_ed25519", "key");
			const pem = await write("cert.pem", `-----BEGIN PRIVATE KEY-----\n${FAKE}\n-----END PRIVATE KEY-----\n`);
			const relative = { ...spec, path: "local-files/root/relative.md", localPath: "notes/spec.md" };
			const elsewhere = { ...spec, path: "notes/spec.md" };
			const result = await upload([spec, key, pem, relative, elsewhere]);
			expect([...cloud.stored.keys()]).toEqual([spec.path]);
			expect(cloud.stored.get(spec.path)?.toString()).toBe("# spec");
			expect(Object.fromEntries(result.left.map((file) => [file.path, file.reason]))).toEqual({
				[key.path]: "secret", [pem.path]: "secret", "local-files/root/relative.md": "invalid_file", "notes/spec.md": "invalid_file",
			});
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});

	it("moves nothing under another account", async () => {
		const files = await artifacts({ "a.txt": "a" });
		account = "user-2";
		expect(await upload(files)).toEqual({ left: [{ path: "a.txt", size: 1, reason: "account_changed" }] });
		expect(cloud.declared.size).toBe(0);
	});
});

describe("download", () => {
	const cloudFile = (name: string, data: string, registered = false) => {
		cloud.stored.set(name, Buffer.from(data));
		return { path: name, size: Buffer.byteLength(data), sha256: sha(data), modifiedAt: "2026-10-24T10:00:00.000Z", registered };
	};
	const download = (files: ReturnType<typeof cloudFile>[]) =>
		transfers.download({ requestId: "r", baseUrl, orgId: "org-1", account: "user-1", sessionId: "cloud-1", moveId: "m-1", files }, { signal: new AbortController().signal });
	const staged = (name: string) => path.join(dataDir, "move-artifacts", "m-1", name);

	it("keeps only whole files inside the move's folder, and resumes", async () => {
		const good = cloudFile("site/my page.html", "<p>hi</p>", true);
		const cut = cloudFile("cut.mp4", "whole video");
		cloud.stored.set("cut.mp4", Buffer.from("half"));
		// Saved again in the app after the export, at the same size.
		const edited = cloudFile("notes.md", "draft 1");
		cloud.stored.set("notes.md", Buffer.from("draft 2"));
		const result = await download([good, cut, edited, cloudFile("../../escape.txt", "x"), cloudFile("SITE/My Page.html", "same name here"), cloudFile(".versions/old.txt", "x")]);
		expect(result.files).toEqual([{ path: "site/my page.html", registered: true }]);
		expect(Object.fromEntries(result.left.map((file) => [file.path, file.reason]))).toEqual({
			"cut.mp4": "checksum_mismatch", "notes.md": "checksum_mismatch", "../../escape.txt": "invalid_path", "SITE/My Page.html": "duplicate_path", ".versions/old.txt": "invalid_path",
		});
		expect(await fs.readFile(staged("site/my page.html"), "utf8")).toBe("<p>hi</p>");
		expect((await fs.stat(staged("site/my page.html"))).mtime.toISOString()).toBe("2026-10-24T10:00:00.000Z");
		expect(await fs.readdir(path.join(dataDir, "move-artifacts"))).toEqual(["m-1"]);
		// The file's address is its permission; the sign-in is not sent along.
		expect(cloud.headers.every((headers) => headers.authorization === undefined)).toBe(true);

		cloud.stored.set("cut.mp4", Buffer.from("whole video"));
		cloud.headers = [];
		expect((await download([good, cut])).left).toEqual([]);
		expect(cloud.headers).toHaveLength(1);
	});
});
