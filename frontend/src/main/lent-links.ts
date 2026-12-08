import { AoError } from "../../../packages/shared/telemetry/ao-error";
import { Duplex, PassThrough } from "node:stream";
import { WebSocket } from "ws";
import { remoteBrowserSessionId } from "./browser-host/utils";
import { connectBrowserRuntime, type BrowserRuntimeCommand, type BrowserRuntimeLinkHandle } from "./browser-runtime-link";
import { webSocketTunnelStream } from "./remote-proxy";
import { readRemoteIdentity } from "./remote-request";
import type { RemoteEntry } from "./remotes-store";

type Kind = "browser" | "screen";

export type LentLinkDeps = {
	hosts(): RemoteEntry[];
	connection(host: RemoteEntry): { url: string; headers: Record<string, string> };
	identity(): { hostId: string; name: string };
	execute(sessionId: string, action: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
	computerUse(path: "tools" | "call", hostId: string, body: unknown, signal: AbortSignal): Promise<unknown>;
	moved(hostId: string, to: { name: string; at: string }): void;
	state(hostId: string, state: "connected" | "unreachable"): void;
};

type Link = {
	hostId: string;
	host: RemoteEntry;
	rows: Kind[];
	takeover: boolean;
	moved: boolean;
	handle?: BrowserRuntimeLinkHandle;
	inflight: Map<Kind, Set<AbortController>>;
};

const KINDS: Kind[] = ["browser", "screen"];
const CREDENTIAL_ACTIONS = new Set(["fill-secret", "login", "vault-describe"]);
const MOVED = 4001;

const rowsOf = (host: RemoteEntry): Kind[] => KINDS.filter((kind) => host.lend?.[kind]);
const kindOf = (action: string): Kind => (action.startsWith("__computer-use-") ? "screen" : "browser");

export function startLentLinks(deps: LentLinkDeps): { update(): void; stop(): void } {
	const links = new Map<string, Link>();

	const stopped = (kind: Kind) => {
		const message = `${deps.identity().name} stopped sharing its ${kind} with this computer.`;
		return new AoError("LEND_STOPPED", message);
	};

	const abortKind = (link: Link, kind: Kind) => {
		for (const controller of link.inflight.get(kind) ?? []) controller.abort(stopped(kind));
		link.inflight.delete(kind);
	};

	const close = (link: Link) => {
		for (const kind of KINDS) abortKind(link, kind);
		const handle = link.handle;
		link.handle = undefined;
		if (handle) void handle.sendRows([]).finally(() => handle.dispose());
	};

	const run = (link: Link, kind: Kind, command: BrowserRuntimeCommand, signal: AbortSignal) => {
		if (kind === "browser") {
			return deps.execute(remoteBrowserSessionId(link.hostId, command.sessionId), command.action, command.args ?? {}, signal);
		}
		return command.action === "__computer-use-tools"
			? deps.computerUse("tools", link.hostId, undefined, signal)
			: deps.computerUse("call", link.hostId, command.args ?? {}, signal);
	};

	const execute = async (link: Link, command: BrowserRuntimeCommand, signal: AbortSignal) => {
		const kind = kindOf(command.action);
		if (!link.rows.includes(kind)) throw stopped(kind);
		if (CREDENTIAL_ACTIONS.has(command.action)) {
			throw new AoError("LEND_ACTION_REFUSED", `${command.action} can't run while ${deps.identity().name} lends its browser.`);
		}
		const local = new AbortController();
		const forward = () => local.abort(signal.reason);
		signal.addEventListener("abort", forward, { once: true });
		const running = link.inflight.get(kind) ?? new Set<AbortController>();
		link.inflight.set(kind, running);
		running.add(local);
		const aborted = new Promise<never>((_resolve, reject) => {
			local.signal.addEventListener("abort", () => reject(local.signal.reason), { once: true });
		});
		try {
			return await Promise.race([run(link, kind, command, local.signal), aborted]);
		} finally {
			running.delete(local);
			signal.removeEventListener("abort", forward);
		}
	};

	const dial = (link: Link) => {
		const { url, headers } = deps.connection(link.host);
		const me = deps.identity();
		const target = new URL(`${url.replace(/\/$/, "")}/api/v1/lend`);
		target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
		target.searchParams.set("macHostId", me.hostId);
		target.searchParams.set("macName", me.name);
		target.searchParams.set("takeover", link.takeover ? "1" : "0");
		link.takeover = false;
		const toHost = new PassThrough();
		const fromHost = new PassThrough();
		const stream = Duplex.from({ readable: fromHost, writable: toHost });
		readRemoteIdentity(link.host).then((actual) => {
			if (actual !== link.hostId) throw new Error("remote host identity changed");
			if (stream.destroyed) return;
			const socket = new WebSocket(target, { headers, perMessageDeflate: false, handshakeTimeout: 10_000 });
			socket.once("close", (code: number, reason: Buffer) => {
				const text = reason.toString();
				if (code !== MOVED || !text.startsWith("moved:") || links.get(link.hostId) !== link) return;
				link.moved = true;
				link.rows = [];
				for (const kind of KINDS) abortKind(link, kind);
				link.handle?.dispose();
				link.handle = undefined;
				deps.moved(link.hostId, { name: text.slice("moved:".length), at: new Date().toISOString() });
			});
			const tunnel = webSocketTunnelStream(socket);
			toHost.pipe(tunnel).pipe(fromHost);
			tunnel.once("close", () => stream.destroy());
			stream.once("close", () => tunnel.destroy());
		}).catch((error: Error) => stream.destroy(error));
		return stream;
	};

	const start = (host: RemoteEntry & { hostId: string }, rows: Kind[], takeover: boolean) => {
		const link: Link = { hostId: host.hostId, host, rows, takeover, moved: false, inflight: new Map() };
		links.set(link.hostId, link);
		link.handle = connectBrowserRuntime("", {
			dial: () => dial(link),
			rows: () => link.rows,
			execute: (command, signal) => execute(link, command, signal),
			onStateChange: (state) => {
				if (links.get(link.hostId) !== link || link.moved) return;
				if (state.connected) deps.state(link.hostId, "connected");
				else if (!state.connecting) deps.state(link.hostId, "unreachable");
			},
		});
	};

	let initialized = false;
	const update = () => {
		const seen = new Set<string>();
		for (const host of deps.hosts()) {
			const rows = rowsOf(host);
			if (!host.hostId || rows.length === 0) continue;
			seen.add(host.hostId);
			const link = links.get(host.hostId);
			if (!link) {
				start({ ...host, hostId: host.hostId }, rows, initialized);
				continue;
			}
			if (link.moved) continue;
			link.host = host;
			if (rows.join() === link.rows.join()) continue;
			for (const kind of link.rows) if (!rows.includes(kind)) abortKind(link, kind);
			link.rows = rows;
			void link.handle?.sendRows(rows);
		}
		for (const [hostId, link] of links) {
			if (seen.has(hostId)) continue;
			links.delete(hostId);
			close(link);
		}
		initialized = true;
	};

	update();
	return {
		update,
		stop() {
			for (const link of links.values()) close(link);
			links.clear();
		},
	};
}
