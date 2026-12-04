import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../i18n";
import { useUiStore } from "../stores/ui-store";
import { CloudSessionStartupError } from "./CloudSessionStartupError";
import { SessionComputeBadge } from "./SessionCompute";
import { TooltipProvider } from "./ui/tooltip";

const mocks = vi.hoisted(() => ({
	offering: { byoCompute: true, canManageBilling: true, org: { id: "org-1", role: "admin" } } as Record<string, unknown>,
	client: {
		listComputeConnections: vi.fn(),
		listComputeProviders: vi.fn(),
		retrySessionStartup: vi.fn(),
		requestWorkspaceCheckout: vi.fn(),
		listChatEvents: vi.fn(),
	},
}));

vi.mock("../hooks/useCloudOffering", () => ({ useCloudOffering: () => mocks.offering }));
vi.mock("../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: mocks.offering.org }) }));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: mocks.client, ready: true, baseUrl: "https://cp.test" }) }));
vi.mock("../lib/cloud-cp/stream-bridge", () => ({ subscribeSessionEventsBridged: vi.fn(async () => undefined) }));

const byo = { kind: "byo", provider: "daytona", connectionId: "c-1" };

function wrap(children: ReactNode) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(<QueryClientProvider client={client}><TooltipProvider>{children}</TooltipProvider></QueryClientProvider>);
}

describe("a session on the org's own compute", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		mocks.offering = { byoCompute: true, canManageBilling: true, org: { id: "org-1", role: "admin" } };
		mocks.client.listComputeConnections.mockReset().mockResolvedValue({ connections: [{
			id: "c-1", provider: "daytona", label: "Team Daytona", config: {}, createdAt: "2026-12-04T00:00:00Z",
			validation: { state: "valid", checkedAt: null }, prepare: { state: "ready", updatedAt: null }, sessionsActive: 1,
		}] });
		mocks.client.listComputeProviders.mockReset().mockResolvedValue({ providers: [{
			type: "daytona", label: "Daytona", capabilities: { pause: true, snapshot: true, maxLifetimeMinutes: null, regions: [], sizes: [], gpu: false }, fields: [],
		}] });
		mocks.client.listChatEvents.mockReset().mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		useUiStore.setState({ settingsModal: null });
	});

	it("names its connection in the top bar, and opens it for an admin", async () => {
		wrap(<SessionComputeBadge orgId="org-1" compute={byo} />);
		const badge = await screen.findByRole("button", { name: "Runs on Team Daytona (Daytona)" });
		expect(badge).toHaveTextContent("Team Daytona");
		await userEvent.click(badge);
		expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global", section: "compute", focusSetting: "Team Daytona" });
	});

	it("is a plain label for a member, and absent for Orchestrator Cloud or without byo_compute", async () => {
		mocks.offering = { byoCompute: true, canManageBilling: false, org: { id: "org-1", role: "member" } };
		const { unmount } = wrap(<SessionComputeBadge orgId="org-1" compute={byo} />);
		expect(await screen.findByRole("note", { name: "Runs on Team Daytona (Daytona)" })).toBeInTheDocument();
		expect(screen.queryByRole("button")).toBeNull();
		unmount();
		const cloud = wrap(<SessionComputeBadge orgId="org-1" compute={{ kind: "ao_cloud", provider: "freestyle" }} />);
		expect(cloud.container).toBeEmptyDOMElement();
		cloud.unmount();
		mocks.client.listComputeConnections.mockClear();
		mocks.offering = { byoCompute: false, canManageBilling: true, org: { id: "org-1", role: "admin" } };
		const off = wrap(<SessionComputeBadge orgId="org-1" compute={byo} />);
		expect(off.container).toBeEmptyDOMElement();
		expect(mocks.client.listComputeConnections).not.toHaveBeenCalled();
	});

	it("says the customer's account refused the start, and links the connection", async () => {
		wrap(
			<CloudSessionStartupError
				orgId="org-1"
				sessionId="sess-1"
				compute={byo}
				startupError={{ code: "bootstrap_failed", message: "The sandbox could not be created.", at: "2026-12-04T00:00:00Z", failureOwner: "provider", providerErrorCode: "quota_exceeded" }}
				problem={{ phase: "failed", code: "bootstrap_failed", message: "The sandbox could not be created." }}
			/>,
		);
		expect(await screen.findByText("Your Daytona account refused the start: quota exceeded")).toBeInTheDocument();
		expect(screen.queryByText("The sandbox could not be created.")).toBeNull();
		await userEvent.click(await screen.findByRole("button", { name: "Open connection" }));
		expect(useUiStore.getState().settingsModal).toMatchObject({ section: "compute", focusSetting: "Team Daytona" });
		expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
	});

	it("says AO failed, not the account, when the worker did", async () => {
		wrap(
			<CloudSessionStartupError
				orgId="org-1"
				sessionId="sess-1"
				compute={byo}
				startupError={{ code: "worker_never_started", message: "The AO worker never checked in.", at: "2026-12-04T00:00:00Z", failureOwner: "worker" }}
				problem={{ phase: "failed", code: "worker_never_started", message: "The AO worker never checked in." }}
			/>,
		);
		expect(await screen.findByText("The AO worker never checked in.")).toBeInTheDocument();
		await waitFor(() => expect(screen.getByText("Orchestrator failed here, not your Daytona account.")).toBeInTheDocument());
		expect(screen.queryByRole("button", { name: "Open connection" })).toBeNull();
	});

	it("keeps the plain message on Orchestrator Cloud", () => {
		wrap(
			<CloudSessionStartupError
				orgId="org-1"
				sessionId="sess-1"
				compute={{ kind: "ao_cloud", provider: "freestyle" }}
				startupError={{ code: "bootstrap_failed", message: "The sandbox could not be created.", at: "2026-12-04T00:00:00Z", failureOwner: "provider", providerErrorCode: "quota_exceeded" }}
				problem={{ phase: "failed", code: "bootstrap_failed", message: "The sandbox could not be created." }}
			/>,
		);
		expect(screen.getByText("The sandbox could not be created.")).toBeInTheDocument();
		expect(screen.queryByText(/refused the start/)).toBeNull();
		// The cloud reads for compute are not even made for an Orchestrator Cloud session.
		expect(mocks.client.listComputeConnections).not.toHaveBeenCalled();
	});
});
