// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { connect as tlsConnect, type ConnectionOptions } from "node:tls";
import { WebSocket, WebSocketServer } from "ws";
import { previewCertificate } from "./preview-certificate";

const token = vi.hoisted(() => ({ value: "cloud-token" as string | null }));
// Listens to fail before the real one runs.
const listenFailures = vi.hoisted(() => ({ left: 0 }));
vi.mock("electron", () => ({ ipcMain: {} }));
vi.mock("./cloud-auth", () => ({ getCloudAccessToken: vi.fn(async () => token.value) }));
vi.mock("./agent-viewer", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./agent-viewer")>();
	return {
		...actual,
		listenOnStablePort: vi.fn(async (...args: Parameters<typeof actual.listenOnStablePort>) => {
			if (listenFailures.left-- > 0) throw new Error("could not listen on loopback");
			return actual.listenOnStablePort(...args);
		}),
	};
});

import { createCloudAgentProxy, retryAfterMs, stalledWriteMs, type CloudAgentProxy } from "./cloud-agent-proxy";

type Seen = { method: string; url: string; auth?: string; cookie?: string; origin?: string; body: string };

let cp: Server | undefined;
let proxy: CloudAgentProxy | undefined;
let dataDir = "";

beforeEach(async () => {
	token.value = "cloud-token";
	listenFailures.left = 0;
	dataDir = await mkdtemp(path.join(os.tmpdir(), "cloud-agent-proxy-"));
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await proxy?.close();
	cp?.closeAllConnections();
	await new Promise<void>((resolve) => (cp ? cp.close(() => resolve()) : resolve()));
	await rm(dataDir, { recursive: true, force: true });
	cp = undefined;
	proxy = undefined;
});

// A fake control plane on loopback: answers every request with the handler's
// status and records what reached it.
async function startCp(
	status: (req: IncomingMessage) => number = () => 200,
	answer = "ok",
	extraHeaders: Record<string, string> = {},
): Promise<{ baseUrl: string; seen: Seen[] }> {
	const seen: Seen[] = [];
	cp = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			seen.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization, cookie: req.headers.cookie, origin: req.headers.origin, body });
			res.writeHead(status(req), { "content-type": "text/plain", "set-cookie": "cp=1", ...extraHeaders });
			res.end(answer);
		});
	});
	await new Promise<void>((resolve) => cp?.listen(0, "127.0.0.1", resolve));
	return { baseUrl: `http://127.0.0.1:${(cp.address() as AddressInfo).port}`, seen };
}

const route = (tail: string) => `/api/cloud/v1/orgs/org-1/sessions/ses-1/agent-browser/${tail}`;

const trust = (url: URL): ConnectionOptions => ({ servername: url.hostname, ca: previewCertificate().cert, checkServerIdentity: () => undefined });

function send(agent: URL, method: string, target: string, headers: Record<string, string> = {}, body?: string, host = agent.host) {
	return new Promise<{ status: number; headers: IncomingMessage["headers"] }>((resolve, reject) => {
		const req = httpsRequest({ hostname: "127.0.0.1", port: Number(agent.port), path: target, method, ...trust(agent), headers: { Host: host, ...headers } }, (res) => {
			res.resume();
			res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
		});
		req.on("error", reject);
		req.end(body);
	});
}

