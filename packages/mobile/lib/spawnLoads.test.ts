import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetCloudAccountCaches } from "./cloud/accountCaches";
import { CLOUD_HOST_ID } from "./cloud/mapping";
import { useSpawnModelLists } from "./useSpawnModelLists";

import type { AgentModelInfo } from "./api";
import type { ServerConfig } from "./config";
import { createAgentModelCache, nextConnectionEpoch, provenSpawnConfig, type ConnectionEpoch } from "./spawnLoads";

const local = vi.hoisted(() => vi.fn());
vi.mock("./api", () => ({ getAgentModels: local }));
vi.mock("react-native", () => ({ AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) } }));

const lan: ServerConfig = { host: "192.168.1.20", httpPort: "3011", muxPort: "", password: "pw", hostId: "host-a", endpointKind: "lan" };
const models = (...ids: string[]) => ids.map((id) => ({ id, label: id }) as AgentModelInfo);

describe("nextConnectionEpoch", () => {
	const start: ConnectionEpoch = { last: null, epoch: 0 };

	it("stays put through an app switch that brings the same connection back", () => {
		let state = nextConnectionEpoch(start, lan);
		state = nextConnectionEpoch(state, null); // backgrounded: the connection is dropped on purpose
		state = nextConnectionEpoch(state, { ...lan }); // verified again: a fresh object, same endpoint and credential
		expect(state.epoch).toBe(0);
	});

	it("moves on when an upgrade race replaces the connection with another endpoint", () => {
		const tunnel: ServerConfig = { ...lan, host: "abc.trycloudflare.com", httpPort: "443", secure: true, endpointKind: "tunnel" };
		const state = nextConnectionEpoch(nextConnectionEpoch(start, tunnel), lan);
		expect(state.epoch).toBe(1);
		expect(state.last).toBe(lan);
	});

	it("moves on for a new credential, and for a return on another address after a gap", () => {
		const paired = nextConnectionEpoch(start, lan);
		expect(nextConnectionEpoch(paired, { ...lan, password: "rotated" }).epoch).toBe(1);
		const away = nextConnectionEpoch(paired, null);
		expect(nextConnectionEpoch(away, { ...lan, host: "100.64.0.9", endpointKind: "tailscale" }).epoch).toBe(1);
	});
});

describe("createAgentModelCache", () => {
	it("asks again only for an agent whose list failed", () => {
		const cache = createAgentModelCache();
		expect(cache.missing("m1", ["claude-code", "codex"])).toEqual(["claude-code", "codex"]);
		cache.record("m1", "claude-code", models("opus"));
		// codex failed: nothing recorded for it.
		expect(cache.lists(["claude-code", "codex"])).toEqual({ "claude-code": models("opus"), codex: [] });
		// The next load (a reconnect, a reload) asks for codex alone.
		expect(cache.missing("m1", ["claude-code", "codex"])).toEqual(["codex"]);
		cache.record("m1", "codex", models("gpt-5"));
		expect(cache.missing("m1", ["claude-code", "codex"])).toEqual([]);
		expect(cache.lists(["claude-code", "codex"]).codex).toEqual(models("gpt-5"));
	});

	it("keeps the same lists object until a list changes", () => {
		const cache = createAgentModelCache();
		cache.missing("m1", ["a"]);
		cache.record("m1", "a", models("x"));
		const first = cache.lists(["a"]);
		expect(cache.lists(["a"])).toBe(first);
		cache.record("m1", "a", models("y"));
		expect(cache.lists(["a"])).not.toBe(first);
	});

	it("forgets another scope's lists and ignores a late answer for one", () => {
		const cache = createAgentModelCache();
		cache.missing("machine-a", ["a"]);
		cache.record("machine-a", "a", models("x"));
		expect(cache.missing("machine-b", ["a"])).toEqual(["a"]);
		cache.record("machine-a", "a", models("late"));
		expect(cache.lists(["a"])).toEqual({ a: [] });
	});
});

