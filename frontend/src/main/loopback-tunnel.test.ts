// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import * as http from "node:http";
import * as http2 from "node:http2";
import * as net from "node:net";
import { Duplex } from "node:stream";
import { createLoopbackTunnels, join, type RoutedSession } from "./loopback-tunnel";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const done of cleanup.splice(0)) done();
});

async function echoServer(): Promise<number> {
	const server = net.createServer((socket) => {
		socket.on("error", () => undefined);
		socket.pipe(socket);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanup.push(() => server.close());
	return (server.address() as net.AddressInfo).port;
}

function connect(port: number): Promise<net.Socket> {
	return new Promise((resolve, reject) => {
		const socket = net.connect(port, "127.0.0.1", () => resolve(socket));
		socket.once("error", reject);
		cleanup.push(() => socket.destroy());
	});
}

async function webServer(reply: http.RequestListener): Promise<{ port: number; connections: () => number }> {
	let connections = 0;
	const server = http.createServer(reply);
	server.on("connection", () => { connections++; });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanup.push(() => { server.closeAllConnections(); server.close(); });
	return { port: (server.address() as net.AddressInfo).port, connections: () => connections };
}

function browser(proxyRules: string | undefined): http2.ClientHttp2Session {
	const port = /^https:\/\/ao-preview-[0-9a-f]{32}\.localhost:(\d+)$/.exec(proxyRules ?? "")?.[1];
	const client = http2.connect(`https://127.0.0.1:${port}`, { rejectUnauthorized: false });
	client.on("error", () => undefined);
	cleanup.push(() => client.destroy());
	return client;
}

async function ask(client: http2.ClientHttp2Session, headers: http2.OutgoingHttpHeaders, body = ""): Promise<{ headers: http2.IncomingHttpHeaders; body: string }> {
	const stream = client.request({ ":scheme": "http", ...headers });
	if (body) stream.end(body);
	const [received] = (await once(stream, "response")) as [http2.IncomingHttpHeaders];
	const chunks: Buffer[] = [];
	for await (const chunk of stream) chunks.push(chunk as Buffer);
	return { headers: received, body: Buffer.concat(chunks).toString() };
}

type Host = { ports: Record<number, number> };

function hosts(table: Record<string, Host>) {
	return async (hostId: string, port: number) => {
		const target = table[hostId]?.ports[port];
		if (!target) throw new Error("nothing listening");
		return connect(target);
	};
}

function fakeSession() {
	const state: { proxy?: Electron.ProxyConfig; routed: number; failProxy?: boolean; urls?: string[]; respond?: (url: string) => Promise<Electron.CallbackResponse> } = { routed: 0 };
	const session: RoutedSession = {
		setCertificateVerifyProc: () => undefined,
		setProxy: async (config) => {
			if (state.failProxy) throw new Error("proxy refused");
			state.proxy = config;
			state.routed++;
		},
		webRequest: {
			onBeforeRequest: (filter, listener) => {
				state.urls = filter.urls;
				state.respond = (url) => new Promise((resolve) => listener({ url }, resolve));
			},
		},
	};
	return { session, state };
}

describe("loopback tunnels", () => {
	it("routes a remote session's loopback names through the host and nothing else", async () => {
		const echo = await echoServer();
		const app = await webServer((req, res) => {
			res.setHeader("set-cookie", ["a=1", "b=2"]);
			res.setHeader("keep-alive", "timeout=5");
			req.pipe(res.writeHead(201, { "x-seen": `${req.method} ${req.url} ${req.headers.host} ${req.headers.cookie}` }));
		});
		const route = createLoopbackTunnels(hosts({ h_box: { ports: { 5173: app.port, 4000: echo } } }));
		const { session, state } = fakeSession();
		await route(session, "h_box");
		await route(session, "h_box");
		expect(state.routed).toBe(1);
		expect(state.proxy?.proxyBypassRules).toBe("*,<-loopback>,169.254.0.0/16,fe80::/10");
		const client = browser(state.proxy?.proxyRules);

		const posted = await ask(client, { ":method": "POST", ":authority": "localhost:5173", ":path": "/api?q=1", cookie: "s=1" }, "hello");
		expect(posted).toMatchObject({ body: "hello", headers: { ":status": 201, "x-seen": "POST /api?q=1 localhost:5173 s=1", "set-cookie": ["a=1", "b=2"] } });
		expect((await ask(client, { ":method": "GET", ":authority": "localhost:5174", ":path": "/" })).headers[":status"]).toBe(502);

		for (const malformed of [{ ":method": "GET", ":scheme": "http", ":authority": "localhost:bad", ":path": "/" }, { ":method": "CONNECT", ":authority": "localhost:bad" }]) {
			const stream = client.request(malformed);
			const [received] = (await once(stream, "response")) as [http2.IncomingHttpHeaders];
			expect(received[":status"]).toBe(400);
			stream.destroy();
		}

		const socket = client.request({ ":method": "CONNECT", ":authority": "localhost:4000" });
		socket.write("ping");
		expect(String((await once(socket, "data"))[0])).toBe("ping");
		socket.destroy();

		expect(await state.respond?.("http://0.0.0.0:5173/a?b#c")).toEqual({ redirectURL: "http://localhost:5173/a?b#c" });
		expect(await state.respond?.("http://[::]:5173/")).toEqual({ redirectURL: "http://localhost:5173/" });
		expect(await state.respond?.("http://localhost:5173/")).toEqual({});
		expect(state.urls).toEqual(expect.arrayContaining(["ws://0.0.0.0/*", "wss://[::]/*"]));
		expect(await state.respond?.("ws://0.0.0.0:5173/hmr")).toEqual({ cancel: true });
	});

	it("loads many files at once over few connections to the host, and reuses them", async () => {
		const app = await webServer((_req, res) => void setTimeout(() => res.end("ok"), 5));
		const route = createLoopbackTunnels(hosts({ h_box: { ports: { 5173: app.port } } }));
		const { session, state } = fakeSession();
		await route(session, "h_box");
		const client = browser(state.proxy?.proxyRules);
		const load = () => Promise.all(Array.from({ length: 300 }, (_, i) => ask(client, { ":method": "GET", ":authority": "localhost:5173", ":path": `/${i}` })));
		expect((await load()).every(({ body }) => body === "ok")).toBe(true);
		await load();
		expect(app.connections()).toBe(48);
	});

	it("closes a tunnel that opens after its request was cancelled", async () => {
		const tunnel = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
		let opened!: (stream: Duplex) => void;
		let asked!: () => void;
		const waiting = new Promise<void>((resolve) => { asked = resolve; });
		const route = createLoopbackTunnels(() => { asked(); return new Promise((resolve) => { opened = resolve; }); });
		const { session, state } = fakeSession();
		await route(session, "h_box");
		const client = browser(state.proxy?.proxyRules);
		const request = client.request({ ":method": "GET", ":scheme": "http", ":authority": "localhost:5173", ":path": "/" });
		request.on("error", () => undefined);
		await waiting;
		request.close(http2.constants.NGHTTP2_CANCEL);
		await once(request, "close");
		await new Promise((resolve) => setTimeout(resolve, 50));
		opened(tunnel);
		await vi.waitFor(() => expect(tunnel.destroyed).toBe(true));
	});

	it("tries again on the next tab when a partition could not be routed", async () => {
		const route = createLoopbackTunnels(hosts({ h_box: { ports: {} } }));
		const { session, state } = fakeSession();
		state.failProxy = true;
		await expect(route(session, "h_box")).rejects.toThrow("proxy refused");
		state.failProxy = false;
		await route(session, "h_box");
		expect(state.proxy?.proxyRules).toMatch(/^https:/);
	});
});

describe("join", () => {
	it("lets a slow client finish the reply when the host's server closes the connection", async () => {
		const delivered: Buffer[] = [];
		const client = new Duplex({ read() {}, write(chunk: Buffer, _encoding, done) { setTimeout(() => { delivered.push(chunk); done(); }, 1); } });
		const tunnel = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
		tunnel.once("end", () => tunnel.destroy());
		const closed = new Promise((resolve) => client.once("close", resolve));
		join(client, tunnel);
		for (let i = 0; i < 8; i++) tunnel.push(Buffer.alloc(1024, i));
		tunnel.push(null);
		await closed;
		expect(Buffer.concat(delivered).length).toBe(8 * 1024);
	});

	it("still drops the other side at once when one side fails", async () => {
		const client = new Duplex({ read() {}, write(_chunk, _encoding, done) { setTimeout(done, 1_000); } });
		const tunnel = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
		join(client, tunnel);
		tunnel.push(Buffer.alloc(1024));
		const closed = new Promise((resolve) => client.once("close", resolve));
		tunnel.destroy(new Error("tunnel lost"));
		await closed;
		expect(client.destroyed).toBe(true);
	});
});