// The raw handshake, so a refused upgrade shows as the socket closing unanswered.
function upgrade(agent: URL, origin?: string, host = agent.host, target = "/ws/cdp?token=null"): Promise<string> {
	return new Promise((resolve) => {
		const socket = tlsConnect({ host: "127.0.0.1", port: Number(agent.port), ...trust(agent) });
		let data = "";
		socket.on("data", (chunk) => {
			data += chunk.toString();
			if (data.includes("\r\n\r\n")) socket.destroy();
		});
		socket.on("close", () => resolve(data));
		socket.on("error", () => undefined);
		socket.on("secureConnect", () => socket.write(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\n${origin ? `Origin: ${origin}\r\n` : ""}Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGVzdA==\r\nSec-WebSocket-Version: 13\r\n\r\n`));
	});
}

describe("cloud agent proxy", () => {
	it("serves a cloud session's agent browser on its own origin once the control plane says it has one", async () => {
		const { baseUrl, seen } = await startCp();
		proxy = createCloudAgentProxy(() => dataDir);
		const agent = new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1"));
		expect(agent.hostname).toMatch(/^ao-preview-[0-9a-f]{32}\.localhost$/);
		expect(`${agent.protocol}${agent.pathname}${agent.search}`).toBe("https:/v/cdp?embed=1&sq=70&ss=1");
		expect(seen).toEqual([expect.objectContaining({ method: "GET", url: route("stats"), auth: "Bearer cloud-token" })]);
		expect(proxy.isAgentBrowserUrl(agent.href)).toBe(true);
		expect(proxy.isAgentBrowserUrl(`${agent.origin}/download/x`)).toBe(false);
		expect(proxy.isAgentBrowserUrl(agent.href.replace(agent.hostname, `ao-preview-${"0".repeat(32)}.localhost`))).toBe(false);
		expect((await stat(path.join(dataDir, "cloud-agent-browser.key"))).mode & 0o777).toBe(0o600);
	});

	it("gives no agent browser when the sandbox has none, the control plane is unreachable, or no one is signed in", async () => {
		const { baseUrl } = await startCp(() => 502);
		proxy = createCloudAgentProxy(() => dataDir);
		expect(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1")).toBe("");
		expect(await proxy.agentBrowserUrl("http://127.0.0.1:1", "org-1", "ses-1")).toBe("");
		token.value = null;
		expect(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1")).toBe("");
		await expect(proxy.agentBrowserUrl("http://cp.example", "org-1", "ses-1")).rejects.toThrow(/https/);
		await expect(proxy.agentBrowserUrl(baseUrl, "../x", "ses-1")).rejects.toThrow(/invalid/);
	});

	it("sends the bearer only to the configured control plane", async () => {
		const other = await startCp();
		const otherServer = cp;
		const { baseUrl, seen } = await startCp();
		try {
			proxy = createCloudAgentProxy(() => dataDir, async () => baseUrl);
			expect(await proxy.agentBrowserUrl(other.baseUrl, "org-1", "ses-1")).toBe("");
			expect(other.seen).toEqual([]);
			expect(await proxy.agentBrowserUrl(`${baseUrl}/`, "org-1", "ses-1")).not.toBe("");
			expect(seen).toEqual([expect.objectContaining({ auth: "Bearer cloud-token" })]);
		} finally {
			otherServer?.closeAllConnections();
			await new Promise<void>((resolve) => (otherServer ? otherServer.close(() => resolve()) : resolve()));
		}
	});

	it("waits out the control plane's Retry-After for a session whose agent browser is not connected", async () => {
		const { baseUrl, seen } = await startCp(() => 409, `{"code":"AGENT_BROWSER_UNAVAILABLE"}`, { "retry-after": "60" });
		proxy = createCloudAgentProxy(() => dataDir);
		let now = 1_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		expect(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1")).toBe("");
		now += 59_000;
		expect(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1")).toBe("");
		expect(seen).toHaveLength(1);
		now += 2_000;
		expect(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1")).toBe("");
		expect(seen).toHaveLength(2);
	});

	it("says the worker is reconnecting, and asks the CP again on the next call", async () => {
		const { baseUrl, seen } = await startCp(() => 409, `{"code":"AGENT_BROWSER_UNAVAILABLE","details":{"reason":"worker_reconnecting"}}`, { "retry-after": "1" });
		proxy = createCloudAgentProxy(() => dataDir);
		expect(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1")).toBe("reconnecting");
		expect(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1")).toBe("reconnecting");
		expect(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1", true)).toBe("");
		expect(seen).toHaveLength(3);
	});

	it("keeps the Retry-After wait for a 409 that does not say the worker is reconnecting", async () => {
		const { baseUrl, seen } = await startCp(() => 409, `{"code":"AGENT_BROWSER_UNAVAILABLE","details":{"reason":"other"}}`, { "retry-after": "1" });
		proxy = createCloudAgentProxy(() => dataDir);
		let now = 1_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		expect(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1")).toBe("");
		now += 4_999;
		expect(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1")).toBe("");
		expect(seen).toHaveLength(1);
		now += 1;
		expect(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1")).toBe("");
		expect(seen).toHaveLength(2);
	});

	it("keeps a newer 409's wait when an older answer turns out to be the worker reconnecting", async () => {
		let requests = 0;
		let finishReconnecting = () => {};
		const { baseUrl } = await startCp();
		cp?.removeAllListeners("request");
		cp?.on("request", (_req, res) => {
			if (++requests === 1) {
				res.writeHead(409, { "retry-after": "60" });
				res.write("{");
				finishReconnecting = () => res.end(`"details":{"reason":"worker_reconnecting"}}`);
			} else {
				res.writeHead(409, { "retry-after": "60" });
				res.end("{}");
			}
		});
		proxy = createCloudAgentProxy(() => dataDir);
		vi.spyOn(Date, "now").mockReturnValue(1_000_000);
		const reconnecting = proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1");
		await vi.waitFor(() => expect(requests).toBe(1));
		expect(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1", true)).toBe("");
		finishReconnecting();
		expect(await reconnecting).toBe("reconnecting");
		expect(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1")).toBe("");
		expect(requests).toBe(2);
	});

	it("reads Retry-After within bounds", () => {
		expect(retryAfterMs(null)).toBe(30_000);
		expect(retryAfterMs("soon")).toBe(30_000);
		expect(retryAfterMs("1")).toBe(5_000);
		expect(retryAfterMs("45")).toBe(45_000);
		expect(retryAfterMs("86400")).toBe(300_000);
	});

	it("gives no agent browser while the sandbox's has not started: showing it would start it", async () => {
		const { baseUrl, seen } = await startCp(() => 200, `{"running":false}`);
		proxy = createCloudAgentProxy(() => dataDir);
		expect(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1")).toBe("");
		expect(seen.map((request) => request.url)).toEqual([route("stats")]);
		expect(new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1", true)).pathname).toBe("/v/cdp");
	});

	it("says a person who may only view the session is refused, not that its browser is down", async () => {
		const { baseUrl } = await startCp(() => 403, "{}");
		proxy = createCloudAgentProxy(() => dataDir);
		expect(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1", true)).toBe("forbidden");
		expect(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1")).toBe("");
	});

	it("tries again after its server failed to start", async () => {
		const { baseUrl } = await startCp();
		proxy = createCloudAgentProxy(() => dataDir);
		listenFailures.left = 1;
		await expect(proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1")).rejects.toThrow(/listen/);
		expect(new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1")).pathname).toBe("/v/cdp");
	});

	it("keeps a session's origin across restarts, and only with the same secret", async () => {
		const { baseUrl } = await startCp();
		proxy = createCloudAgentProxy(() => dataDir);
		const first = new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1"));
		expect(new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-2")).hostname).not.toBe(first.hostname);
		await proxy.close();
		expect(proxy.isAgentBrowserUrl(first.href)).toBe(false);
		proxy = createCloudAgentProxy(() => dataDir);
		expect(new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1")).hostname).toBe(first.hostname);
		await proxy.close();
		const otherDir = await mkdtemp(path.join(os.tmpdir(), "cloud-agent-proxy-"));
		try {
			proxy = createCloudAgentProxy(() => otherDir);
			expect(new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1")).hostname).not.toBe(first.hostname);
		} finally {
			await proxy.close();
			await rm(otherDir, { recursive: true, force: true });
		}
	});

	it("forwards the viewer's requests with the bearer and without its own credentials", async () => {
		const { baseUrl, seen } = await startCp();
		proxy = createCloudAgentProxy(() => dataDir);
		const agent = new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1"));
		token.value = "rotated-token";
		const page = await send(agent, "GET", "/v/cdp?embed=1&tab=R1", { Cookie: "session=viewer", Authorization: "Bearer viewer" });
		expect(page.status).toBe(200);
		expect(page.headers["set-cookie"]).toBeUndefined();
		expect(seen.at(-1)).toEqual({ method: "GET", url: route("v/cdp?embed=1&tab=R1"), auth: "Bearer rotated-token", cookie: undefined, origin: undefined, body: "" });
		expect((await send(agent, "POST", "/upload?dir=abc&name=a.txt", { Origin: agent.origin }, "file-bytes")).status).toBe(200);
		expect(seen.at(-1)).toMatchObject({ method: "POST", url: route("upload?dir=abc&name=a.txt"), auth: "Bearer rotated-token", origin: undefined, body: "file-bytes" });
		expect((await send(agent, "GET", "/download/0a1b-2c3d")).status).toBe(200);
		expect(seen.at(-1)).toMatchObject({ url: route("download/0a1b-2c3d") });
	});

	it("refuses other origins, hosts and routes before the control plane sees them", async () => {
		const { baseUrl, seen } = await startCp();
		proxy = createCloudAgentProxy(() => dataDir);
		const agent = new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1"));
		const count = seen.length;
		expect((await send(agent, "POST", "/upload", { Origin: "https://evil.example" }, "x")).status).toBe(403);
		expect((await send(agent, "POST", "/upload", {}, "x")).status).toBe(403);
		expect((await send(agent, "GET", "/v/cdp", { Origin: "https://evil.example" })).status).toBe(403);
		expect((await send(agent, "GET", "/v/cdp", {}, undefined, `ao-preview-${"0".repeat(32)}.localhost:${agent.port}`)).status).toBe(404);
		expect((await send(agent, "POST", "/agent", { Origin: agent.origin }, "{}")).status).toBe(404);
		expect((await send(agent, "POST", "/control/release", { Origin: agent.origin })).status).toBe(404);
		expect((await send(agent, "GET", "/download/..%2F..%2Fx")).status).toBe(404);
		expect((await send(agent, "GET", "/upload")).status).toBe(404);
		expect(seen).toHaveLength(count);
	});

	it("serves DevTools for one page, never the browser's other debugging routes", async () => {
		const { baseUrl, seen } = await startCp();
		proxy = createCloudAgentProxy(() => dataDir);
		const agent = new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1"));
		const count = seen.length;
		for (const target of ["/devtools/browser/0123456789ABCDEF0123456789ABCDEF", "/devtools/page/0123456789ABCDEF0123456789ABCDEF", "/devtools/page", "/devtools/", "/devtools/other", "/devtools/other/route", "/json/version", "/json/list"]) {
			expect((await send(agent, "GET", target)).status, target).toBe(404);
		}
		const page = "/devtools/page/0123456789ABCDEF0123456789ABCDEF";
		// Its socket: from the viewer's origin only, and never the browser's.
		expect(await upgrade(agent, "https://evil.example", agent.host, page)).toBe("");
		expect(await upgrade(agent, undefined, agent.host, page)).toBe("");
		expect(await upgrade(agent, "devtools://devtools", agent.host, page)).toBe("");
		expect(await upgrade(agent, "devtools://devtools", agent.host, "/devtools/browser/0123456789ABCDEF0123456789ABCDEF")).toBe("");
		expect(await upgrade(agent, "devtools://devtools", agent.host, "/devtools/page/0123456789abcdef0123456789abcdef")).toBe("");
		expect(await upgrade(agent, "devtools://devtools", agent.host, "/ws/cdp")).toBe("");
		expect(seen).toHaveLength(count);
		expect((await send(agent, "GET", "/devtools/inspector.html?wss=x")).status).toBe(200);
		expect(seen.at(-1)?.url).toContain("/agent-browser/devtools/inspector.html?wss=x");
		expect((await send(agent, "GET", "/devtools/core/i18n/locales/en-US.json")).status).toBe(200);
		expect((await send(agent, "GET", "/devtools/third_party/codemirror.next/codemirror.next.js")).status).toBe(200);
		for (const tail of ["a..b.js", "dir./file.js"]) {
			expect((await send(agent, "GET", `/devtools/${tail}`)).status).toBe(404);
		}
	});

	it("answers 502 when the control plane is unreachable", async () => {
		const { baseUrl } = await startCp();
		proxy = createCloudAgentProxy(() => dataDir);
		const agent = new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1"));
		cp?.closeAllConnections();
		await new Promise<void>((resolve) => cp?.close(() => resolve()));
		cp = undefined;
		expect((await send(agent, "GET", "/v/cdp")).status).toBe(502);
	});

	it.each(["ws/cdp?token=null", "devtools/page/0123456789ABCDEF0123456789ABCDEF"])("bridges the same-origin %s socket to the control plane with the bearer", async (tail) => {
		const { baseUrl } = await startCp();
		const wss = new WebSocketServer({ noServer: true });
		let upgradeUrl = "";
		let upgradeAuth = "";
		let upgradeCookie: string | undefined;
		cp?.on("upgrade", (req, socket, head) => {
			upgradeUrl = req.url ?? "";
			upgradeAuth = String(req.headers.authorization);
			upgradeCookie = req.headers.cookie;
			wss.handleUpgrade(req, socket, head, (ws) => ws.on("message", (data, isBinary) => ws.send(isBinary ? data : `echo ${data}`)));
		});
		proxy = createCloudAgentProxy(() => dataDir);
		const agent = new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1"));
		const disconnected = vi.fn();
		proxy.onPageDisconnected(disconnected);
		const devtools = tail.startsWith("devtools/");
		const viewer = new WebSocket(`wss://127.0.0.1:${agent.port}/${tail}${devtools ? "?window=7" : ""}`, { ...trust(agent), origin: agent.origin, headers: { Host: agent.host, Cookie: "session=viewer" } });
		const echoed = await new Promise<string>((resolve, reject) => {
			viewer.once("error", reject);
			viewer.once("open", () => viewer.send("hello"));
			viewer.once("message", (data) => resolve(String(data)));
		});
		expect(echoed).toBe("echo hello");
		expect(upgradeUrl).toBe(route(tail));
		expect(upgradeAuth).toBe("Bearer cloud-token");
		expect(upgradeCookie).toBeUndefined();
		// Either side closing closes the other.
		const [upstream] = [...wss.clients];
		const closed = new Promise<void>((resolve) => viewer.once("close", () => resolve()));
		upstream.close();
		await closed;
		if (devtools) expect(disconnected.mock.calls).toEqual([["7", true]]);
		else expect(disconnected).not.toHaveBeenCalled();
		wss.close();
	});

	it.each(["refused", "signed out"])("says a DevTools window never got its page when the connection is %s", async (reason) => {
		const { baseUrl } = await startCp();
		cp?.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n"));
		proxy = createCloudAgentProxy(() => dataDir);
		const agent = new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1"));
		const disconnected = vi.fn();
		proxy.onPageDisconnected(disconnected);
		if (reason === "signed out") token.value = null;
		expect(await upgrade(agent, agent.origin, agent.host, "/devtools/page/0123456789ABCDEF0123456789ABCDEF?window=7")).toBe("");
		expect(disconnected.mock.calls).toEqual([["7", false]]);
	});

	it("says a DevTools window lost its page when it sends more than the proxy takes", async () => {
		const { baseUrl } = await startCp();
		const wss = new WebSocketServer({ noServer: true });
		cp?.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, () => undefined));
		proxy = createCloudAgentProxy(() => dataDir);
		const agent = new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1"));
		const disconnected = vi.fn();
		proxy.onPageDisconnected(disconnected);
		const viewer = new WebSocket(`wss://127.0.0.1:${agent.port}/devtools/page/0123456789ABCDEF0123456789ABCDEF?window=7`, { ...trust(agent), origin: agent.origin, headers: { Host: agent.host } });
		viewer.on("error", () => undefined);
		await new Promise<void>((resolve) => viewer.once("open", resolve));
		viewer.send(Buffer.alloc(64 * 1024 * 1024 + 1));
		await vi.waitFor(() => expect(disconnected.mock.calls).toEqual([["7", true]]), { timeout: 5_000 });
		viewer.terminate();
		wss.close();
	});

	it.each([512, 2 * 1024 * 1024])("disconnects a stalled inspector write starting at %i bytes even with a small tail", async (initial) => {
		const { baseUrl } = await startCp();
		const wss = new WebSocketServer({ noServer: true });
		cp?.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, () => {}));
		proxy = createCloudAgentProxy(() => dataDir, undefined, () => 100, 25);
		const agent = new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1"));
		const disconnected = vi.fn();
		proxy.onPageDisconnected(disconnected);
		const viewer = new WebSocket(`wss://127.0.0.1:${agent.port}/devtools/page/0123456789ABCDEF0123456789ABCDEF?window=7`, { ...trust(agent), origin: agent.origin, headers: { Host: agent.host } });
		await new Promise<void>((resolve, reject) => viewer.once("open", resolve).once("error", reject));
		try {
			const send = WebSocket.prototype.send;
			vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, data, options, done) {
				if (this === viewer) return send.call(this, data, options, done);
				Object.defineProperty(this, "bufferedAmount", { configurable: true, value: initial });
				if (initial > 512) setTimeout(() => {
					Object.defineProperty(this, "bufferedAmount", { value: 512 });
					done?.();
				}, 30);
			});
			viewer.send("write");
			await vi.waitFor(() => expect(disconnected.mock.calls).toEqual([["7", true]]));
		} finally {
			viewer.terminate();
			for (const client of wss.clients) client.terminate();
			wss.close();
		}
	});

	it("detects a silent inspector outage without waiting for a socket close", async () => {
		const { baseUrl } = await startCp();
		const wss = new WebSocketServer({ noServer: true, autoPong: false });
		cp?.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, () => {}));
		proxy = createCloudAgentProxy(() => dataDir, undefined, undefined, 50);
		const agent = new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1"));
		const disconnected = vi.fn();
		proxy.onPageDisconnected(disconnected);
		const viewer = new WebSocket(`wss://127.0.0.1:${agent.port}/devtools/page/0123456789ABCDEF0123456789ABCDEF?window=7`, { ...trust(agent), origin: agent.origin, headers: { Host: agent.host } });
		await new Promise<void>((resolve, reject) => viewer.once("open", resolve).once("error", reject));
		try {
			// A slowly arriving message may delay a pong until its last byte.
			const [sender] = [...wss.clients];
			for (let i = 0; i < 12; i++) {
				sender!.send("partial", { fin: false });
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			expect(disconnected).not.toHaveBeenCalled();
			await vi.waitFor(() => expect(disconnected.mock.calls).toEqual([["7", true]]));
		} finally {
			viewer.terminate();
			for (const client of wss.clients) client.terminate();
			wss.close();
		}
	});

	it("names only the window that lost its page, and all of them on proxy shutdown", async () => {
		const { baseUrl } = await startCp();
		const wss = new WebSocketServer({ noServer: true });
		const upstreams: WebSocket[] = [];
		cp?.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => upstreams.push(ws)));
		proxy = createCloudAgentProxy(() => dataDir);
		const agent = new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1"));
		const disconnected = vi.fn();
		proxy.onPageDisconnected(disconnected);
		const connected = vi.fn();
		proxy.onPageConnected(connected);
		const connectInspector = async (window: number) => {
			const viewer = new WebSocket(`wss://127.0.0.1:${agent.port}/devtools/page/0123456789ABCDEF0123456789ABCDEF?window=${window}`, { ...trust(agent), origin: agent.origin, headers: { Host: agent.host } });
			await new Promise<void>((resolve, reject) => viewer.once("open", resolve).once("error", reject));
			return viewer;
		};
		const old = await connectInspector(1);
		const left = await connectInspector(2);
		await connectInspector(3);
		// The same window after a reload, before its last connection is gone.
		const replacement = await connectInspector(3);
		expect(connected.mock.calls).toEqual([["1"], ["2"], ["3"], ["3"]]);
		const oldClosed = new Promise<void>((resolve) => old.once("close", () => resolve()));
		upstreams[0]!.close();
		await oldClosed;
		// One that closes by itself needs no telling.
		left.close();
		upstreams[2]!.close();
		await vi.waitFor(() => expect(wss.clients.size).toBe(1));
		expect(disconnected.mock.calls).toEqual([["1", true]]);
		expect(replacement.readyState).toBe(WebSocket.OPEN);
		const replacementClosed = new Promise<void>((resolve) => replacement.once("close", () => resolve()));
		await proxy.close();
		await replacementClosed;
		expect(disconnected.mock.calls).toEqual([["1", true], [undefined, true]]);
		await vi.waitFor(() => expect(wss.clients.size).toBe(0));
		wss.close();
	});

	it.each([
		["to the viewer", "drain"],
		["to the control plane", "drain"],
		["to the viewer", "close"],
		["to the control plane", "close"],
	])("bounds a stalled sender %s during %s", async (direction, action) => {
		const { baseUrl } = await startCp();
		const wss = new WebSocketServer({ noServer: true });
		const connected = new Promise<WebSocket>((resolve) => {
			cp?.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, resolve));
		});
		proxy = createCloudAgentProxy(() => dataDir, undefined, action === "close" ? () => 1_000 : undefined);
		const agent = new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1"));
		const disconnected = vi.fn();
		proxy.onPageDisconnected(disconnected);
		const viewer = new WebSocket(`wss://127.0.0.1:${agent.port}/devtools/page/0123456789ABCDEF0123456789ABCDEF?window=7`, { ...trust(agent), origin: agent.origin, headers: { Host: agent.host } });
		await new Promise<void>((resolve, reject) => viewer.once("open", resolve).once("error", reject));
		const upstream = await connected;
		const [sender, reader] = direction === "to the viewer" ? [upstream, viewer] : [viewer, upstream];
		let received = 0;
		reader.on("message", (data: Buffer) => (received += data.length));
		reader.pause();
		const chunk = Buffer.alloc(1024 * 1024);
		const total = 64;
		for (let sent = 0; sent < total; sent++) sender.send(chunk);
		for (let last = -1; last !== sender.bufferedAmount; ) {
			last = sender.bufferedAmount;
			await new Promise((resolve) => setTimeout(resolve, 300));
		}
		expect(sender.bufferedAmount).toBeGreaterThan(total * chunk.length / 2);
		if (action === "close") {
			sender.close();
			await vi.waitFor(() => expect(sender.readyState).toBe(WebSocket.CLOSED), { timeout: 5_000 });
			expect(reader.isPaused).toBe(true);
			expect(disconnected.mock.calls).toEqual([["7", true]]);
		} else {
			reader.resume();
			await vi.waitFor(() => expect(received).toBe(total * chunk.length), { timeout: 10_000 });
		}
		viewer.terminate();
		upstream.terminate();
		wss.close();
	}, 15_000);

	it("lets one large message finish on a slow link, within a bound", async () => {
		const { baseUrl } = await startCp();
		const wss = new WebSocketServer({ noServer: true });
		const connected = new Promise<WebSocket>((resolve) => {
			cp?.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, resolve));
		});
		const base = 300;
		proxy = createCloudAgentProxy(() => dataDir, undefined, (waiting) => base + waiting / 2_048);
		const agent = new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1"));
		const viewer = new WebSocket(`wss://127.0.0.1:${agent.port}/devtools/page/0123456789ABCDEF0123456789ABCDEF`, { ...trust(agent), origin: agent.origin, headers: { Host: agent.host } });
		await new Promise<void>((resolve, reject) => viewer.once("open", resolve).once("error", reject));
		const upstream = await connected;
		const closed = vi.fn();
		viewer.once("close", closed);
		let received = 0;
		upstream.on("message", (data: Buffer) => (received = data.length));
		upstream.pause();
		const message = Buffer.alloc(32 * 1024 * 1024);
		viewer.send(message);
		for (const until = Date.now() + base * 5; Date.now() < until; ) {
			await new Promise((resolve) => setTimeout(resolve, 100));
			upstream.resume();
			await new Promise((resolve) => setImmediate(resolve));
			upstream.pause();
		}
		expect(received).toBe(0);
		expect(closed).not.toHaveBeenCalled();
		upstream.resume();
		await vi.waitFor(() => expect(received).toBe(message.length), { timeout: 5_000 });
		viewer.terminate();
		wss.close();
		const mib = 1024 * 1024;
		expect(stalledWriteMs(mib)).toBeLessThan(130_000);
		expect(stalledWriteMs(64 * mib)).toBeGreaterThan((64 * mib * 8) / 1_000);
		expect(stalledWriteMs(512 * mib)).toBeLessThan(11 * 60_000);
	}, 15_000);

	it("refuses a socket from another origin or for an unknown host", async () => {
		const { baseUrl } = await startCp();
		let upgrades = 0;
		cp?.on("upgrade", (_req, socket) => {
			upgrades++;
			socket.destroy();
		});
		proxy = createCloudAgentProxy(() => dataDir);
		const agent = new URL(await proxy.agentBrowserUrl(baseUrl, "org-1", "ses-1"));
		expect(await upgrade(agent, "https://evil.example")).toBe("");
		expect(await upgrade(agent)).toBe("");
		expect(await upgrade(agent, agent.origin, `ao-preview-${"0".repeat(32)}.localhost:${agent.port}`)).toBe("");
		expect(upgrades).toBe(0);
	});
});
