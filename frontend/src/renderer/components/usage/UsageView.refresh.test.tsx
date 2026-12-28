import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { agentAccountsQueryKey } from "../../hooks/useAgentAccounts";
import { cloudAgentAccountLimitsQueryKey } from "../../hooks/useCloudAgentAccounts";
import { CloudCpError } from "../../lib/cloud-cp";
import { TooltipProvider } from "../ui/tooltip";
import { UsageView, type UsageScope } from "./UsageView";

// Keep the real account queries, refresh actions and cancellation paths.
const transport = vi.hoisted(() => ({
	baseUrl: "https://cloud.example.org",
	userId: "user",
	local: vi.fn(),
	listAgentAccountLimits: vi.fn(),
	listAgentAccounts: async () => ({ agentAccounts: [{ id: "work", agent: "codex", credentialType: "auth_json", validationState: "valid" }] }),
}));
vi.mock("../../lib/host-clients", () => ({ clientForSessionHost: () => ({ GET: transport.local }) }));
vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: transport, ready: true, baseUrl: transport.baseUrl, userId: transport.userId }),
}));
vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "team" } }) }));
vi.mock("../../hooks/useWorkspaceQuery", () => ({ useWorkspaceQuery: () => ({ data: [] }) }));
vi.mock("../../hooks/useUsageReport", () => ({ useUsageReport: () => ({}) }));
vi.mock("../../hooks/useCloudTokenUsage", () => ({ useCloudTokenUsageAvailable: () => true, useCloudTokenUsage: () => ({}) }));
vi.mock("../../hooks/useCloudDailyUsage", () => ({ cloudDailyUsageQueryKey: ["daily"], useCloudPlanUsageAvailable: () => false }));
vi.mock("../NotificationCenter", () => ({ NotificationCenter: () => null }));
vi.mock("../nudges/Nudges", () => ({ UsageNudge: () => null }));

function response(scope: UsageScope, usedPercent: number) {
	const at = "2026-12-01T10:00:00Z";
	const windows = [{ id: "week", label: "Weekly", usedPercent }];
	return scope === "cloud"
		? { agentAccountLimits: [{ accountId: "work", agent: "codex", observedAt: at, windows }] }
		: { data: { accounts: [{ id: "work", provider: "codex", signedIn: true, limits: { fetchedAt: at, windows } }] } };
}

beforeEach(() => {
	transport.local.mockReset().mockResolvedValue(response("local", 55));
	transport.listAgentAccountLimits.mockReset().mockResolvedValue(response("cloud", 55));
});

async function failRefresh(initialScope: UsageScope) {
	const user = userEvent.setup();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const read = initialScope === "cloud" ? transport.listAgentAccountLimits : transport.local;
	render(<QueryClientProvider client={client}><TooltipProvider><UsageView initialScope={initialScope} /></TooltipProvider></QueryClientProvider>);
	await screen.findByRole("progressbar");
	const refresh = screen.getByRole("button", { name: "Refresh" });
	read.mockRejectedValueOnce(new Error("quota offline"));
	await user.click(refresh);
	expect(await screen.findByRole("alert")).toHaveTextContent("quota offline");
	await waitFor(() => expect(refresh).toBeEnabled());
	return { user, client, read, refresh };
}

it.each(["local", "cloud"] as const)("keeps the %s warning after invalidation discards a mounted retry", async (scope) => {
	const { user, client, read, refresh } = await failRefresh(scope);
	const key = scope === "cloud" ? cloudAgentAccountLimitsQueryKey(transport.baseUrl, transport.userId) : agentAccountsQueryKey;
	const delayed = Promise.withResolvers<unknown>();
	read.mockReturnValueOnce(delayed.promise);
	await user.click(refresh);
	expect(read).toHaveBeenCalledTimes(3);
	const signal = read.mock.calls[2][1].signal;
	await act(async () => client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" }));
	expect(signal.aborted).toBe(true);
	delayed.resolve(response(scope, 99));
	await waitFor(() => expect(refresh).toBeEnabled());
	expect(screen.getByRole("alert")).toHaveTextContent("quota offline");
	expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "55");
	expect(screen.getByText(/^Showing numbers from/)).toBeInTheDocument();

	await user.click(screen.getByRole("button", { name: scope === "cloud" ? "Local" : "Cloud" }));
	await screen.findByRole("progressbar");
	expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	await user.click(screen.getByRole("button", { name: scope === "cloud" ? "Cloud" : "Local" }));
	await waitFor(() => expect(refresh).toBeEnabled());
	expect(screen.getByRole("alert")).toHaveTextContent("quota offline");

	// Same observation time, but the explicit retry confirmed a real zero.
	read.mockResolvedValueOnce(response(scope, 0));
	await user.click(refresh);
	await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
	expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");
});

it.each([
	["local", "empty", "No accounts report limits yet"],
	["cloud", "empty", /No reading yet/],
	["cloud", "unsupported", "Limits aren't available"],
] as const)("clears a %s failure on a confirmed %s result", async (scope, result, message) => {
	const { user, read, refresh } = await failRefresh(scope);
	if (result === "unsupported") read.mockRejectedValueOnce(new CloudCpError("not supported", { status: 404 }));
	else read.mockResolvedValueOnce(scope === "cloud" ? { agentAccountLimits: [] } : { data: { accounts: [] } });
	await user.click(refresh);
	expect(await screen.findByText(message)).toBeInTheDocument();
	await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
	expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
});
