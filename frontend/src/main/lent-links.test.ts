// @vitest-environment node
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { startLentLinks } from "./lent-links";
import { restrictRemotesToOwnNetwork } from "./remote-request";
import type { RemoteEntry } from "./remotes-store";

type Peer = { ws: WebSocket; query: URLSearchParams; lines: Array<Record<string, unknown>> };

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function daemon(hostId = "h1", accept = () => true, identified: Promise<void> = Promise.resolve(), onEmpty: (peer: Peer) => "ack" | "drop" = () => "ack"): Promise<{ url: string; peers: Peer[]; probes: Array<string | undefined>; stop: () => Promise<void> }> {
	const probes: Array<string | undefined> = [];
	const server = createServer(async (request, response) => {
		probes.push(request.headers.authorization);
		await identified;
		response.setHeader("content-type", "application/json");
		response.end(request.url === "/api/v1/identity" ? JSON.stringify({ hostId, apiVersion: 1 }) : "{}");
	});
	const wss = new WebSocketServer({ server, path: "/api/v1/lend" });
	const peers: Peer[] = [];
	wss.on("connection", (ws, request) => {
		if (!accept()) {
			ws.terminate();
			return;
		}
		const peer: Peer = { ws, query: new URL(request.url ?? "", "http://x").searchParams, lines: [] };
		peers.push(peer);
		let buffer = "";
		ws.on("message", (data) => {
			buffer += data.toString();
			for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
				const line = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
				buffer = buffer.slice(newline + 1);
				peer.lines.push(line);
				if (line.type === "hello") ws.send(`${JSON.stringify({ type: "hello-ok" })}\n`);
				if ((line.type === "hello" || line.type === "rows") && Array.isArray(line.rows) && line.rows.length === 0) {
					if (onEmpty(peer) === "ack") ws.close(4002, "stopped");
					else ws.terminate();
				}
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const stop = () => new Promise<void>((resolve) => {
		for (const client of wss.clients) client.terminate();
		wss.close();
		server.close(() => resolve());
	});
	cleanups.push(stop);
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, peers, probes, stop };
}

function host(url: string, lend: RemoteEntry["lend"]): RemoteEntry {
	return { label: "box", url, password: "aod_x", hostId: "h1", lend };
}

function links(hosts: () => RemoteEntry[], overrides: Partial<Parameters<typeof startLentLinks>[0]> = {}) {
	const deps = {
		hosts,
		connection: (entry: RemoteEntry) => ({ url: entry.url, headers: { authorization: `Bearer ${entry.password}` } }),
		identity: () => ({ hostId: "mac-1", name: "MacBook Pro" }),
		execute: vi.fn(async () => ({ ok: true })),
		computerUse: vi.fn(async () => []),
		moved: vi.fn(),
		state: vi.fn(),
		revoked: vi.fn(),
		...overrides,
	};
	const handle = startLentLinks(deps);
	cleanups.push(() => handle.stop());
	return { handle, deps };
}

function send(peer: Peer, message: unknown) {
	peer.ws.send(`${JSON.stringify(message)}\n`);
}

function result(peer: Peer, requestId: string) {
	return peer.lines.find((line) => line.type === "result" && line.requestId === requestId);
}

describe("lent links", () => {
	it("takeover=1 only on first connect after turn-on", async () => {
		const { url, peers } = await daemon();
		let hosts: RemoteEntry[] = [host(url, { browser: true })];
		let turnedOn = false;
		const { handle } = links(() => hosts, { turnedOn: () => { const was = turnedOn; turnedOn = false; return was; } });
		await vi.waitFor(() => expect(peers).toHaveLength(1));
		expect(peers[0].query.get("takeover")).toBe("0");
		expect(peers[0].query.get("macHostId")).toBe("mac-1");
		expect(peers[0].query.get("macName")).toBe("MacBook Pro");

		hosts = [];
		handle.update();
		hosts = [host(url, { screen: true })];
		turnedOn = true;
		handle.update();
		await vi.waitFor(() => expect(peers).toHaveLength(2));
		expect(peers[1].query.get("takeover")).toBe("1");
		await vi.waitFor(() => expect(peers[1].lines[0]).toMatchObject({ type: "hello", rows: ["screen"] }));

		peers[1].ws.close(1000);
		await vi.waitFor(() => expect(peers).toHaveLength(3));
		expect(peers[2].query.get("takeover")).toBe("0");
	});

	it("restores rows after a sign-out and sign-in without taking over", async () => {
		const { url, peers } = await daemon();
		let hosts: RemoteEntry[] = [host(url, { browser: true })];
		const { handle } = links(() => hosts, { turnedOn: () => false });
		await vi.waitFor(() => expect(peers).toHaveLength(1));
		hosts = [];
		handle.update();
		hosts = [host(url, { browser: true })];
		handle.update();
		await vi.waitFor(() => expect(peers).toHaveLength(2));
		expect(peers[1].query.get("takeover")).toBe("0");
	});

	it("routes browser commands to remote:<host>:<session>", async () => {
		const { url, peers } = await daemon();
		const { deps } = links(() => [host(url, { browser: true, screen: true })]);
		await vi.waitFor(() => expect(peers[0]?.lines[0]).toMatchObject({ type: "hello", rows: ["browser", "screen"] }));
		send(peers[0], { type: "command", requestId: "r1", sessionId: "s/1", action: "snapshot", args: { i: true } });
		await vi.waitFor(() => expect(result(peers[0], "r1")).toMatchObject({ ok: true, result: { ok: true } }));
		expect(deps.execute).toHaveBeenCalledWith("remote:h1:s%2F1", "snapshot", { i: true }, expect.any(AbortSignal));

		send(peers[0], { type: "command", requestId: "r2", sessionId: "s1", action: "__computer-use-call", args: { tool: "click" } });
		await vi.waitFor(() => expect(result(peers[0], "r2")).toMatchObject({ ok: true }));
		expect(deps.computerUse).toHaveBeenCalledWith("call", "h1", { tool: "click" }, expect.any(AbortSignal));
	});

	it("refuses saved-password actions from the other computer", async () => {
		const { url, peers } = await daemon();
		const { deps } = links(() => [host(url, { browser: true })]);
		await vi.waitFor(() => expect(peers[0]?.lines[0]).toMatchObject({ type: "hello" }));
		for (const [requestId, action] of [["r1", "fill-secret"], ["r2", "login"], ["r3", "vault-describe"]]) {
			send(peers[0], { type: "command", requestId, sessionId: "s1", action, args: { itemId: "i1" } });
			await vi.waitFor(() => expect(result(peers[0], requestId)).toMatchObject({ ok: false, error: { code: "LEND_ACTION_REFUSED" } }));
		}
		expect(deps.execute).not.toHaveBeenCalled();
	});

	it("row off fails in-flight steps with LEND_STOPPED", async () => {
		const { url, peers } = await daemon();
		let hosts = [host(url, { browser: true, screen: true })];
		const execute = vi.fn((_session: string, _action: string, _args: Record<string, unknown>, signal: AbortSignal) =>
			new Promise<unknown>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))));
		const { handle } = links(() => hosts, { execute });
		await vi.waitFor(() => expect(peers[0]?.lines[0]).toMatchObject({ type: "hello" }));
		send(peers[0], { type: "command", requestId: "r1", sessionId: "s1", action: "click", args: {} });
		await vi.waitFor(() => expect(execute).toHaveBeenCalled());

		hosts = [host(url, { screen: true })];
		handle.update();
		const stopped = { code: "LEND_STOPPED", message: "MacBook Pro stopped sharing its browser with this computer." };
		await vi.waitFor(() => expect(result(peers[0], "r1")).toMatchObject({ ok: false, error: stopped }));
		await vi.waitFor(() => expect(peers[0].lines).toContainEqual({ type: "rows", rows: ["screen"] }));
		send(peers[0], { type: "command", requestId: "r2", sessionId: "s1", action: "click", args: {} });
		await vi.waitFor(() => expect(result(peers[0], "r2")).toMatchObject({ ok: false, error: stopped }));
	});

	it("moved close turns rows off and stops redialing", async () => {
		const { url, peers } = await daemon();
		const { deps } = links(() => [host(url, { browser: true })]);
		await vi.waitFor(() => expect(peers).toHaveLength(1));
		peers[0].ws.close(4001, "moved:Studio Mac");
		await vi.waitFor(() => expect(deps.moved).toHaveBeenCalledWith("h1", { name: "Studio Mac", at: expect.any(String) }));
		await new Promise((resolve) => setTimeout(resolve, 600));
		expect(peers).toHaveLength(1);
	});

	it("keeps a turn-on takeover until a dial is accepted", async () => {
		let up = false;
		const { url, peers } = await daemon("h1", () => up);
		let hosts: RemoteEntry[] = [];
		let turnedOn = false;
		const { handle, deps } = links(() => hosts, { turnedOn: () => { const was = turnedOn; turnedOn = false; return was; } });
		hosts = [host(url, { browser: true })];
		turnedOn = true;
		handle.update();
		handle.update();
		await vi.waitFor(() => expect(deps.state).toHaveBeenCalledWith("h1", "unreachable"));
		up = true;
		await vi.waitFor(() => expect(peers).toHaveLength(1), { timeout: 5_000 });
		expect(peers[0].query.get("takeover")).toBe("1");
	});

	it("moves the link when the host's address changes", async () => {
		const first = await daemon();
		const second = await daemon();
		let hosts = [host(first.url, { browser: true })];
		const { handle } = links(() => hosts);
		await vi.waitFor(() => expect(first.peers[0]?.lines[0]).toMatchObject({ type: "hello" }));
		hosts = [host(second.url, { browser: true })];
		handle.update();
		await vi.waitFor(() => expect(second.peers[0]?.lines[0]).toMatchObject({ type: "hello", rows: ["browser"] }));
		await vi.waitFor(() => expect(first.peers[0].ws.readyState).toBe(first.peers[0].ws.CLOSED));
	});

	it("delivers the last row's turn-off once an unreachable host is back", async () => {
		let up = false;
		const { url, peers } = await daemon("h1", () => up);
		let hosts = [host(url, { browser: true })];
		const { handle, deps } = links(() => hosts);
		await vi.waitFor(() => expect(deps.state).toHaveBeenCalledWith("h1", "unreachable"));
		hosts = [];
		handle.update();
		up = true;
		await vi.waitFor(() => expect(peers[0]?.lines[0]).toMatchObject({ type: "hello", rows: [] }), { timeout: 5_000 });
		expect(peers[0].query.get("takeover")).toBe("0");
		await new Promise((resolve) => setTimeout(resolve, 600));
		expect(peers).toHaveLength(1);
	});

	it("delivers a last-row turn-off made while the hello waits on the identity check", async () => {
		let identify = () => undefined as void;
		const { url, peers } = await daemon("h1", () => true, new Promise<void>((resolve) => { identify = resolve; }));
		let hosts = [host(url, { browser: true })];
		const { handle, deps } = links(() => hosts);
		hosts = [host(url, { pendingOff: true })];
		handle.update();
		identify();
		await vi.waitFor(() => expect(peers[0]?.lines).toContainEqual({ type: "rows", rows: [] }), { timeout: 5_000 });
		await vi.waitFor(() => expect(deps.revoked).toHaveBeenCalledWith("h1"));
	});

	it("keeps the turn-off until the host acknowledges it, redialing if the connection drops first", async () => {
		let answers = 0;
		const { url, peers } = await daemon("h1", () => true, Promise.resolve(), () => (++answers === 1 ? "drop" : "ack"));
		let hosts = [host(url, { browser: true })];
		const connectionsAtRevoke: number[] = [];
		const { handle } = links(() => hosts, { revoked: vi.fn(() => void connectionsAtRevoke.push(peers.length)) });
		await vi.waitFor(() => expect(peers[0]?.lines[0]).toMatchObject({ type: "hello", rows: ["browser"] }));
		hosts = [host(url, { pendingOff: true })];
		handle.update();
		await vi.waitFor(() => expect(connectionsAtRevoke).toEqual([2]), { timeout: 5_000 });
		expect(peers[1].lines[0]).toMatchObject({ type: "hello", rows: [] });
	});

	it("delivers a saved turn-off after a restart", async () => {
		const { url, peers } = await daemon();
		const { deps } = links(() => [host(url, { pendingOff: true })]);
		await vi.waitFor(() => expect(peers[0]?.lines[0]).toMatchObject({ type: "hello", rows: [] }));
		expect(peers[0].query.get("takeover")).toBe("0");
		await vi.waitFor(() => expect(deps.revoked).toHaveBeenCalledWith("h1"));
	});

	it("takes over for a row the user turned on before the first update", async () => {
		const { url, peers } = await daemon();
		links(() => [host(url, { browser: true })], { turnedOn: (hostId: string) => hostId === "h1" });
		await vi.waitFor(() => expect(peers).toHaveLength(1));
		expect(peers[0].query.get("takeover")).toBe("1");
	});

	it("sends no credential to a computer that answers with another host ID", async () => {
		const { url, peers, probes } = await daemon("someone-else");
		const { deps } = links(() => [host(url, { browser: true })]);
		await vi.waitFor(() => expect(deps.state).toHaveBeenCalledWith("h1", "unreachable"));
		expect(peers).toHaveLength(0);
		expect(probes.length).toBeGreaterThan(0);
		expect(probes.every((authorization) => authorization === undefined)).toBe(true);
	});

	it("lends to a host saved without a scheme", async () => {
		const { url, peers } = await daemon();
		links(() => [host(url.replace("http://", ""), { browser: true })]);
		await vi.waitFor(() => expect(peers[0]?.lines[0]).toMatchObject({ type: "hello", rows: ["browser"] }));
	});

	it("keeps lending to the other hosts when Local only refuses one", async () => {
		restrictRemotesToOwnNetwork(true);
		cleanups.push(() => restrictRemotesToOwnNetwork(false));
		const { url, peers } = await daemon();
		const { deps } = links(() => [{ ...host("http://192.0.2.1:3011", { browser: true }), hostId: "refused" }, host(url, { browser: true })]);
		await vi.waitFor(() => expect(peers).toHaveLength(1));
		await vi.waitFor(() => expect(deps.state).toHaveBeenCalledWith("refused", "unreachable"));
	});

	it("state reports connected and unreachable", async () => {
		const { url, stop } = await daemon();
		const { deps } = links(() => [host(url, { browser: true })]);
		await vi.waitFor(() => expect(deps.state).toHaveBeenLastCalledWith("h1", "connected"));
		await stop();
		await vi.waitFor(() => expect(deps.state).toHaveBeenLastCalledWith("h1", "unreachable"), { timeout: 5_000 });
	});
});
