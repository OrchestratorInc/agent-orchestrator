import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Connect, Logger, Plugin, ProxyOptions } from "vite";

// The renderer's dev and preview servers (dev:web, the Playwright e2e suite,
// `npm run dev` before the renderer learns its daemon's port, and the perf
// preview) send /api and /mux to a daemon only when AO_DEV_API_TARGET names
// one. They used to default to http://127.0.0.1:3001, the installed app's
// daemon, so fixture-driven renderers and tooling beside them reached the
// user's real data (#9600). Without a target these paths now answer exactly
// what an unreachable proxy target does (Vite's empty 502, a dropped
// websocket), which is what CI, with no daemon on 3001, always saw.
const DEV_API_PREFIXES = ["/api", "/mux"];

export function devApiProxy(env: NodeJS.ProcessEnv = process.env): { proxy: Record<string, ProxyOptions>; plugins: Plugin[] } {
	const target = env.AO_DEV_API_TARGET?.trim();
	if (!target) return { proxy: {}, plugins: [refuseDevApiWithoutTarget] };
	return {
		proxy: {
			"/api": { target, changeOrigin: false },
			"/mux": { target, changeOrigin: false, ws: true },
		},
		plugins: [],
	};
}

// Same prefix match Vite applies to a proxy context, so these are the paths the
// proxy used to claim.
function isDevApiPath(url: string | undefined): boolean {
	return DEV_API_PREFIXES.some((prefix) => url?.startsWith(prefix));
}

type RendererServer = {
	middlewares: Connect.Server;
	httpServer: { on(event: "upgrade", listener: (req: IncomingMessage, socket: Duplex) => void): unknown } | null;
	config: { logger: Logger };
};

function refuse(server: RendererServer) {
	// Vitest loads this config too and serves no renderer, so the warning would
	// only be noise in every test run.
	if (!process.env.VITEST) {
		server.config.logger.warn(
			"AO_DEV_API_TARGET is not set: /api and /mux answer 502 instead of reaching a daemon. " +
				"Set AO_DEV_API_TARGET=http://127.0.0.1:<port> to use one.",
		);
	}
	server.middlewares.use((req, res, next) => {
		if (!isDevApiPath(req.url)) return next();
		res.writeHead(502, { "Content-Type": "text/plain" }).end();
	});
	server.httpServer?.on("upgrade", (req, socket) => {
		if (isDevApiPath(req.url)) socket.destroy();
	});
}

const refuseDevApiWithoutTarget: Plugin = {
	name: "ao-dev-api-without-target",
	configureServer: refuse,
	configurePreviewServer: refuse,
};
