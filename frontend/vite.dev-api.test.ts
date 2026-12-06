// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, preview } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { devApiProxy } from "./vite.dev-api";

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

function portOf(server: { address(): AddressInfo | string | null } | null | undefined): number {
	return (server?.address() as AddressInfo).port;
}

// Vite reads `port: 0` as unset and falls back to its default port, so each
// server gets its own free port instead. Sharing one let fetch reuse the
// previous server's kept-alive socket and fail with ECONNRESET.
async function freePort(): Promise<number> {
	const probe = createNetServer();
	await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
	const port = portOf(probe);
	await new Promise((resolve) => probe.close(resolve));
	return port;
}

// A stand-in daemon on an ephemeral port. The real daemon's 3001 is never used.
async function fakeDaemon() {
	const hits: string[] = [];
	const server: Server = createHttpServer((req, res) => {
		hits.push(`${req.method} ${req.url}`);
		res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => new Promise((resolve) => server.close(resolve)));
	return { hits, url: `http://127.0.0.1:${portOf(server)}` };
}

function scratchRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "ao-dev-api-"));
	writeFileSync(join(root, "index.html"), "<!doctype html><title>renderer</title>");
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

async function devServer(env: NodeJS.ProcessEnv, mode = "development"): Promise<string> {
	const devApi = devApiProxy(env);
	const server = await createServer({
		configFile: false,
		mode,
		root: scratchRoot(),
		logLevel: "silent",
		optimizeDeps: { noDiscovery: true, include: [] },
		server: { host: "127.0.0.1", port: await freePort(), strictPort: true, hmr: false, proxy: devApi.proxy },
		plugins: devApi.plugins,
	});
	await server.listen();
	cleanups.push(() => server.close());
	return `http://127.0.0.1:${portOf(server.httpServer)}`;
}

function upgrade(url: string): Promise<string> {
	return new Promise((resolve) => {
		const req = request(url, {
			headers: {
				Connection: "Upgrade",
				Upgrade: "websocket",
				"Sec-WebSocket-Version": "13",
				"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
			},
			timeout: 5_000,
		});
		req.on("upgrade", (_res, socket) => {
			socket.destroy();
			resolve("upgraded");
		});
		req.on("response", (res) => {
			res.resume();
			resolve(`http ${res.statusCode}`);
		});
		req.on("timeout", () => {
			req.destroy();
			resolve("hung");
		});
		req.on("error", () => resolve("dropped"));
		req.end();
	});
}

describe("renderer dev server /api and /mux", () => {
	it("forwards only to the daemon AO_DEV_API_TARGET names", async () => {
		const daemon = await fakeDaemon();
		const base = await devServer({ AO_DEV_API_TARGET: daemon.url });

		const res = await fetch(`${base}/api/v1/settings`);

		expect(res.status).toBe(200);
		expect(daemon.hits).toEqual(["GET /api/v1/settings"]);
	});

	it.each([undefined, "", "  "])("has no daemon to forward to when AO_DEV_API_TARGET is %j", (value) => {
		const { proxy, plugins } = devApiProxy(value === undefined ? {} : { AO_DEV_API_TARGET: value });

		expect(proxy).toEqual({});
		expect(plugins.map((plugin) => plugin.name)).toEqual(["ao-dev-api-without-target"]);
	});

	it("answers API requests itself with the empty 502 of an unreachable target", async () => {
		const base = await devServer({});

		for (const path of ["/api/v1/agents/readiness", "/api/v1/projects/ao-demo", "/mux/terminals/t1"]) {
			const res = await fetch(`${base}${path}`);
			expect(res.status).toBe(502);
			expect(await res.text()).toBe("");
		}
		expect((await fetch(`${base}/`)).status).toBe(200);
	});

	// `dev:web -- --mode test` must not fall through to the SPA's index.html.
	it("still answers 502 when Vite runs in test mode", async () => {
		const base = await devServer({}, "test");

		const res = await fetch(`${base}/api/v1/settings`, { headers: { Accept: "*/*" } });
		expect(res.status).toBe(502);
		expect(await res.text()).toBe("");
	});

	it("drops terminal websocket upgrades instead of leaving them open", async () => {
		const base = await devServer({});

		expect(await upgrade(`${base}/mux/terminals/t1`)).toBe("dropped");
	});

	it("does the same in the preview server", async () => {
		const devApi = devApiProxy({});
		const root = scratchRoot();
		const server = await preview({
			configFile: false,
			mode: "production",
			root,
			logLevel: "silent",
			build: { outDir: root },
			preview: { host: "127.0.0.1", port: await freePort(), strictPort: true, proxy: devApi.proxy },
			plugins: devApi.plugins,
		});
		cleanups.push(() => server.close());
		const base = `http://127.0.0.1:${portOf(server.httpServer)}`;

		expect((await fetch(`${base}/api/v1/settings`)).status).toBe(502);
		expect(await upgrade(`${base}/mux/terminals/t1`)).toBe("dropped");
	});
});
