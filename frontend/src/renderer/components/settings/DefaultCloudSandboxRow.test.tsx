import type { ComponentType } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import { apiClient } from "../../lib/api-client";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import { CloudOffloadSettingRows } from "../cloud-suggestions/CloudOffloadSettingRows";
import { DefaultCloudSandboxRow, DefaultCloudSandboxSection } from "./DefaultCloudSandboxRow";

const mocks = vi.hoisted(() => ({
	client: { putOrgSandboxProvider: vi.fn(), putOrgDefaultComputeConnection: vi.fn() },
	offering: {
		providers: ["coder", "freestyle"],
		defaultProvider: "coder",
		offersProviderChoice: true,
		canManageBilling: true,
		org: { id: "org-1" } as { id: string } | undefined,
		byoCompute: false,
		defaultComputeConnectionId: undefined as string | null | undefined,
	},
	connections: [] as Array<Record<string, unknown>>,
	cloudEnabled: true,
}));

vi.mock("../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: mocks.cloudEnabled }) }));
vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: mocks.client, ready: true }) }));
vi.mock("../../hooks/useCloudOffering", () => ({ useCloudOffering: () => mocks.offering }));
vi.mock("../../hooks/useCompute", () => ({
	computeConnectionsQueryKey: ["cloud-compute-connections"],
	useComputeConnections: (enabled = true) => ({ data: enabled ? mocks.connections : undefined }),
	useComputeProviders: (enabled = true) => ({ data: enabled ? [{ type: "daytona", label: "Daytona", capabilities: { requiresPrepare: true }, fields: [] }] : undefined }),
}));

function renderRow(Row: ComponentType = DefaultCloudSandboxRow) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const invalidate = vi.spyOn(queryClient, "invalidateQueries");
	render(
		<QueryClientProvider client={queryClient}>
			<Row />
		</QueryClientProvider>,
	);
	return { invalidate };
}

