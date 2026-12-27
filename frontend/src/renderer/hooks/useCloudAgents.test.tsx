import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CloudCpError } from "../lib/cloud-cp";
import { CLOUD_AGENT_PROVIDERS } from "../lib/cloud-agents";
import { offeredCloudAgents, useCloudAgents } from "./useCloudAgents";

const listCloudAgents = vi.hoisted(() => vi.fn());
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ ready: true, client: { listCloudAgents } }) }));

const profile = (id: string, organizationPolicy = "allowed") => ({
	id,
	label: id,
	capabilities: [],
	availability: { available: organizationPolicy !== "denied", installation: "not_applicable", authentication: "unknown", organizationPolicy },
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

describe("offeredCloudAgents", () => {
	it("keeps the server's order and drops unknown, repeated and org-denied agents", () => {
		const agents = [profile("codex"), profile("future-agent"), profile("claude-code", "denied"), profile("codex"), profile("agy")];
		expect(offeredCloudAgents(agents as never)).toEqual(["codex", "agy"]);
	});
});

describe("useCloudAgents", () => {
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
		expect(queryClient.getQueryState(["cloud-agents", "org-1"])?.status).toBe("error");
		expect(states.at(-1)).toEqual({ agents: ["codex"], error: null });
	});
});
