// @vitest-environment node
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSessionFileUrl, registerArtifactMediaIpc } from "./artifact-media-ipc";

const DAEMON = "http://127.0.0.1:4000";
const HOST = "http://127.0.0.1:5000/token";
const VIDEO = `${DAEMON}/api/v1/sessions/s1/preview/files/demo.mp4?source=artifact&raw=true`;
const CLOUD_VIDEO = "https://cloud.example/api/cloud/v1/artifact-files/access/demo.mp4";
const PREVIEW_HOST = `ao-preview-${"a".repeat(32)}.localhost`;

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "ao-artifact-media-")); });
afterEach(() => rm(dir, { recursive: true, force: true }));

function setup({ canceled = false, trusted = true, respond }: { canceled?: boolean; trusted?: boolean; respond: () => Response }) {
	const target = path.join(dir, "saved.mp4");
	const fetch = vi.fn(async (_url: string, _init: RequestInit) => respond());
	const showSaveDialog = vi.fn(async () => (canceled ? { canceled: true } : { canceled: false, filePath: target }));
	const markDownloaded = vi.fn(async (_filePath: string, _appName: string) => undefined);
	let handler!: (event: unknown, input: { url: string; name: string }) => Promise<boolean | null>;
	const quit = registerArtifactMediaIpc({
		ipcMain: { handle: (_channel: string, listener: typeof handler) => { handler = listener; } } as never,
		dialog: { showSaveDialog } as never,
		downloadsDirectory: () => dir,
		appName: "Orchestrator",
		isTrustedSender: () => trusted,
		apiBases: () => [DAEMON, HOST],
		cloudControlPlaneUrl: async () => "https://cloud.example/",
		rendererOrigin: () => "app://renderer",
		markDownloaded,
	});
	const save = (url = VIDEO, name = "../demo.mp4") => handler({ sender: { session: { fetch } } }, { url, name });
	return { fetch, markDownloaded, quit, save, showSaveDialog, target };
}

function streamed(chunks: Uint8Array[], { fail = false, headers = {} }: { fail?: boolean; headers?: Record<string, string> } = {}): Response {
	let next = 0;
	return new Response(new ReadableStream({
		pull(controller) {
			if (next < chunks.length) controller.enqueue(chunks[next++]);
			else if (fail) controller.error(new Error("net::ERR_CONNECTION_RESET"));
			else controller.close();
		},
	}), { headers });
}