describe("DefaultCloudSandboxRow", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		vi.clearAllMocks();
		mocks.cloudEnabled = true;
		Object.assign(mocks.offering, {
			providers: ["coder", "freestyle"], defaultProvider: "coder", offersProviderChoice: true,
			canManageBilling: true, org: { id: "org-1" }, byoCompute: false, defaultComputeConnectionId: undefined,
		});
		mocks.connections = [];
	});

	it("shows the org's default and saves a new one", async () => {
		mocks.client.putOrgSandboxProvider.mockResolvedValue({ providers: ["coder", "freestyle"], defaultProvider: "freestyle" });
		const { invalidate } = renderRow();
		const trigger = screen.getByRole("button", { name: "Default cloud sandbox" });
		expect(trigger).toHaveTextContent("Dev workspace (Coder)");
		await userEvent.click(trigger);
		await userEvent.click(screen.getByRole("menuitem", { name: "Orchestrator VM" }));
		await waitFor(() => expect(mocks.client.putOrgSandboxProvider).toHaveBeenCalledWith("org-1", "freestyle"));
		await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["cloud-me"] }));
	});

	it("shows a single-provider org its one sandbox, fixed", () => {
		Object.assign(mocks.offering, { providers: ["coder"], defaultProvider: "coder", offersProviderChoice: false });
		renderRow();
		const trigger = screen.getByRole("button", { name: "Default cloud sandbox" });
		expect(trigger).toHaveTextContent("Dev workspace (Coder)");
		expect(trigger).toBeDisabled();
		expect(screen.getByText("Where your cloud sessions run. Only one sandbox is available.")).toBeInTheDocument();
		expect(screen.queryByText("Only organization admins can change this.")).not.toBeInTheDocument();
	});

	it("is hidden when the org has no cloud sandbox", () => {
		Object.assign(mocks.offering, { providers: [], defaultProvider: "", offersProviderChoice: false });
		renderRow();
		expect(screen.queryByRole("button", { name: "Default cloud sandbox" })).not.toBeInTheDocument();
	});

	it("is hidden when cloud is off", () => {
		mocks.cloudEnabled = false;
		renderRow();
		expect(screen.queryByRole("button", { name: "Default cloud sandbox" })).not.toBeInTheDocument();
	});

	it("is read-only for members who are not admins", () => {
		mocks.offering.canManageBilling = false;
		renderRow();
		expect(screen.getByRole("button", { name: "Default cloud sandbox" })).toBeDisabled();
		expect(screen.getByText("Only organization admins can change this.")).toBeInTheDocument();
	});

	it("says so when saving fails", async () => {
		mocks.client.putOrgSandboxProvider.mockRejectedValue(new Error("boom"));
		renderRow();
		await userEvent.click(screen.getByRole("button", { name: "Default cloud sandbox" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Orchestrator VM" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save the default sandbox. Try again.");
	});

	describe("as its own Cloud section", () => {
		it("shows the row under a Cloud heading", () => {
			renderRow(DefaultCloudSandboxSection);
			expect(screen.getByRole("heading", { name: "Cloud" })).toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Default cloud sandbox" })).toBeEnabled();
		});

		it("leaves the whole section out when cloud is off", () => {
			mocks.cloudEnabled = false;
			renderRow(DefaultCloudSandboxSection);
			expect(screen.queryByRole("heading", { name: "Cloud" })).not.toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "Default cloud sandbox" })).not.toBeInTheDocument();
			expect(screen.queryByRole("switch", { name: "Suggest Orchestrator Cloud when this computer is busy" })).not.toBeInTheDocument();
		});

		it.each([
			["the org has no cloud sandbox", () => { Object.assign(mocks.offering, { providers: [], offersProviderChoice: false }); }],
			["the org runs on a single provider", () => { Object.assign(mocks.offering, { providers: ["coder"], offersProviderChoice: false }); }],
			["the user is not signed in to an org", () => { mocks.offering.org = undefined; }],
		])("keeps only the cloud suggestions switch when %s", (_case, arrange) => {
			arrange();
			renderRow(DefaultCloudSandboxSection);
			expect(screen.getByRole("heading", { name: "Cloud" })).toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "Default cloud sandbox" })).not.toBeInTheDocument();
			expect(screen.getByRole("switch", { name: "Suggest Orchestrator Cloud when this computer is busy" })).toBeChecked();
		});
	});

	// Bring-your-own compute follows the Coder flow: the org's own compute
	// connections are default cloud sandboxes beside the built-in providers.
	describe("with the org's own compute", () => {
		const connection = (overrides: Record<string, unknown> = {}) => ({
			id: "c-1", provider: "daytona", label: "Team Daytona", config: {}, createdAt: "2026-12-05T00:00:00Z",
			validation: { state: "valid", checkedAt: null }, prepare: { state: "ready", updatedAt: null, required: true },
			sessionsActive: 0, usable: true, ...overrides,
		});
		beforeEach(() => {
			Object.assign(mocks.offering, { byoCompute: true, defaultComputeConnectionId: null });
			mocks.connections = [
				connection(),
				connection({ id: "c-2", label: "Daytona lab", prepare: { state: "none", updatedAt: null, required: true }, usable: false }),
				connection({ id: "c-coder", provider: "coder", label: "Acme Coder", readOnly: true }),
			];
		});

		it("lists each connection beside the built-in sandboxes, one that is not ready disabled", async () => {
			renderRow();
			await userEvent.click(screen.getByRole("button", { name: "Default cloud sandbox" }));
			expect(screen.getByRole("menuitem", { name: "Dev workspace (Coder)" })).toBeInTheDocument();
			expect(screen.getByRole("menuitem", { name: "Orchestrator VM" })).toBeInTheDocument();
			expect(screen.getByRole("menuitem", { name: "Team Daytona (Daytona)" })).not.toHaveAttribute("aria-disabled", "true");
			expect(screen.getByRole("menuitem", { name: "Daytona lab (Daytona, not ready)" })).toHaveAttribute("aria-disabled", "true");
			// The listed Coder connection is the built-in Coder provider, not a second entry.
			expect(screen.queryByRole("menuitem", { name: /Acme Coder/ })).toBeNull();
		});

		it("makes a connection the org's default with the new body, and reads the offering again", async () => {
			mocks.client.putOrgDefaultComputeConnection.mockResolvedValue({});
			const { invalidate } = renderRow();
			await userEvent.click(screen.getByRole("button", { name: "Default cloud sandbox" }));
			await userEvent.click(screen.getByRole("menuitem", { name: "Team Daytona (Daytona)" }));
			await waitFor(() => expect(mocks.client.putOrgDefaultComputeConnection).toHaveBeenCalledWith("org-1", "c-1"));
			expect(mocks.client.putOrgSandboxProvider).not.toHaveBeenCalled();
			await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["cloud-me"] }));
		});

		it("shows the connection that is the default, and goes back to a built-in sandbox", async () => {
			mocks.offering.defaultComputeConnectionId = "c-1";
			mocks.client.putOrgSandboxProvider.mockResolvedValue({});
			renderRow();
			const trigger = screen.getByRole("button", { name: "Default cloud sandbox" });
			expect(trigger).toHaveTextContent("Team Daytona (Daytona)");
			await userEvent.click(trigger);
			// Coder is still the stored built-in provider; choosing it clears the connection.
			await userEvent.click(screen.getByRole("menuitem", { name: "Dev workspace (Coder)" }));
			await waitFor(() => expect(mocks.client.putOrgSandboxProvider).toHaveBeenCalledWith("org-1", "coder"));
		});

		it("says why the control plane refused a connection", async () => {
			mocks.client.putOrgDefaultComputeConnection.mockRejectedValue(new CloudCpError("Prepare the compute account before starting sessions on it.", { status: 409, code: "COMPUTE_NOT_PREPARED" }));
			renderRow();
			await userEvent.click(screen.getByRole("button", { name: "Default cloud sandbox" }));
			await userEvent.click(screen.getByRole("menuitem", { name: "Team Daytona (Daytona)" }));
			expect(await screen.findByRole("alert")).toHaveTextContent("Prepare the compute account before starting sessions on it.");
		});

		// The control plane answers a member with ORG_ADMIN_REQUIRED for a built-in choice too.
		it("says why the control plane refused the person's role", async () => {
			mocks.offering.defaultComputeConnectionId = "c-1";
			mocks.client.putOrgSandboxProvider.mockRejectedValue(new CloudCpError("Only organization owners and admins can change the default cloud sandbox.", { status: 403, code: "ORG_ADMIN_REQUIRED" }));
			renderRow();
			await userEvent.click(screen.getByRole("button", { name: "Default cloud sandbox" }));
			await userEvent.click(screen.getByRole("menuitem", { name: "Orchestrator VM" }));
			expect(await screen.findByRole("alert")).toHaveTextContent("Only organization owners and admins can change the default cloud sandbox.");
		});

		// A connection deleted meanwhile, or own compute turned off: the menu is read again.
		it("reads the menu again when the connection is gone", async () => {
			mocks.client.putOrgDefaultComputeConnection.mockRejectedValue(new CloudCpError("The requested resource was not found.", { status: 404, code: "not_found" }));
			const { invalidate } = renderRow();
			await userEvent.click(screen.getByRole("button", { name: "Default cloud sandbox" }));
			await userEvent.click(screen.getByRole("menuitem", { name: "Team Daytona (Daytona)" }));
			expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save the default sandbox. Try again.");
			expect(invalidate).toHaveBeenCalledWith({ queryKey: ["cloud-compute-connections"] });
			expect(invalidate).toHaveBeenCalledWith({ queryKey: ["cloud-me"] });
		});

		it("is read-only for members who are not admins", () => {
			mocks.offering.canManageBilling = false;
			renderRow();
			expect(screen.getByRole("button", { name: "Default cloud sandbox" })).toBeDisabled();
			expect(screen.getByText("Only organization admins can change this.")).toBeInTheDocument();
		});

		it("shows the section for a single-provider org once it has a connection", () => {
			Object.assign(mocks.offering, { providers: ["freestyle"], defaultProvider: "freestyle", offersProviderChoice: false });
			renderRow(DefaultCloudSandboxSection);
			expect(screen.getByRole("heading", { name: "Cloud" })).toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Default cloud sandbox" })).toBeEnabled();
		});

		it("lists no connection from a control plane that cannot make one the default", async () => {
			Object.assign(mocks.offering, { providers: ["freestyle"], defaultProvider: "freestyle", offersProviderChoice: false, defaultComputeConnectionId: undefined });
			renderRow(DefaultCloudSandboxSection);
			expect(screen.getByRole("heading", { name: "Cloud" })).toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "Default cloud sandbox" })).not.toBeInTheDocument();
		});
	});
});


