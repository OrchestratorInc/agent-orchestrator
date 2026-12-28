import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentAccount } from "../../../hooks/useAgentAccounts";
import { TooltipProvider } from "../../ui/tooltip";
import { PerplexityLimits } from "./PerplexityLimits";

const GET = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/host-clients", async (original) => ({ ...await original<object>(), clientForSessionHost: () => ({ GET }) }));

const signedIn: AgentAccount = {
	id: "device-perplexity", provider: "perplexity", device: true, kind: "subscription", default: true,
	email: "person@example.com", plan: "pro", signedIn: true, loggedIn: true,
	limits: { fetchedAt: "2026-12-26T12:00:00Z", windows: [{ id: "included-weekly", label: "Weekly", usedPercent: 40, resetsAt: "2999-01-01T00:00:00Z", durationMinutes: 10080 }] },
};

function show(account: AgentAccount, authStatus: "authorized" | "unauthorized" = "authorized", loginEmail = "person@example.com") {
	GET.mockResolvedValue({ data: { accounts: [account] } });
	render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
		<TooltipProvider><PerplexityLimits authStatus={authStatus} loginEmail={loginEmail} signingIn={false} /></TooltipProvider>
	</QueryClientProvider>);
}

beforeEach(() => GET.mockReset());
afterEach(cleanup);

describe("PerplexityLimits", () => {
	it("shows the weekly use", async () => {
		show(signedIn);
		expect(await screen.findByText("Weekly")).toBeInTheDocument();
		expect(screen.getByText("40% used")).toBeInTheDocument();
		expect(screen.queryByText(/Showing numbers from/)).toBeNull();
	});

	it("dates the earlier numbers it keeps after the sign-in expired", async () => {
		show({ ...signedIn, problem: "exit status 4", problemKind: "sign_in_expired" }, "unauthorized");
		expect(await screen.findByText(/The Perplexity sign-in has expired/)).toBeInTheDocument();
		expect(screen.getByText(/Showing numbers from/)).toBeInTheDocument();
	});

	it("says so when the plan has no limits", async () => {
		show({ ...signedIn, plan: "max", limits: { fetchedAt: "2026-12-26T12:00:00Z", windows: [], noPlanLimits: true } });
		expect(await screen.findByText("Perplexity reports no weekly limit for this plan.")).toBeInTheDocument();
	});

	it("does not read a failed request as an account without limits", async () => {
		GET.mockResolvedValue({ error: { message: "down" } });
		render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			<TooltipProvider><PerplexityLimits authStatus="authorized" signingIn={false} /></TooltipProvider>
		</QueryClientProvider>);
		expect(await screen.findByText("Couldn't refresh limits")).toBeInTheDocument();
	});

	it("never shows the previous login's numbers after another login signs in", async () => {
		show(signedIn, "authorized", "other@example.com");
		expect(await screen.findByText("Checking usage limits…")).toBeInTheDocument();
		expect(screen.queryByText("40% used")).toBeNull();
		await waitFor(() => expect(GET).toHaveBeenCalledTimes(2));
		expect(GET.mock.calls[1][1]).toMatchObject({ params: { query: { refresh: true } } });
	});

	it("reads again when the sign-in and the cached limits disagree", async () => {
		show({ ...signedIn, signedIn: false, loggedIn: false, limits: undefined });
		await screen.findByText("Signed out");
		await waitFor(() => expect(GET).toHaveBeenCalledTimes(2));
		expect(GET.mock.calls[1][1]).toMatchObject({ params: { query: { refresh: true } } });
	});
});
