import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test, vi } from "vitest";
import { apiClient } from "../../lib/api-client";
import { mobileStatusQueryKey } from "../../lib/mobile-status-key";
import { UseTailscaleSection } from "./UseTailscaleSection";

const { state } = vi.hoisted(() => ({
	state: {
		status: {} as Record<string, unknown>,
		tailscaleError: undefined as undefined | { details: { reason: string; detail: string } },
	},
}));

vi.mock("../../lib/api-client", () => ({
	apiClient: {
		GET: vi.fn(async () => ({ data: state.status, error: undefined })),
		POST: vi.fn(async () =>
			state.tailscaleError ? { data: undefined, error: state.tailscaleError } : { data: state.status, error: undefined },
		),
	},
	apiErrorMessage: () => "failed",
}));

function status(overrides: Record<string, unknown>) {
	return {
		enabled: true,
		useTailscale: false,
		noPublicTunnel: false,
		securePairing: { enabled: false, available: true, active: false, host: "mac.tail1.ts.net", port: 0, reason: "" },
		...overrides,
	};
}

function renderSection() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={client}>
			<UseTailscaleSection />
		</QueryClientProvider>,
	);
	return client;
}

beforeEach(() => {
	vi.mocked(apiClient.POST).mockClear();
	state.status = status({});
	state.tailscaleError = undefined;
});

test("a failed check says why, offers the fix, and leaves the switch off", async () => {
	state.tailscaleError = { details: { reason: "no_certs", detail: "" } };
	renderSection();
	const toggle = await screen.findByRole("switch", { name: "Use Tailscale" });
	expect(toggle).not.toBeChecked();

	await userEvent.click(toggle);

	expect(await screen.findByText(/Couldn't turn on Tailscale\. HTTPS certificates are off for your tailnet\./)).toBeInTheDocument();
	expect(screen.getByRole("button", { name: "Open Tailscale admin" })).toBeInTheDocument();
	expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
	expect(toggle).not.toBeChecked();
	expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/mobile/tailscale", { body: { enabled: true } });
});

test("names the app that holds Tailscale's HTTPS port", async () => {
	state.tailscaleError = { details: { reason: "port_in_use", detail: "http://127.0.0.1:8080" } };
	renderSection();
	await userEvent.click(await screen.findByRole("switch", { name: "Use Tailscale" }));
	expect(await screen.findByText(/used by another app \(http:\/\/127\.0\.0\.1:8080\)/)).toBeInTheDocument();
});

test.each([
	[{ enabled: false, useTailscale: true }, "Saved. The link appears when you turn on Connect mobile."],
	[
		{ useTailscale: true, securePairing: { enabled: true, available: true, active: true, host: "mac.tail1.ts.net", port: 443, reason: "" } },
		"Ready at https://mac.tail1.ts.net. Sign in to the same tailnet on your phone or other computer, then scan the code or add this address as a remote host.",
	],
	[{ useTailscale: true }, "Tailscale stopped on this computer. Your devices can't connect until it's running again."],
])("shows the saved choice's state", async (overrides, text) => {
	state.status = status(overrides);
	renderSection();
	expect(await screen.findByText(text)).toBeInTheDocument();
	expect(screen.getByRole("switch", { name: "Use Tailscale" })).toBeChecked();
});

test("turning on Connect mobile with the choice saved runs the checks that need it", async () => {
	state.status = status({ enabled: false, useTailscale: true });
	const client = renderSection();
	await screen.findByText("Saved. The link appears when you turn on Connect mobile.");
	expect(apiClient.POST).not.toHaveBeenCalled();

	state.status = status({ enabled: true, useTailscale: true });
	await client.invalidateQueries({ queryKey: mobileStatusQueryKey });

	await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/mobile/tailscale", { body: { enabled: true } }));
});
