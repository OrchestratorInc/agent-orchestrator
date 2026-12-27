// @vitest-environment node
import { createServer, type Server } from "node:http";
import type { ListenOptions } from "node:net";
import { QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { getApiBaseUrl, setApiBaseUrl } from "../lib/api-client";
import { clearMissingWorkspace, sessionArtifactFileQueryOptions, sessionWorkspaceFilesQueryOptions, sessionWorkspaceHistoryQueryOptions } from "./useSessionWorkspaceFiles";

vi.mock("../lib/bridge", () => ({ aoBridge: {} }));

it("bounds text artifact transfer with ranges and refreshes changed content", async () => {
	const body = Buffer.alloc(724_292, 97);
	body.set([0xe2, 0x82, 0xac], 262_142);
	let current = body;
	const requests: { range: string | undefined; bytes: number }[] = [];
	const daemon = createServer((request, response) => {
		const range = request.headers.range;
		if (range === "bytes=0-262143") {
			const end = Math.min(262_143, current.length - 1);
			const page = current.subarray(0, end + 1);
			requests.push({ range, bytes: page.length });
			response.writeHead(206, { "Content-Type": "text/markdown", "Content-Length": page.length, "Content-Range": `bytes 0-${end}/${current.length}`, ETag: `"${current[0]}-${current.length}"` });
			response.end(page);
			return;
		}
		response.writeHead(200).end(current);
	});
	const previousBase = getApiBaseUrl();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 10_000 } } });
	try {
		await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
		const address = daemon.address();
		if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
		setApiBaseUrl(`http://127.0.0.1:${address.port}`);
		const options = sessionArtifactFileQueryOptions("session-1", "report.md", `http://ao-preview-artifact.session.localhost:${address.port}/report.md?raw=true`);
		const first = await client.fetchQuery(options);
		await client.fetchQuery(options);
		await client.invalidateQueries({ queryKey: options.queryKey });
		const unchanged = await client.fetchQuery(options);
		current = Buffer.alloc(724_292, 98);
		current.set([0xe2, 0x82, 0xac], 262_142);
		await client.invalidateQueries({ queryKey: options.queryKey });
		const changed = await client.fetchQuery(options);
		expect(first).toMatchObject({ size: 724_292, contentTruncated: true, editable: false });
		expect(first.content).toBe("a".repeat(262_142));
		expect(unchanged.content).toBe(first.content);
		expect(changed.content).toBe("b".repeat(262_142));
		expect(changed).toMatchObject({ size: 724_292, contentTruncated: true, editable: false });
		expect(requests).toEqual([
			{ range: "bytes=0-262143", bytes: 262_144 },
			{ range: "bytes=0-262143", bytes: 262_144 },
			{ range: "bytes=0-262143", bytes: 262_144 },
		]);
	} finally {
		client.clear();
		setApiBaseUrl(previousBase || null);
		await new Promise<void>((resolve, reject) => {
			daemon.close((error) => error ? reject(error) : resolve());
			daemon.closeAllConnections();
		});
	}
});

it("falls back to bounded reads when an artifact server ignores Range", async () => {
	const requests: string[] = [];
	const daemon = createServer((request, response) => {
		requests.push(request.headers.range ?? "");
		response.writeHead(200, { "Content-Type": "text/markdown", "Content-Length": 724_292 }).end(Buffer.alloc(724_292, 120));
	});
	const previousBase = getApiBaseUrl();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	try {
		await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
		const address = daemon.address();
		if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
		setApiBaseUrl(`http://127.0.0.1:${address.port}`);
		const detail = await client.fetchQuery(sessionArtifactFileQueryOptions("session-1", "report.md", `http://ao-preview-artifact.session.localhost:${address.port}/report.md?raw=true`));
		expect(requests).toEqual(["bytes=0-262143"]);
		expect(detail.content).toBe("x".repeat(262_144));
		expect(detail).toMatchObject({ contentTruncated: true, editable: false });
	} finally {
		client.clear();
		setApiBaseUrl(previousBase || null);
		await new Promise<void>((resolve, reject) => {
			daemon.close((error) => error ? reject(error) : resolve());
			daemon.closeAllConnections();
		});
	}
});

