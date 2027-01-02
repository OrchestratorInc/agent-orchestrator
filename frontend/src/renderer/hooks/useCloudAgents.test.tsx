import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentAvailability } from "../../../../packages/cloud-client/src/types";
import { CloudCpError, type CloudCpAgentProfileEntry } from "../lib/cloud-cp";
import { CLOUD_AGENT_PROVIDERS } from "../lib/cloud-agents";
import { refreshCloudAgentAccounts } from "./useCloudAgentAccounts";
import { offeredCloudAgents, useCloudAgents } from "./useCloudAgents";

const listCloudAgents = vi.hoisted(() => vi.fn());
const cp = vi.hoisted(() => ({ baseUrl: "https://one.example.test" }));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ ready: true, baseUrl: cp.baseUrl, userId: "user-1", client: { listCloudAgents } }) }));

const profile = (id: string, organizationPolicy: AgentAvailability["organizationPolicy"] = "allowed", availability: Partial<AgentAvailability> = {}): CloudCpAgentProfileEntry => ({
	id,
	label: id,
	capabilities: [],
	availability: { available: organizationPolicy !== "denied", installation: "not_applicable", authentication: "unknown", organizationPolicy, ...availability },
});

function Probe({ onState }: { onState: (state: ReturnType<typeof useCloudAgents>) => void }) {
	onState(useCloudAgents("org-1"));
	return null;
}

function run(queryClient = new QueryClient()) {
	const states: Array<ReturnType<typeof useCloudAgents>> = [];
	render(<QueryClientProvider client={queryClient}><Probe onState={(state) => states.push(state)} /></QueryClientProvider>);
	return states;
}

/** Fake timers do not drive AbortSignal.timeout. */
function fakeAbortTimeout() {
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		const controller = new AbortController();
		setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
		return controller.signal;
	});
}

describe("offeredCloudAgents", () => {
	it("keeps the server's order and drops unknown, repeated and org-denied agents", () => {
		const agents = [profile("codex"), profile("future-agent"), profile("claude-code", "denied"), profile("grok"), profile("codex"), profile("agy")];
		expect(offeredCloudAgents(agents)).toEqual({ agents: ["codex", "grok", "agy"], notReady: {} });
	});

	it("tells an agent Cloud cannot run from one that is only signed out", () => {
		const agents = [
			profile("codex", "allowed", { available: false, installation: "not_installed", authentication: "authorized", reason: "Codex is being updated." }),
			profile("claude-code", "allowed", { available: false, installation: "installed", authentication: "unauthorized" }),
			profile("cursor", "allowed", { available: false, installation: "not_installed", authentication: "unauthorized" }),
		];
		expect(offeredCloudAgents(agents)).toEqual({ agents: ["codex", "claude-code", "cursor"], notReady: {
			codex: { signedOut: false, reason: "Codex is being updated." },
			"claude-code": { signedOut: true, reason: "" },
			cursor: { signedOut: false, reason: "" },
		} });
	});
});