describe("CloudOffloadSettingRows", () => {
	const settingsWith = (cloudOffload?: { enabled: boolean; maxCloudWorkers: number }) => ({ defaultSessionMode: "chat", chatHarnesses: [], cloudOffload });
	let patch: ReturnType<typeof vi.fn>;

	function renderOffload(cloudOffload?: { enabled: boolean; maxCloudWorkers: number }) {
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: settingsWith(cloudOffload), error: undefined, response: new Response() } as never);
		patch = vi.fn().mockResolvedValue({ data: settingsWith(cloudOffload), error: undefined, response: new Response() });
		vi.spyOn(apiClient, "PATCH").mockImplementation(patch as never);
		renderRow(CloudOffloadSettingRows);
	}

	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		vi.restoreAllMocks();
	});

	it("is hidden on a daemon that predates the setting", async () => {
		renderOffload(undefined);
		await waitFor(() => expect(apiClient.GET).toHaveBeenCalled());
		expect(screen.queryByRole("switch", { name: "Let my orchestrators use Orchestrator Cloud when this computer is busy" })).not.toBeInTheDocument();
	});

	it("turns offload on from the app, and asks the limit only while on", async () => {
		renderOffload({ enabled: false, maxCloudWorkers: 2 });
		const toggle = await screen.findByRole("switch", { name: "Let my orchestrators use Orchestrator Cloud when this computer is busy" });
		expect(toggle).not.toBeChecked();
		expect(screen.queryByRole("button", { name: "Cloud workers at once" })).not.toBeInTheDocument();
		await userEvent.click(toggle);
		await waitFor(() => expect(patch).toHaveBeenCalledWith("/api/v1/settings/cloud-offload", { body: { enabled: true, source: "app" } }));
	});

	it("saves a new cloud worker limit", async () => {
		renderOffload({ enabled: true, maxCloudWorkers: 2 });
		const limit = await screen.findByRole("button", { name: "Cloud workers at once" });
		expect(limit).toHaveTextContent("2");
		await userEvent.click(limit);
		await userEvent.click(screen.getByRole("menuitem", { name: "4" }));
		await waitFor(() => expect(patch).toHaveBeenCalledWith("/api/v1/settings/cloud-offload", { body: { maxCloudWorkers: 4, source: "app" } }));
	});
});