it.each([
	{ name: "empty", body: Buffer.alloc(0) },
	{ name: "partial", body: Buffer.from("partial") },
])("does not mark $name 206 responses without Content-Range editable", async ({ body }) => {
	const daemon = createServer((_request, response) => {
		response.writeHead(206, { "Content-Type": "text/markdown", "Content-Length": body.length }).end(body);
	});
	const previousBase = getApiBaseUrl();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	try {
		await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
		const address = daemon.address();
		if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
		setApiBaseUrl(`http://127.0.0.1:${address.port}`);
		const detail = await client.fetchQuery(sessionArtifactFileQueryOptions("session-1", "report.md", `http://ao-preview-artifact.session.localhost:${address.port}/report.md?raw=true`));
		expect(detail).toMatchObject({ contentTruncated: true, editable: false });
	} finally {
		client.clear();
		setApiBaseUrl(previousBase || null);
		await new Promise<void>((resolve, reject) => {
			daemon.close((error) => error ? reject(error) : resolve());
			daemon.closeAllConnections();
		});
	}
});

it("accepts a 416 as empty only with Content-Range bytes */0", async () => {
	const daemon = createServer((request, response) => {
		const contentRange = request.url?.includes("empty") ? "bytes */0" : request.url?.includes("size") ? "bytes */7" : undefined;
		response.writeHead(416, contentRange ? { "Content-Range": contentRange } : {}).end();
	});
	const previousBase = getApiBaseUrl();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	try {
		await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
		const address = daemon.address();
		if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
		setApiBaseUrl(`http://127.0.0.1:${address.port}`);
		const raw = (path: string) => `http://ao-preview-artifact.session.localhost:${address.port}/${path}?raw=true`;
		const empty = await client.fetchQuery(sessionArtifactFileQueryOptions("session-1", "empty.md", raw("empty.md")));
		expect(empty).toMatchObject({ size: 0, content: "", contentTruncated: false, editable: true });
		expect(empty.fileFingerprint).toMatch(/^[a-f0-9]{64}$/);
		await expect(client.fetchQuery(sessionArtifactFileQueryOptions("session-1", "size.md", raw("size.md")))).rejects.toThrow("Unable to load artifact");
		await expect(client.fetchQuery(sessionArtifactFileQueryOptions("session-1", "unknown.md", raw("unknown.md")))).rejects.toThrow("Unable to load artifact");
	} finally {
		client.clear();
		setApiBaseUrl(previousBase || null);
		await new Promise<void>((resolve, reject) => {
			daemon.close((error) => error ? reject(error) : resolve());
			daemon.closeAllConnections();
		});
	}
});

it("keeps Range off direct preview URLs outside the local artifact API", async () => {
	const ranges: (string | undefined)[] = [];
	const daemon = createServer((request, response) => {
		ranges.push(request.headers.range);
		response.writeHead(200, { "Content-Type": "text/markdown", "Content-Length": 4 }).end("safe");
	});
	const previousBase = getApiBaseUrl();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	try {
		await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
		const address = daemon.address();
		if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
		setApiBaseUrl("http://127.0.0.1:1");
		const detail = await client.fetchQuery(sessionArtifactFileQueryOptions("session-1", "report.md", `http://127.0.0.1:${address.port}/report.md`));
		expect(detail.content).toBe("safe");
		expect(ranges).toEqual([undefined]);
	} finally {
		client.clear();
		setApiBaseUrl(previousBase || null);
		await new Promise<void>((resolve, reject) => {
			daemon.close((error) => error ? reject(error) : resolve());
			daemon.closeAllConnections();
		});
	}
});