describe("useCloudAgents", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		listCloudAgents.mockReset();
		cp.baseUrl = "https://one.example.test";
	});

	it("is undefined while pending, then the server's list", async () => {
		listCloudAgents.mockResolvedValueOnce({ agents: [profile("agy"), profile("codex")] });
		const states = run();
		expect(states[0]?.agents).toBeUndefined();
		await waitFor(() => expect(states.at(-1)?.agents).toEqual(["agy", "codex"]));
		expect(listCloudAgents).toHaveBeenCalledWith("org-1", { signal: expect.any(AbortSignal) });
	});

	it("falls back to the built-in list for a control plane without the route", async () => {
		listCloudAgents.mockRejectedValueOnce(new CloudCpError("not found", { status: 404 }));
		const states = run();
		await waitFor(() => expect(states.at(-1)?.agents).toEqual(CLOUD_AGENT_PROVIDERS));
	});

	it("reports any other failure beside the built-in list", async () => {
		listCloudAgents.mockRejectedValueOnce(new CloudCpError("forbidden", { status: 403 }));
		const states = run();
		await waitFor(() => expect(states.at(-1)?.error).toBeInstanceOf(CloudCpError));
		expect(states.at(-1)?.agents).toEqual(CLOUD_AGENT_PROVIDERS);
	});

	it("retries a server error once before giving up", async () => {
		listCloudAgents.mockRejectedValueOnce(new CloudCpError("unavailable", { status: 503 })).mockResolvedValueOnce({ agents: [profile("codex")] });
		const states = run();
		await waitFor(() => expect(states.at(-1)?.agents).toEqual(["codex"]), { timeout: 4_000 });
		expect(states.at(-1)?.error).toBeNull();
	});

	it("keeps the last list without an error when a refresh fails", async () => {
		listCloudAgents.mockResolvedValueOnce({ agents: [profile("codex")] }).mockRejectedValueOnce(new CloudCpError("forbidden", { status: 403 }));
		const queryClient = new QueryClient();
		const states = run(queryClient);
		await waitFor(() => expect(states.at(-1)?.agents).toEqual(["codex"]));
		await act(async () => {
			await queryClient.refetchQueries({ queryKey: ["cloud-agents"] });
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(queryClient.getQueryState(["cloud-agents", "https://one.example.test", "user-1", "org-1"])?.status).toBe("error");
		expect(states.at(-1)).toEqual({ agents: ["codex"], notReady: {}, error: null });
	});

	it("keeps the last list, even an empty one, when a refresh finds no route", async () => {
		listCloudAgents.mockResolvedValueOnce({ agents: [] }).mockRejectedValueOnce(new CloudCpError("not found", { status: 404 }));
		const queryClient = new QueryClient();
		const states = run(queryClient);
		await waitFor(() => expect(states.at(-1)?.agents).toEqual([]));
		await act(() => queryClient.refetchQueries({ queryKey: ["cloud-agents"] }));
		expect(listCloudAgents).toHaveBeenCalledTimes(2);
		expect(states.at(-1)?.agents).toEqual([]);
	});

	it("gives both attempts one 10-second limit, then keeps the built-in list through a refetch", async () => {
		vi.useFakeTimers();
		fakeAbortTimeout();
		const stall = (_orgId: string, { signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
		listCloudAgents.mockRejectedValueOnce(new CloudCpError("unavailable", { status: 503 })).mockImplementation(stall);
		const queryClient = new QueryClient();
		const states = run(queryClient);
		await act(() => vi.advanceTimersByTimeAsync(9_900));
		expect(listCloudAgents).toHaveBeenCalledTimes(2);
		expect(states.at(-1)?.agents).toBeUndefined();
		await act(() => vi.advanceTimersByTimeAsync(200));
		expect(states.at(-1)).toMatchObject({ agents: CLOUD_AGENT_PROVIDERS, error: { name: "TimeoutError" } });
		await act(() => vi.advanceTimersByTimeAsync(30_000));
		expect(listCloudAgents).toHaveBeenCalledTimes(2);

		void queryClient.refetchQueries({ queryKey: ["cloud-agents"] });
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		expect(listCloudAgents).toHaveBeenCalledTimes(3);
		expect(states.at(-1)?.agents).toEqual(CLOUD_AGENT_PROVIDERS);
	});

	it("stops waiting to retry when the 10 seconds are up", async () => {
		vi.useFakeTimers();
		fakeAbortTimeout();
		listCloudAgents.mockImplementation(() => new Promise((_resolve, reject) => {
			setTimeout(() => reject(new CloudCpError("unavailable", { status: 503 })), 9_900);
		}));
		const states = run();
		await act(() => vi.advanceTimersByTimeAsync(10_050));
		expect(states.at(-1)).toMatchObject({ agents: CLOUD_AGENT_PROVIDERS, error: { name: "TimeoutError" } });
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		expect(listCloudAgents).toHaveBeenCalledTimes(1);
	});

	it("drops an old signed-out answer after a login, even when the list then fails to reload", async () => {
		const signedOut = profile("agy", "allowed", { available: false, installation: "installed", authentication: "unauthorized" });
		const updating = profile("codex", "allowed", { available: false, installation: "not_installed" });
		listCloudAgents.mockResolvedValueOnce({ agents: [signedOut, updating] }).mockRejectedValue(new CloudCpError("unavailable", { status: 503 }));
		const queryClient = new QueryClient();
		const states = run(queryClient);
		await waitFor(() => expect(states.at(-1)?.notReady?.agy?.signedOut).toBe(true));
		await act(() => refreshCloudAgentAccounts(queryClient, cp.baseUrl, "user-1"));
		await waitFor(() => expect(queryClient.getQueryCache().find({ queryKey: ["cloud-agents", cp.baseUrl, "user-1", "org-1"] })?.state.status).toBe("error"), { timeout: 4_000 });
		expect(listCloudAgents).toHaveBeenCalledTimes(3);
		expect(states.at(-1)).toEqual({ agents: ["agy", "codex"], notReady: { codex: { signedOut: false, reason: "" } }, error: null });
	});

	it("does not reuse one Cloud endpoint's list for another", async () => {
		listCloudAgents.mockRejectedValueOnce(new CloudCpError("not found", { status: 404 })).mockResolvedValueOnce({ agents: [profile("codex")] });
		const queryClient = new QueryClient();
		const first = run(queryClient);
		await waitFor(() => expect(first.at(-1)?.agents).toEqual(CLOUD_AGENT_PROVIDERS));
		cp.baseUrl = "https://two.example.test";
		const second = run(queryClient);
		expect(second[0]?.agents).toBeUndefined();
		await waitFor(() => expect(second.at(-1)?.agents).toEqual(["codex"]));
	});
});
