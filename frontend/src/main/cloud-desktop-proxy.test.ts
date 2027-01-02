// @vitest-environment node
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

const mockToken = vi.fn<() => Promise<string | null>>();

vi.mock("./cloud-auth", () => ({
	getCloudAccessToken: () => mockToken(),
}));

import { createCloudDesktopProxy, rendererOriginOf } from "./cloud-desktop-proxy";

describe("createCloudDesktopProxy", () => {
	let cpServer: ReturnType<typeof createServer>;
	let cpUrl: string;
	let lastAuthHeader: string | undefined;
	let lastPath: string | undefined;

	beforeEach(async () => {
		mockToken.mockResolvedValue("cloud-bearer-secret");
		lastAuthHeader = undefined;
		lastPath = undefined;
		const wss = new WebSocketServer({ noServer: true });
		cpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
			lastAuthHeader = req.headers.authorization;
			lastPath = req.url;
			if (req.url?.endsWith("/desktop/stats")) {
				if (req.url.includes("ses-hang")) {
					return;
				}
				if (req.url.includes("ses-busy")) {
					res.writeHead(429, { "content-type": "application/json", "retry-after": "30" });
					res.end(JSON.stringify({ code: "RATE_LIMITED" }));
					return;
				}
				res.writeHead(200, {
					"content-type": "application/json",
					"access-control-allow-origin": "https://app.example.test",
					"access-control-allow-credentials": "true",
				});
				res.end(JSON.stringify({ running: true, width: 1280, height: 800 }));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		cpServer.on("upgrade", (req, socket, head) => {
			lastAuthHeader = req.headers.authorization;
			lastPath = req.url;
			wss.handleUpgrade(req, socket, head, (ws) => {
				if (req.url?.includes("ses-drop")) {
					ws.terminate();
					return;
				}
				ws.send(JSON.stringify({ type: "state", owner: "none" }));
				ws.on("message", (msg) => ws.send(msg));
			});
		});
		await new Promise<void>((resolve) => cpServer.listen(0, "127.0.0.1", () => resolve()));
		cpUrl = `http://127.0.0.1:${(cpServer.address() as AddressInfo).port}`;
	});

	afterEach(async () => {
		await new Promise<void>((resolve) => cpServer.close(() => resolve()));
		vi.clearAllMocks();
	});

	it("proxies HTTP stats and WebSocket stream with the cloud bearer token", async () => {
		const proxy = createCloudDesktopProxy(() => "/tmp/unused", async () => cpUrl);
		try {
			const endpoint = await proxy.desktopEndpoint(cpUrl, "org-1", "ses-1");
			expect(endpoint).not.toBeNull();

			const statsRes = await fetch(`${endpoint!.httpUrl}/stats`);
			expect(statsRes.status).toBe(200);
			expect(statsRes.headers.get("access-control-allow-origin")).toBe("*");
			expect(statsRes.headers.get("access-control-allow-credentials")).toBeNull();
			expect(await statsRes.json()).toEqual({ running: true, width: 1280, height: 800 });
			expect(lastAuthHeader).toBe("Bearer cloud-bearer-secret");
			expect(lastPath).toBe("/api/cloud/v1/orgs/org-1/sessions/ses-1/desktop/stats");

			// Disallowed path returns 404.
			const badRes = await fetch(`${endpoint!.httpUrl}/agent`, { method: "POST" });
			expect(badRes.status).toBe(404);

			// WebSocket stream proxies state and messages.
			const ws = new WebSocket(endpoint!.wsUrl);
			const first = await new Promise<string>((resolve, reject) => {
				ws.once("message", (data) => resolve(data.toString()));
				ws.once("error", reject);
			});
			expect(JSON.parse(first)).toEqual({ type: "state", owner: "none" });
			ws.close();
		} finally {
			await proxy.close();
		}
	});

	it("opens a private sign-in window's stream only for a plain sign-in id", async () => {
		const proxy = createCloudDesktopProxy(() => "/tmp/unused", async () => cpUrl);
		try {
			const endpoint = await proxy.desktopEndpoint(cpUrl, "org-1", "ses-1");
			const connect = (id: string) =>
				new Promise<string>((resolve) => {
					const ws = new WebSocket(`${endpoint!.signInWsUrl}${id}`);
					ws.once("message", () => {
						ws.close();
						resolve("open");
					});
					ws.once("error", () => resolve("refused"));
				});

			expect(await connect("in-1")).toBe("open");
			expect(lastPath).toBe("/api/cloud/v1/orgs/org-1/sessions/ses-1/sign-ins/in-1/stream");
			expect(lastAuthHeader).toBe("Bearer cloud-bearer-secret");

			lastPath = undefined;
			expect(await connect("in-1%2F..%2F..%2Fdesktop")).toBe("refused");
			expect(await connect("in-1/open")).toBe("refused");
			expect(await connect("")).toBe("refused");
			expect(lastPath).toBeUndefined();
		} finally {
			await proxy.close();
		}
	});

	it("returns null for unconfigured control plane or missing token", async () => {
		const proxy = createCloudDesktopProxy(() => "/tmp/unused", async () => "https://other.example");
		try {
			expect(await proxy.desktopEndpoint(cpUrl, "org-1", "ses-1")).toBeNull();
		} finally {
			await proxy.close();
		}

		mockToken.mockResolvedValueOnce(null);
		const proxy2 = createCloudDesktopProxy(() => "/tmp/unused", async () => cpUrl);
		try {
			expect(await proxy2.desktopEndpoint(cpUrl, "org-1", "ses-1")).toBeNull();
		} finally {
			await proxy2.close();
		}
	});

	it("stops sending the token to a registered session once the control plane changes", async () => {
		let configured = cpUrl;
		const proxy = createCloudDesktopProxy(() => "/tmp/unused", async () => configured);
		try {
			const endpoint = await proxy.desktopEndpoint(cpUrl, "org-1", "ses-1");
			configured = "https://other.example";

			expect((await fetch(`${endpoint!.httpUrl}/stats`)).status).toBe(502);
			const ws = new WebSocket(endpoint!.wsUrl);
			const outcome = await new Promise<string>((resolve) => {
				ws.once("open", () => resolve("open"));
				ws.once("error", () => resolve("refused"));
			});
			ws.terminate();
			expect(outcome).toBe("refused");
			expect(lastAuthHeader).toBeUndefined();

			configured = cpUrl;
			expect((await fetch(`${endpoint!.httpUrl}/stats`)).status).toBe(200);
		} finally {
			await proxy.close();
		}
	});

	it("aborts stalled finite HTTP requests at the route deadline", async () => {
		const proxy = createCloudDesktopProxy(() => "/tmp/unused", async () => cpUrl, {
			routeTimeoutsMs: { stats: 75 },
		});
		try {
			const endpoint = await proxy.desktopEndpoint(cpUrl, "org-1", "ses-hang");
			expect(endpoint).not.toBeNull();
			const res = await fetch(`${endpoint!.httpUrl}/stats`);
			expect(res.status).toBe(504);
		} finally {
			await proxy.close();
		}
	});

	it("closes a panel socket that sends an oversized message (1009)", async () => {
		const proxy = createCloudDesktopProxy(() => "/tmp/unused", async () => cpUrl);
		try {
			const endpoint = await proxy.desktopEndpoint(cpUrl, "org-1", "ses-1");
			const ws = new WebSocket(endpoint!.wsUrl);
			await new Promise((resolve, reject) => {
				ws.once("message", resolve);
				ws.once("error", reject);
			});
			const closedCode = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
			ws.send(Buffer.alloc((1 << 20) + 1));
			expect(await closedCode).toBe(1009);
		} finally {
			await proxy.close();
		}
	});

	it("handles abnormal upstream WebSocket drops (1006) without throwing", async () => {
		const proxy = createCloudDesktopProxy(() => "/tmp/unused", async () => cpUrl);
		try {
			const endpoint = await proxy.desktopEndpoint(cpUrl, "org-1", "ses-drop");
			expect(endpoint).not.toBeNull();
			const ws = new WebSocket(endpoint!.wsUrl);
			const closedCode = await new Promise<number>((resolve, reject) => {
				ws.once("close", (code) => resolve(code));
				ws.once("error", reject);
			});
			expect([1000, 1005, 1006]).toContain(closedCode);
		} finally {
			await proxy.close();
		}
	});
	it("admits only the renderer's origin when one is configured", async () => {
		const renderer = "app://renderer";
		const proxy = createCloudDesktopProxy(() => "/tmp/unused", async () => cpUrl, { rendererOrigin: renderer });
		try {
			const endpoint = await proxy.desktopEndpoint(cpUrl, "org-1", "ses-1");
			expect(endpoint).not.toBeNull();

			const own = await fetch(`${endpoint!.httpUrl}/stats`, { headers: { origin: renderer } });
			expect(own.status).toBe(200);
			expect(own.headers.get("access-control-allow-origin")).toBe(renderer);

			// An <img> or a navigation from a page in the Browser panel sends no Origin.
			const noOrigin = await fetch(`${endpoint!.httpUrl}/screenshot`);
			expect(noOrigin.status).toBe(403);

			const foreign = await fetch(`${endpoint!.httpUrl}/stats`, { headers: { origin: "https://evil.example" } });
			expect(foreign.status).toBe(403);
			const foreignPreflight = await fetch(`${endpoint!.httpUrl}/start`, { method: "OPTIONS", headers: { origin: "https://evil.example" } });
			expect(foreignPreflight.status).toBe(403);
			const startWithoutOrigin = await fetch(`${endpoint!.httpUrl}/start`, { method: "POST" });
			expect(startWithoutOrigin.status).toBe(403);

			const opens = (origin?: string) =>
				new Promise<boolean>((resolve) => {
					const ws = new WebSocket(endpoint!.wsUrl, origin ? { origin } : {});
					ws.once("open", () => {
						ws.close();
						resolve(true);
					});
					ws.once("error", () => resolve(false));
				});
			expect(await opens(renderer)).toBe(true);
			expect(await opens("https://evil.example")).toBe(false);
			expect(await opens()).toBe(false);
		} finally {
			await proxy.close();
		}
	});
	it("admits the packaged app, whose app://renderer origin URL.origin reports as null", async () => {
		expect(new URL("app://renderer/index.html").origin).toBe("null");
		expect(rendererOriginOf("app://renderer/index.html")).toBe("app://renderer");
		expect(rendererOriginOf("http://localhost:5173/")).toBe("http://localhost:5173");

		const proxy = createCloudDesktopProxy(() => "/tmp/unused", async () => cpUrl, { rendererOrigin: rendererOriginOf("app://renderer/index.html") });
		try {
			const endpoint = await proxy.desktopEndpoint(cpUrl, "org-1", "ses-1");
			const res = await fetch(`${endpoint!.httpUrl}/stats`, { headers: { origin: "app://renderer" } });
			expect(res.status).toBe(200);
			expect(res.headers.get("access-control-allow-origin")).toBe("app://renderer");
			const opened = await new Promise<boolean>((resolve) => {
				const ws = new WebSocket(endpoint!.wsUrl, { origin: "app://renderer" });
				ws.once("open", () => {
					ws.close();
					resolve(true);
				});
				ws.once("error", () => resolve(false));
			});
			expect(opened).toBe(true);
		} finally {
			await proxy.close();
		}
	});

	it("exposes Retry-After to the renderer so a 429 waits as long as Orchestrator Cloud asks", async () => {
		const proxy = createCloudDesktopProxy(() => "/tmp/unused", async () => cpUrl, { rendererOrigin: "app://renderer" });
		try {
			const endpoint = await proxy.desktopEndpoint(cpUrl, "org-1", "ses-busy");
			const res = await fetch(`${endpoint!.httpUrl}/stats`, { headers: { origin: "app://renderer" } });
			expect(res.status).toBe(429);
			expect(res.headers.get("retry-after")).toBe("30");
			expect(res.headers.get("access-control-expose-headers")?.split(",").map((name) => name.trim().toLowerCase())).toContain("retry-after");
		} finally {
			await proxy.close();
		}
	});
});