it("stops missing workspace requests by session and allows explicit recovery", async () => {
	let status = 404;
	let code = "PROJECT_FOLDER_MISSING";
	const requests: string[] = [];
	const daemon = createServer((request, response) => {
		requests.push(request.url ?? "");
		response.writeHead(status, { "Content-Type": "application/json" });
		response.end(status === 200
			? JSON.stringify({ sessionId: "gone", files: [], sections: { staged: [], unstaged: [], untracked: [], committed: [] }, commits: [] })
			: JSON.stringify({ error: "not_found", code, message: "Missing workspace" }));
	});
	const previousBase = getApiBaseUrl();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	try {
		await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
		const address = daemon.address();
		if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
		setApiBaseUrl(`http://127.0.0.1:${address.port}`);
		await expect(client.fetchQuery(sessionWorkspaceFilesQueryOptions("gone"))).rejects.toMatchObject({ code: "PROJECT_FOLDER_MISSING", status: 404 });
		await expect(client.fetchQuery(sessionWorkspaceHistoryQueryOptions("gone"))).rejects.toMatchObject({ code: "PROJECT_FOLDER_MISSING" });
		expect(requests).toHaveLength(1);
		await expect(client.fetchQuery(sessionWorkspaceFilesQueryOptions("other"))).rejects.toMatchObject({ code: "PROJECT_FOLDER_MISSING" });
		expect(requests).toHaveLength(2);
		clearMissingWorkspace("gone");
		status = 200;
		await expect(client.fetchQuery(sessionWorkspaceFilesQueryOptions("gone"))).resolves.toMatchObject({ sessionId: "gone" });
		expect(requests).toHaveLength(3);
		code = "OTHER_NOT_FOUND";
		status = 404;
		await expect(client.fetchQuery(sessionWorkspaceFilesQueryOptions("unrelated"))).rejects.toMatchObject({ code: "OTHER_NOT_FOUND" });
		await expect(client.fetchQuery(sessionWorkspaceFilesQueryOptions("unrelated"))).rejects.toMatchObject({ code: "OTHER_NOT_FOUND" });
		expect(requests).toHaveLength(5);
		code = "PROJECT_FOLDER_MISSING";
		status = 500;
		await expect(client.fetchQuery(sessionWorkspaceFilesQueryOptions("transient"))).rejects.toMatchObject({ code, status });
		await expect(client.fetchQuery(sessionWorkspaceFilesQueryOptions("transient"))).rejects.toMatchObject({ code, status });
		// A server failure still gets the existing bounded query retry policy.
		expect(requests).toHaveLength(13);
	} finally {
		client.clear();
		clearMissingWorkspace("gone");
		clearMissingWorkspace("other");
		clearMissingWorkspace("unrelated");
		clearMissingWorkspace("transient");
		setApiBaseUrl(previousBase || null);
		await new Promise<void>((resolve, reject) => {
			daemon.close((error) => error ? reject(error) : resolve());
			daemon.closeAllConnections();
		});
	}
});

it.each(["image.png", "video.webm", "audio.mp3"])("loads %s metadata from an older daemon's GET-only artifact route and cancels the body", async (path) => {
	const requests: { method: string | undefined; url: string | undefined }[] = [];
	let cancelled = false;
	const modified = "Wed, 14 Oct 2026 12:00:00 GMT";
	const daemon = createServer((request, response) => {
		requests.push({ method: request.method, url: request.url });
		if (request.method !== "GET") {
			response.writeHead(405).end();
			return;
		}
		response.on("close", () => { cancelled = true; });
		response.writeHead(200, { "Content-Length": "104857600", "Last-Modified": modified });
		// Leave the body open: metadata loading must finish without downloading it.
		response.flushHeaders();
	});
	const previousBase = getApiBaseUrl();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	try {
		await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
		const address = daemon.address();
		if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
		setApiBaseUrl(`http://127.0.0.1:${address.port}`);
		const rawUrl = `http://ao-preview-artifact.session.localhost:${address.port}/${path}?raw=true`;

		const detail = await client.fetchQuery(sessionArtifactFileQueryOptions("session-1", path, rawUrl));

		expect(detail).toMatchObject({ binary: true, content: "", editable: false, size: 104857600, mediaVersion: modified });
		const url = `/api/v1/sessions/session-1/preview/files/${path}?source=artifact&raw=true`;
		expect(requests).toEqual([{ method: "HEAD", url }, { method: "GET", url }]);
		await vi.waitFor(() => expect(cancelled).toBe(true));
	} finally {
		client.clear();
		setApiBaseUrl(previousBase || null);
		await new Promise<void>((resolve, reject) => {
			daemon.close((error) => error ? reject(error) : resolve());
			daemon.closeAllConnections();
		});
	}
});

it.each([
	{ status: 200, error: undefined },
	{ status: 404, error: "Unable to load artifact" },
	{ status: 500, error: "Unable to load artifact" },
])("probes media with one HEAD and no GET when the daemon answers it with $status", async ({ status, error }) => {
	const methods: (string | undefined)[] = [];
	const daemon = createServer((request, response) => {
		methods.push(request.method);
		response.writeHead(status, { "Content-Length": "104857600", ETag: '"v1"' }).end();
	});
	const previousBase = getApiBaseUrl();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	try {
		await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
		const address = daemon.address();
		if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
		setApiBaseUrl(`http://127.0.0.1:${address.port}`);
		const read = client.fetchQuery(sessionArtifactFileQueryOptions("session-1", "video.mp4", `http://ao-preview-artifact.session.localhost:${address.port}/video.mp4?raw=true`));
		if (error) await expect(read).rejects.toThrow(error);
		else expect(await read).toMatchObject({ binary: true, size: 104857600, mediaVersion: '"v1"' });
		expect(methods).toEqual(["HEAD"]);
	} finally {
		client.clear();
		setApiBaseUrl(previousBase || null);
		await new Promise<void>((resolve) => {
			daemon.close(() => resolve());
			daemon.closeAllConnections();
		});
	}
});