describe("artifactMedia:save", () => {
	it.each([VIDEO, CLOUD_VIDEO])("saves a file over 100 MB from %s in place of the chosen one", async (url) => {
		const chunk = new Uint8Array(1024 * 1024).fill(7);
		const { fetch, markDownloaded, save, showSaveDialog, target } = setup({ respond: () => streamed(Array.from({ length: 101 }, () => chunk)) });
		await writeFile(target, "older");
		await expect(save(url)).resolves.toBe(true);
		expect((await stat(target)).size).toBe(101 * chunk.length);
		expect(await readdir(dir)).toEqual(["saved.mp4"]);
		expect(showSaveDialog).toHaveBeenCalledWith({ defaultPath: path.join(dir, "demo.mp4") });
		expect(markDownloaded).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\.part$/), "Orchestrator");
		expect(fetch.mock.calls.map(([, init]) => init.signal?.aborted)).toEqual([true, true]);
		if (url === VIDEO) expect(fetch.mock.lastCall?.[1]).toMatchObject({ headers: { Origin: "app://renderer" }, redirect: "error" });
	});

	it.each([
		["the source dies", () => streamed([new Uint8Array(10)], { fail: true })],
		["the source ends early", () => streamed([new Uint8Array(10)], { headers: { "content-length": "20" } })],
	])("keeps the chosen file and leaves no partial one when %s", async (_name, respond) => {
		const { save, target } = setup({ respond });
		await writeFile(target, "older");
		await expect(save()).rejects.toThrow("The download was interrupted");
		expect(await readFile(target, "utf8")).toBe("older");
		expect(await readdir(dir)).toEqual(["saved.mp4"]);
	});

	it("writes nothing when the person cancels, and says a refused link before asking", async () => {
		const canceled = setup({ canceled: true, respond: () => streamed([new Uint8Array(1)]) });
		await expect(canceled.save()).resolves.toBe(false);
		const refused = setup({ respond: () => new Response("", { status: 403 }) });
		await expect(refused.save()).rejects.toThrow("request failed (403)");
		await expect(refused.save(CLOUD_VIDEO)).rejects.toThrow("request failed (403)");
		expect(refused.showSaveDialog).not.toHaveBeenCalled();
		expect(await readdir(dir)).toEqual([]);
	});

	it("refuses a file that changed while the dialog was open", async () => {
		let version = 0;
		const { save, target } = setup({ respond: () => streamed([new Uint8Array(1)], { headers: { etag: `"${++version}"` } }) });
		await writeFile(target, "older");
		await expect(save()).rejects.toThrow("The file changed before it was saved");
		expect(await readFile(target, "utf8")).toBe("older");
		expect(await readdir(dir)).toEqual(["saved.mp4"]);
	});

	it("refuses a second save to a file still being written, and makes a restricted file owner-only", async () => {
		const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
		const { save, target } = setup({ respond: () => new Response(new ReadableStream({ start: (controller) => { bodies.push(controller); } })) });
		await writeFile(target, "older");
		await chmod(target, 0o640);
		const first = save();
		await vi.waitFor(() => expect(bodies).toHaveLength(2));
		await expect(save()).rejects.toThrow("Another save is still writing this file");
		bodies[1]!.enqueue(new Uint8Array([7]));
		bodies[1]!.close();
		await expect(first).resolves.toBe(true);
		expect((await stat(target)).size).toBe(1);
		if (process.platform !== "win32") expect((await stat(target)).mode & 0o777).toBe(0o600);
	});

	it("names a file without a name by its type", async () => {
		const { save, showSaveDialog } = setup({ canceled: true, respond: () => streamed([], { headers: { "content-type": "image/jpeg" } }) });
		await save(VIDEO, "");
		expect(showSaveDialog).toHaveBeenCalledWith({ defaultPath: path.join(dir, "image.jpg") });
	});

	it("drops an unfinished save when the app quits", async () => {
		const { quit, save } = setup({ respond: () => new Response(new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array(10)) })) });
		const saving = save();
		const settled = expect(saving).rejects.toThrow();
		await vi.waitFor(async () => expect(await readdir(dir)).toEqual([expect.stringMatching(/\.part$/)]));
		quit();
		await settled;
		expect(await readdir(dir)).toEqual([]);
	});

	it.each([
		"https://example.com/demo.mp4",
		"https://other.example/api/cloud/v1/artifact-files/access/demo.mp4",
		"http://cloud.example/api/cloud/v1/artifact-files/access/demo.mp4",
	])("reads nothing from %s", async (url) => {
		const { fetch, save } = setup({ respond: () => new Response("x") });
		await expect(save(url)).resolves.toBeNull();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("reads nothing for another page", async () => {
		const untrusted = setup({ trusted: false, respond: () => new Response("x") });
		await expect(untrusted.save()).rejects.toThrow("Untrusted");
		expect(untrusted.fetch).not.toHaveBeenCalled();
	});
});

describe("isSessionFileUrl", () => {
	it.each([
		VIDEO,
		`${DAEMON}/api/v1/sessions/s1/artifact-files/dir/demo.mp4?raw=true`,
		`${HOST}/api/v1/sessions/s1/artifact-files/demo.mp4`,
		`http://${PREVIEW_HOST}:5000/demo.mp4?raw=true`,
	])("accepts %s", (url) => expect(isSessionFileUrl(url, [DAEMON, HOST])).toBe(true));

	it.each([
		"file:///etc/passwd",
		"not a url",
		"http://127.0.0.1:4001/api/v1/sessions/s1/artifact-files/demo.mp4",
		`${DAEMON}/api/v1/sessions`,
		`${DAEMON}/api/v1/sessions/s1/artifact-files/../../../settings`,
		`${DAEMON}/api/v1/sessions/s1/artifact-files/%2e%2e/%2e%2e/messages`,
		"http://127.0.0.1:5000/other/api/v1/sessions/s1/artifact-files/demo.mp4",
		"http://user:pw@127.0.0.1:4000/api/v1/sessions/s1/artifact-files/demo.mp4",
		`http://${PREVIEW_HOST}:6000/demo.mp4`,
		`http://${PREVIEW_HOST}.example.com:5000/demo.mp4`,
	])("refuses %s", (url) => expect(isSessionFileUrl(url, [DAEMON, HOST])).toBe(false));
});