// New task can now pick a machine before it has answered, so its own requests
// must not go out on a credential no poll has accepted yet: one revoked while
// the phone was away would add New task's failed requests to the poll's and
// arm the machine's lockout before the person can scan a new code.
describe("provenSpawnConfig", () => {
	it("holds New task's requests until the machine answers a poll on that connection", () => {
		const resumed = { ...lan };
		expect(provenSpawnConfig(null, resumed, "closed")).toBeNull();
		expect(provenSpawnConfig(null, resumed, "connecting")).toBeNull();
		expect(provenSpawnConfig(null, resumed, "open")).toBe(resumed);
	});

	it("keeps a connection that answered through a failed poll, but not one that replaced it", () => {
		expect(provenSpawnConfig(lan, lan, "closed")).toBe(lan);
		const upgraded: ServerConfig = { ...lan, host: "abc.trycloudflare.com", httpPort: "443", secure: true, endpointKind: "tunnel" };
		expect(provenSpawnConfig(lan, upgraded, "connecting")).toBeNull();
		expect(provenSpawnConfig(lan, null, "closed")).toBeNull();
	});
});

describe("New task model lists", () => {
	let renderer: ReactTestRenderer;
	let lists: Record<string, AgentModelInfo[]>;
	const client = { listAgentModels: vi.fn() };
	const catalogGeneration = { current: 0 };
	function Probe({ host, connected = true }: { host: string; connected?: boolean }) {
		const cloudSelected = host === CLOUD_HOST_ID;
		lists = useSpawnModelLists({
			config: connected && !cloudSelected ? lan : null, scope: `${catalogGeneration.current}|${host}`, agentIds: "codex|cursor",
			reloadKey: 0, cloudSelected, cloudOrgId: "team", client, cloudPickedListRelease: false,
		}).agentModelLists;
		return null;
	}
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.useFakeTimers();
		catalogGeneration.current = 0;
	});
	afterEach(() => {
		act(() => renderer.unmount());
		forgetCloudAccountCaches();
		vi.resetAllMocks();
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});
	it.each(["host-a", CLOUD_HOST_ID])("shows the first %s model without waiting for another harness", async (host) => {
		const answer = async (_source: unknown, agent: string) => {
			await new Promise((resolve) => setTimeout(resolve, agent === "codex" ? 25 : 1500));
			return { models: [{ id: agent, label: agent, displayName: agent, default: true }] };
		};
		local.mockImplementation(answer);
		client.listAgentModels.mockImplementation(answer);
		act(() => { renderer = create(createElement(Probe, { host })); });
		await act(async () => { await vi.advanceTimersByTimeAsync(25); });
		const ready = lists.codex?.[0]?.id;
		expect(lists.cursor?.length ?? 0).toBe(0);
		await act(async () => { await vi.advanceTimersByTimeAsync(1475); });
		expect(lists.cursor[0].id).toBe("cursor");
		expect(lists.codex[0].id).toBe("codex");
		expect(ready).toBe("codex");
	});

	it("retries only failed machine lists and drops late replies on the way to Cloud and back", async () => {
		const late = Promise.withResolvers<{ models: AgentModelInfo[] }>();
		local.mockResolvedValueOnce({ models: models("paired") }).mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(late.promise);
		await act(async () => { renderer = create(createElement(Probe, { host: "host-a" })); });
		act(() => renderer.update(createElement(Probe, { host: "host-a", connected: false })));
		expect(lists.codex[0].id).toBe("paired");
		act(() => renderer.update(createElement(Probe, { host: "host-a" })));
		expect(local.mock.calls.map((call) => call[1])).toEqual(["codex", "cursor", "cursor"]);
		client.listAgentModels.mockResolvedValue({ models: [{ id: "cloud", displayName: "Cloud" }] });
		await act(async () => { renderer.update(createElement(Probe, { host: CLOUD_HOST_ID })); });
		expect(local.mock.calls[2][3].aborted).toBe(true);
		await act(async () => late.resolve({ models: models("late") }));
		expect(lists.cursor[0].id).toBe("cloud");
		catalogGeneration.current++;
		local.mockResolvedValue({ models: models("new") });
		act(() => renderer.update(createElement(Probe, { host: "host-a" })));
		expect(lists.codex).toEqual([]);
		await act(async () => {});
		expect(lists.cursor[0].id).toBe("new");
	});

	it("keeps a Cloud release list through a failed refresh and recovers on the next one", async () => {
		client.listAgentModels.mockResolvedValueOnce({ source: "release", models: [{ id: "release" }] })
			.mockResolvedValueOnce({ models: [] }).mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce({ models: [{ id: "account" }] });
		await act(async () => { renderer = create(createElement(Probe, { host: CLOUD_HOST_ID })); });
		await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
		expect(lists.codex[0].id).toBe("release");
		await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
		expect(lists.codex[0].id).toBe("account");
		expect(client.listAgentModels).toHaveBeenCalledTimes(4);
	});
});