it.for([
	{ simulateCollision: false, artifactPath: "sub/report (1).md", escapedPath: "sub/report%20(1).md" },
	{ simulateCollision: true, artifactPath: "sub/a+b.md", escapedPath: "sub/a%2Bb.md" },
])("reads $artifactPath from IPv4 AO while another app owns the same port on IPv6 (IPv4 collision: $simulateCollision)", async ({ simulateCollision, artifactPath, escapedPath }, context) => {
	const requests: string[] = [];
	const daemon = createServer((request, response) => {
		requests.push(request.url ?? "");
		response.end("# The AO artifact");
	});
	let competingRequests = 0;
	const competitor = createServer((_request, response) => {
		competingRequests++;
		response.writeHead(404);
		response.end("Unrelated application");
	});
	const daemonListen = vi.spyOn(daemon, "listen");
	if (simulateCollision) {
		daemonListen.mockImplementationOnce(() => {
			queueMicrotask(() => daemon.emit("error", Object.assign(new Error("Port already occupied on IPv4"), { code: "EADDRINUSE" })));
			return daemon;
		});
	}
	const close = (server: Server) => new Promise<void>((resolve, reject) => {
		if (!server.listening) return resolve();
		server.close((error) => error ? reject(error) : resolve());
		server.closeAllConnections();
	});
	const listen = (server: Server, options: ListenOptions) => new Promise<void>((resolve, reject) => {
		const onError = (error: Error) => { server.off("listening", onListening); reject(error); };
		const onListening = () => { server.off("error", onError); resolve(); };
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(options);
	});
	const nativeFetch = globalThis.fetch;
	const previousBase = getApiBaseUrl();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	try {
		let port = 0;
		for (let attempt = 0; attempt < 10; attempt++) {
			try {
				await listen(competitor, { host: "::1", port: 0, ipv6Only: true });
			} catch (error) {
				if (["EAFNOSUPPORT", "EADDRNOTAVAIL"].includes((error as NodeJS.ErrnoException).code ?? "")) {
					context.skip("IPv6 loopback is unavailable");
					return;
				}
				throw error;
			}
			const address = competitor.address();
			if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
			port = address.port;
			try {
				await listen(daemon, { host: "127.0.0.1", port });
				break;
			} catch (error) {
				// IPv6's ephemeral port can still be occupied on IPv4. Release
				// our reservation and try a fresh port, keeping real errors fatal.
				if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || attempt === 9) throw error;
				await close(competitor);
			}
		}
		expect(daemonListen.mock.calls.length).toBeGreaterThanOrEqual(simulateCollision ? 2 : 1);
		const hostname = "ao-preview-artifact.session.localhost";
		const rawUrl = `http://${hostname}:${port}/${artifactPath}?raw=true`;
		// Reproduce Chromium choosing ::1 deterministically, without relying on
		// the test host's DNS support or address ordering for *.localhost.
		const fetch = vi.fn((input: string | URL | Request, init?: RequestInit) =>
			nativeFetch(String(input).replace(`http://${hostname}:`, "http://[::1]:"), init));
		vi.stubGlobal("fetch", fetch);
		expect((await fetch(rawUrl)).status).toBe(404);
		expect(competingRequests).toBe(1);
		fetch.mockClear();
		setApiBaseUrl(`http://127.0.0.1:${port}`);

		const detail = await client.fetchQuery(sessionArtifactFileQueryOptions("session-1", artifactPath, rawUrl));

		expect(detail.content).toBe("# The AO artifact");
		expect(detail.editable).toBe(true);
		expect(detail.fileFingerprint).toMatch(/^[a-f0-9]{64}$/);
		expect(requests).toEqual([`/api/v1/sessions/session-1/preview/files/${escapedPath}?source=artifact&raw=true`]);
		expect(competingRequests).toBe(1);
		expect(fetch).toHaveBeenCalledExactlyOnceWith(`http://127.0.0.1:${port}${requests[0]}`, { headers: { Range: "bytes=0-262143" } });

		// A stopped/restarting daemon must not fall back to the ambiguous host.
		client.clear();
		fetch.mockClear();
		setApiBaseUrl(null);
		await expect(client.fetchQuery(sessionArtifactFileQueryOptions("session-1", artifactPath, rawUrl))).rejects.toThrow("Unable to load artifact");
		expect(fetch).not.toHaveBeenCalled();
	} finally {
		daemonListen.mockRestore();
		client.clear();
		setApiBaseUrl(previousBase || null);
		vi.unstubAllGlobals();
		await Promise.all([close(daemon), close(competitor)]);
	}
});
