import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type FakeHost = { mode?: "v1" | "v2"; patches: string[]; fail?: boolean; hang?: boolean; hold?: Promise<void>; holdRead?: Promise<void>; land?: () => void; lose?: boolean };
const { state } = vi.hoisted(() => ({
	state: { mode: undefined as "v1" | "v2" | undefined, connected: [] as string[], hosts: {} as Record<string, FakeHost> },
}));

vi.mock("./useSettings", () => ({ useSettings: () => ({ settings: { orchestratorMode: state.mode } }) }));
vi.mock("./useHostConnection", () => ({ useConnectedHosts: () => state.connected }));
vi.mock("./useWorkspaceQuery", () => ({ workspaceQueryKeyForHost: (hostId: string) => ["remote-workspaces", hostId] }));
vi.mock("../lib/host-clients", () => ({
	clientForHost: (hostId: string) => {
		const host = state.hosts[hostId];
		const read = async () => {
			const answer = { data: { orchestratorMode: host.mode } };
			await host.holdRead;
			return answer;
		};
		return {
			GET: async (_path: string, { signal }: { signal: AbortSignal }) => host.hang ? new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))) : (host.fail ? { error: new Error("down") } : read()),
			PATCH: async (_path: string, { body, signal }: { body: { mode: "v1" | "v2" }; signal: AbortSignal }) => {
				host.patches.push(body.mode);
				if (host.lose) {
					host.lose = false;
					host.land = () => { host.mode = body.mode; };
					await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
				}
				await host.hold;
				host.mode = body.mode;
				return { data: {} };
			},
		};
	},
}));

import { publishSavedRemoteHosts } from "../lib/saved-remote-hosts";
import { sendOrchestratorMode } from "../lib/orchestrator-mode-hosts";
import { useOrchestratorModeHostSync } from "./useOrchestratorModeHostSync";

const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
const start = () => renderHook(() => useOrchestratorModeHostSync(), { wrapper });

describe("useOrchestratorModeHostSync", () => {
	beforeEach(() => {
		window.localStorage.clear();
		publishSavedRemoteHosts(["a", "b"].map((hostId) => ({ hostId, label: hostId, status: "connected" as const })));
		state.mode = "v1";
		state.connected = ["a", "b"];
		state.hosts = { a: { mode: "v1", patches: [] }, b: { mode: "v1", patches: [] } };
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("sends a switch flipped there and back while the machine was away", async () => {
		state.connected = [];
		const { rerender } = start();
		state.mode = "v2";
		rerender();
		state.mode = "v1";
		rerender();
		// Another computer chose V2 there in the meantime; the later choice is this one's.
		state.hosts.a.mode = "v2";
		state.connected = ["a"];
		rerender();
		await waitFor(() => expect(state.hosts.a.mode).toBe("v1"));
	});

	it("can still switch a machine back when storage is blocked", async () => {
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
		const { rerender } = start();
		state.mode = "v2";
		rerender();
		await waitFor(() => expect(state.hosts.a.mode).toBe("v2"));
		state.mode = "v1";
		rerender();
		await waitFor(() => expect(state.hosts.a.mode).toBe("v1"));
	});

	it("gives up on a request that never answers, then tries again", async () => {
		const timeouts: AbortController[] = [];
		vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
			const controller = new AbortController();
			timeouts.push(controller);
			return controller.signal;
		});
		vi.useFakeTimers();
		state.connected = ["a"];
		state.hosts.a.hang = true;
		state.mode = "v2";
		start();
		expect(timeouts).toHaveLength(1);
		state.hosts.a.hang = false;
		await act(async () => timeouts[0].abort(new Error("timeout")));
		await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
		expect(state.hosts.a.mode).toBe("v2");
	});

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

	it("ends on V1 when it is chosen while a new orchestrator's switch to V2 saves, whichever answer comes last", async () => {
		state.connected = ["a"];
		state.mode = "v2";
		window.localStorage.setItem("ao.orchestratorMode.hosts", JSON.stringify({ a: "v2" }));
		const { rerender } = start();
		let save = () => {};
		let answerRead = () => {};
		state.hosts.a.hold = new Promise((resolve) => { save = resolve; });
		const startup = sendOrchestratorMode("a", "v2");
		await waitFor(() => expect(state.hosts.a.patches).toEqual(["v2"]));
		state.hosts.a.hold = undefined;
		state.hosts.a.holdRead = new Promise((resolve) => { answerRead = resolve; });
		state.mode = "v1";
		rerender();
		await act(async () => {
			save();
			await startup;
		});
		await act(async () => answerRead());
		await waitFor(() => expect(state.hosts.a.patches).toEqual(["v2", "v1"]));
		await waitFor(() => expect(state.hosts.a.mode).toBe("v1"));
		await waitFor(() => expect(JSON.parse(window.localStorage.getItem("ao.orchestratorMode.hosts")!).a).toBe("v1"));
	});

	it.each([["v2", "v1"], ["v1", "v2"]] as const)("undoes a %s save that timed out and reached the machine after %s was chosen", async (late, chosen) => {
		vi.useFakeTimers();
		vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
			const controller = new AbortController();
			setTimeout(() => controller.abort(new Error("timeout")), ms);
			return controller.signal;
		});
		const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
		const host = state.hosts.a;
		state.connected = ["a"];
		state.mode = late;
		host.mode = chosen;
		window.localStorage.setItem("ao.orchestratorMode.hosts", JSON.stringify({ a: late }));
		const opened = start();
		host.lose = true;
		const startup = sendOrchestratorMode("a", late).catch((error: Error) => error.message);
		await pass(15_000);
		expect(await startup).toBe("timeout");

		state.mode = chosen;
		opened.rerender();
		await pass(60_000);
		expect(host).toMatchObject({ mode: chosen, patches: [late] });
		opened.unmount();
		host.land!();
		expect(host.mode).toBe(late);
		start();
		await pass(30_000);
		expect(host).toMatchObject({ mode: chosen, patches: [late, chosen] });

		await pass(5 * 60_000);
		host.mode = late;
		await pass(60_000);
		expect(host).toMatchObject({ mode: late, patches: [late, chosen] });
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
