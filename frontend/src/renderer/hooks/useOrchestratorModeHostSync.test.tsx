import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type FakeHost = { mode?: "v1" | "v2"; patches: string[]; fail?: boolean; hold?: Promise<void> };
const { state } = vi.hoisted(() => ({
	state: { mode: undefined as "v1" | "v2" | undefined, connected: [] as string[], hosts: {} as Record<string, FakeHost> },
}));

vi.mock("./useSettings", () => ({ useSettings: () => ({ settings: { orchestratorMode: state.mode } }) }));
vi.mock("./useHostConnection", () => ({ useConnectedHosts: () => state.connected }));
vi.mock("./useWorkspaceQuery", () => ({ workspaceQueryKeyForHost: (hostId: string) => ["remote-workspaces", hostId] }));
vi.mock("../lib/host-clients", () => ({
	clientForHost: (hostId: string) => {
		const host = state.hosts[hostId];
		return {
			GET: async () => (host.fail ? { error: new Error("down") } : { data: { orchestratorMode: host.mode } }),
			PATCH: async (_path: string, { body }: { body: { mode: "v1" | "v2" } }) => {
				host.patches.push(body.mode);
				await host.hold;
				host.mode = body.mode;
				return { data: {} };
			},
		};
	},
}));

import { useOrchestratorModeHostSync } from "./useOrchestratorModeHostSync";

const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
const start = () => renderHook(() => useOrchestratorModeHostSync(), { wrapper });

describe("useOrchestratorModeHostSync", () => {
	beforeEach(() => {
		window.localStorage.clear();
		state.mode = "v1";
		state.connected = ["a", "b"];
		state.hosts = { a: { mode: "v1", patches: [] }, b: { mode: "v1", patches: [] } };
	});
	afterEach(() => vi.useRealTimers());

	it("sends a switch to every connected machine, both ways", async () => {
		const { rerender } = start();
		state.mode = "v2";
		rerender();
		await waitFor(() => expect([state.hosts.a.mode, state.hosts.b.mode]).toEqual(["v2", "v2"]));
		state.mode = "v1";
		rerender();
		await waitFor(() => expect([state.hosts.a.mode, state.hosts.b.mode]).toEqual(["v1", "v1"]));
	});

	it("gives an offline machine the latest choice when it connects", async () => {
		state.connected = ["a"];
		state.mode = "v2";
		const { rerender } = start();
		await waitFor(() => expect(state.hosts.a.mode).toBe("v2"));
		expect(state.hosts.b.patches).toEqual([]);
		state.connected = ["a", "b"];
		rerender();
		await waitFor(() => expect(state.hosts.b.mode).toBe("v2"));
		expect(state.hosts.a.patches).toEqual(["v2"]);
	});

	it("leaves a machine another computer put in V2 alone while this one stays in V1", async () => {
		state.hosts.a.mode = "v2";
		start();
		await act(async () => {});
		expect(state.hosts.a).toEqual({ mode: "v2", patches: [] });
	});

	it("sends nothing until this computer's mode is known, nor to a machine that predates V2", async () => {
		state.mode = undefined;
		state.hosts.a.mode = undefined;
		const { rerender } = start();
		await act(async () => {});
		state.mode = "v2";
		rerender();
		await waitFor(() => expect(state.hosts.b.mode).toBe("v2"));
		expect(state.hosts.a.patches).toEqual([]);
	});

	it("ends on the last choice when the switch flips during a save", async () => {
		state.connected = ["a"];
		let release = () => {};
		state.hosts.a.hold = new Promise((resolve) => { release = resolve; });
		state.mode = "v2";
		const { rerender } = start();
		await waitFor(() => expect(state.hosts.a.patches).toEqual(["v2"]));
		state.mode = "v1";
		rerender();
		release();
		await waitFor(() => expect(state.hosts.a.patches).toEqual(["v2", "v1"]));
		await waitFor(() => expect(state.hosts.a.mode).toBe("v1"));
	});

	it("tries a machine that failed again", async () => {
		vi.useFakeTimers();
		state.connected = ["a"];
		state.hosts.a.fail = true;
		state.mode = "v2";
		start();
		await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
		expect(state.hosts.a.patches).toEqual([]);
		state.hosts.a.fail = false;
		await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
		expect(state.hosts.a.mode).toBe("v2");
	});
});
