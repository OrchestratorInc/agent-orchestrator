import { randomBytes } from "node:crypto";
import { Agent, request, type ClientRequestArgs, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { createSecureServer, type Http2ServerRequest, type Http2ServerResponse } from "node:http2";
import type { AddressInfo } from "node:net";
import { duplexPair, type Duplex } from "node:stream";
import { previewCertificate, trustPreviewCertificate } from "./preview-certificate";

type OpenTunnel = (hostId: string, port: number, host: string) => Promise<Duplex>;

export type RoutedSession = {
	setProxy(config: Electron.ProxyConfig): Promise<void>;
	setCertificateVerifyProc: Electron.Session["setCertificateVerifyProc"];
	webRequest: {
		onBeforeRequest(
			filter: Electron.WebRequestFilter,
			listener: (details: { url: string }, callback: (response: Electron.CallbackResponse) => void) => void,
		): void;
	};
};

const BYPASS_RULES = "*,<-loopback>,169.254.0.0/16,fe80::/10";
const UNSPECIFIED_URLS = ["0.0.0.0", "[::]"].flatMap((host) => ["*", "ws", "wss"].map((scheme) => `${scheme}://${host}/*`));

function unspecifiedResponse(url: string): Electron.CallbackResponse {
	try {
		const parsed = new URL(url);
		if (parsed.hostname !== "0.0.0.0" && parsed.hostname !== "[::]") return {};
		if (parsed.protocol.startsWith("ws")) return { cancel: true };
		parsed.hostname = "localhost";
		return { redirectURL: parsed.href };
	} catch {
		return {};
	}
}

export function join(a: Duplex, b: Duplex): void {
	a.on("error", () => b.destroy());
	b.on("error", () => a.destroy());
	const closeAfter = (from: Duplex, to: Duplex) => from.once("close", () => {
		if (from.readableEnded && !to.writableFinished) to.once("finish", () => to.destroy());
		else to.destroy();
	});
	closeAfter(a, b);
	closeAfter(b, a);
	a.pipe(b);
	b.pipe(a);
}

const CONNECTIONS_PER_PORT = 48;
const IDLE_CONNECTION_MS = 3_000;
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);

class TunnelAgent extends Agent {
	private readonly idle = new WeakMap<Duplex, ReturnType<typeof setTimeout>>();

	constructor(private readonly open: (port: number, host: string) => Promise<Duplex>) {
		super({ keepAlive: true, maxSockets: CONNECTIONS_PER_PORT });
	}

	// Returned before the tunnel opens: the agent counts only connections it already has against its limit.
	override createConnection(options: ClientRequestArgs): Duplex {
		const [connection, far] = duplexPair();
		connection.once("close", () => far.destroy());
		far.once("close", () => connection.destroy());
		this.open(Number(options.port), options.host ?? "localhost").then(
			(tunnel) => {
				if (far.destroyed) tunnel.destroy();
				else join(far, tunnel);
			},
			(error: Error) => connection.destroy(error),
		);
		return connection;
	}

	// Closed before a dev server's own 5 s limit, so no request meets a connection it is closing.
	override keepSocketAlive(stream: Duplex): boolean {
		this.idle.set(stream, setTimeout(() => stream.destroy(), IDLE_CONNECTION_MS));
		return true;
	}

	override reuseSocket(stream: Duplex): void {
		clearTimeout(this.idle.get(stream));
	}
}

function endToEnd(headers: IncomingHttpHeaders): IncomingHttpHeaders {
	const named = new Set(String(headers.connection ?? "").toLowerCase().split(",").map((name) => name.trim()));
	return Object.fromEntries(Object.entries(headers).filter(([name]) => !name.startsWith(":") && !HOP_BY_HOP.has(name) && !named.has(name)));
}

function unreachable(res: Http2ServerResponse, authority: string): void {
	if (res.headersSent) return void res.stream?.destroy();
	res.writeHead(502, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
	res.end(`${authority} on the session's computer did not answer.`);
}

// Run for each request, so one this proxy cannot parse is refused rather than thrown in the main process.
function refusingBadRequests(res: Http2ServerResponse, handle: () => void): void {
	try {
		handle();
	} catch {
		res.writeHead(400);
		res.end();
	}
}

function forward(req: Http2ServerRequest, res: Http2ServerResponse, agent: Agent): void {
	const url = new URL(`http://${req.authority}${req.url}`);
	const upstream = request({
		agent,
		host: url.hostname.replace(/^\[|\]$/g, ""),
		port: url.port || 80,
		method: req.method,
		path: req.url,
		headers: { ...endToEnd(req.headers), host: url.host },
	});
	upstream.on("response", (reply: IncomingMessage) => {
		try {
			res.writeHead(reply.statusCode ?? 502, endToEnd(reply.headers));
		} catch {
			return unreachable(res, req.authority);
		}
		reply.on("error", () => res.stream?.destroy());
		reply.pipe(res);
	});
	upstream.on("error", () => unreachable(res, req.authority));
	res.on("close", () => { if (!res.writableEnded) upstream.destroy(); });
	req.pipe(upstream);
}

// An HTTP/2 proxy, because a browser opens only six connections per address to anything else.
function listenForHost(openTunnel: (port: number, host: string) => Promise<Duplex>): Promise<string> {
	const agent = new TunnelAgent(openTunnel);
	const server = createSecureServer(previewCertificate(), (req, res) => {
		if (req.method !== "CONNECT") refusingBadRequests(res, () => forward(req, res, agent));
	});
	server.on("connect", (req: Http2ServerRequest, res: Http2ServerResponse) => refusingBadRequests(res, () => {
		const target = new URL(`http://${req.authority}`);
		openTunnel(Number(target.port || 80), target.hostname).then((tunnel) => {
			if (res.stream.destroyed) {
				tunnel.destroy();
				return;
			}
			res.writeHead(200);
			join(res.stream, tunnel);
		}, () => unreachable(res, req.authority));
	}));
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			server.on("error", () => undefined);
			resolve(`https://ao-preview-${randomBytes(16).toString("hex")}.localhost:${(server.address() as AddressInfo).port}`);
		});
	});
}

export function createLoopbackTunnels(openTunnel: OpenTunnel) {
	const proxies = new Map<string, Promise<string>>();
	const routed = new WeakMap<RoutedSession, Promise<void>>();

	const proxyFor = (hostId: string): Promise<string> => {
		let proxy = proxies.get(hostId);
		if (!proxy) {
			proxy = listenForHost((port, host) => openTunnel(hostId, port, host));
			proxy.catch(() => proxies.delete(hostId));
			proxies.set(hostId, proxy);
		}
		return proxy;
	};

	return (session: RoutedSession, hostId: string): Promise<void> => {
		let ready = routed.get(session);
		if (!ready) {
			ready = (async () => {
				trustPreviewCertificate(session);
				await session.setProxy({ mode: "fixed_servers", proxyRules: await proxyFor(hostId), proxyBypassRules: BYPASS_RULES });
				session.webRequest.onBeforeRequest({ urls: UNSPECIFIED_URLS }, (details, callback) => callback(unspecifiedResponse(details.url)));
			})();
			ready.catch(() => routed.delete(session));
			routed.set(session, ready);
		}
		return ready;
	};
}
