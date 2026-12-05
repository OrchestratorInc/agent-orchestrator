import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import { CloudCpError, type CloudCpComputeConnection, type CloudCpComputeProvider } from "../../lib/cloud-cp";
import { useUiStore } from "../../stores/ui-store";
import { cn } from "../../lib/utils";
import { buttonVariants } from "../ui/button";
import { ComputeSettingsSection } from "./ComputeSettingsSection";

const mocks = vi.hoisted(() => ({
	client: {
		listComputeProviders: vi.fn(),
		listComputeConnections: vi.fn(),
		createComputeConnection: vi.fn(),
		updateComputeConnection: vi.fn(),
		deleteComputeConnection: vi.fn(),
		validateComputeConnection: vi.fn(),
		prepareComputeConnection: vi.fn(),
	},
	offering: { byoCompute: true, customCoder: false } as { byoCompute: boolean; customCoder: boolean },
	coder: { data: null as unknown },
	telemetry: {
		reportComputeConnectionAdded: vi.fn(),
		reportComputeConnectionValidated: vi.fn(),
		reportComputeConnectionPrepared: vi.fn(),
		reportComputeConnectionFailed: vi.fn(),
	},
}));

vi.mock("../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true }) }));
vi.mock("../../lib/cloud-session", () => ({ useCloudSession: () => ({ status: "authenticated" }) }));
vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: mocks.client, ready: true, baseUrl: "https://cp.test" }) }));
vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org-1", role: "admin" } }) }));
vi.mock("../../hooks/useCloudOffering", () => ({ useCloudOffering: () => mocks.offering }));
vi.mock("../../hooks/useOrgCoderConfig", () => ({ useOrgCoderConfig: () => mocks.coder }));
vi.mock("../../lib/cloud-telemetry", () => mocks.telemetry);

const daytona: CloudCpComputeProvider = {
	type: "daytona",
	label: "Daytona",
	capabilities: { pause: true, snapshot: true, maxLifetimeMinutes: null, regions: ["us", "eu"], sizes: [], gpu: false },
	fields: [
		{ key: "apiKey", label: "API key", kind: "secret", required: true },
		{ key: "apiUrl", label: "API URL", kind: "url", required: false, help: "Only for a self-hosted Daytona." },
		{ key: "target", label: "Region", kind: "select", required: true, options: [{ value: "us", label: "US" }, { value: "eu", label: "EU" }] },
	],
};
const e2b: CloudCpComputeProvider = {
	type: "e2b",
	label: "E2B",
	capabilities: { pause: true, snapshot: false, maxLifetimeMinutes: 1440, regions: [], sizes: [], gpu: false, requiresPrepare: false },
	fields: [{ key: "apiKey", label: "API key", kind: "secret", required: true }],
};

function connection(overrides: Partial<CloudCpComputeConnection> = {}): CloudCpComputeConnection {
	return {
		id: "c-1",
		provider: "daytona",
		label: "Team Daytona",
		config: { target: "us" },
		createdAt: "2026-12-04T00:00:00Z",
		validation: { state: "valid", checkedAt: "2026-12-04T00:01:00Z" },
		prepare: { state: "ready", updatedAt: "2026-12-04T00:02:00Z" },
		sessionsActive: 0,
		...overrides,
	};
}

function renderSection() {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={queryClient}>
			<ComputeSettingsSection />
		</QueryClientProvider>,
	);
	return queryClient;
}

function row(label: string) {
	return screen.getByText(label).closest<HTMLElement>(".settings-row-bar")!;
}

describe("ComputeSettingsSection", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		for (const fn of Object.values(mocks.client)) fn.mockReset();
		for (const fn of Object.values(mocks.telemetry)) fn.mockReset();
		mocks.offering = { byoCompute: true, customCoder: false };
		mocks.coder = { data: null };
		mocks.client.listComputeProviders.mockResolvedValue({ providers: [daytona, e2b] });
		mocks.client.listComputeConnections.mockResolvedValue({ connections: [] });
		useUiStore.setState({ settingsModal: null });
	});

	it("reads nothing and lists nothing without byo_compute", async () => {
		mocks.offering = { byoCompute: false, customCoder: false };
		renderSection();
		await act(async () => {});
		expect(mocks.client.listComputeConnections).not.toHaveBeenCalled();
		expect(mocks.client.listComputeProviders).not.toHaveBeenCalled();
	});

	it("says sessions run on the Orchestrator VM while nothing is connected", async () => {
		renderSection();
		expect(await screen.findByText("No connections yet. Sessions run on the Orchestrator VM.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Add connection" })).toBeEnabled();
	});

	// The heading's action is a ghost button (SettingsSection's contract); a filled
	// primary pill read as shifted left of the rows under it.
	it("draws Add connection as the heading's ghost action, overhanging by its padding", async () => {
		renderSection();
		const add = await screen.findByRole("button", { name: "Add connection" });
		expect(add.className).toBe(cn(buttonVariants({ variant: "ghost", size: "sm", className: "gap-1.5 -mr-2.5" })));
		expect(add).toHaveClass("-mr-2.5");
	});

	it("lists each connection with its provider, state and active sessions", async () => {
		mocks.client.listComputeConnections.mockResolvedValue({ connections: [
			connection({ sessionsActive: 2 }),
			connection({ id: "c-2", label: "Staging", validation: { state: "unvalidated", checkedAt: null }, prepare: { state: "none", updatedAt: null } }),
			connection({ id: "c-3", label: "Old key", validation: { state: "invalid", checkedAt: "2026-12-04T00:00:00Z", errorCode: "unauthorized" }, prepare: { state: "none", updatedAt: null } }),
			connection({ id: "c-4", label: "Building", prepare: { state: "running", updatedAt: "2026-12-04T00:00:00Z", percent: 40 } }),
			connection({ id: "c-5", label: "Fresh", prepare: { state: "none", updatedAt: null } }),
			connection({ id: "c-6", label: "Broken build", prepare: { state: "failed", updatedAt: "2026-12-04T00:00:00Z", errorCode: "quota_exceeded" } }),
			connection({ id: "c-7", provider: "e2b", label: "E2B team", prepare: { state: "none", updatedAt: null } }),
		] });
		renderSection();
		await screen.findByText("Team Daytona");
		expect(row("Team Daytona")).toHaveTextContent("Daytona · Ready · 2 active sessions");
		expect(row("Staging")).toHaveTextContent("Not checked");
		expect(within(row("Staging")).getByRole("button", { name: "Validate" })).toBeInTheDocument();
		expect(within(row("Old key")).getByRole("alert")).toHaveTextContent("Not valid: invalid key");
		expect(within(row("Old key")).getByRole("button", { name: "Rotate key" })).toBeInTheDocument();
		expect(within(row("Building")).getByRole("status")).toHaveTextContent("Preparing account, 40%");
		expect(row("Fresh")).toHaveTextContent("Account not prepared");
		expect(within(row("Fresh")).getByRole("button", { name: "Prepare account" })).toBeInTheDocument();
		expect(within(row("Broken build")).getByRole("alert")).toHaveTextContent("Preparing failed: quota exceeded");
		expect(within(row("Broken build")).getByRole("button", { name: "Prepare again" })).toBeInTheDocument();
		// A provider that needs no preparation is ready once its key checks out.
		expect(row("E2B team")).toHaveTextContent("E2B · Ready");
		// A ready connection needs no next step; its count is in the text, not on a button.
		expect(within(row("Team Daytona")).queryByRole("button", { name: /Validate|Prepare|Rotate/ })).toBeNull();
	});

	it("adds a connection from the provider's fields, keeps keys masked, and checks it at once", async () => {
		const created = connection({ validation: { state: "unvalidated", checkedAt: null }, prepare: { state: "none", updatedAt: null } });
		mocks.client.createComputeConnection.mockResolvedValue(created);
		mocks.client.validateComputeConnection.mockResolvedValue({ ...created, validation: { state: "valid", checkedAt: "2026-12-04T00:05:00Z" } });
		renderSection();
		await userEvent.click(await screen.findByRole("button", { name: "Add connection" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("Sessions on it run in your account, on your bill. Orchestration uses usage credits.")).toBeInTheDocument();
		const connect = within(dialog).getByRole("button", { name: "Connect" });
		expect(connect).toBeDisabled();
		const key = within(dialog).getByLabelText("API key");
		expect(key).toHaveAttribute("type", "password");
		expect(key).toHaveAttribute("autocomplete", "off");
		expect(within(dialog).getByText("Only for a self-hosted Daytona.")).toBeInTheDocument();
		await userEvent.type(within(dialog).getByLabelText("Name"), "Team Daytona");
		await userEvent.type(key, "dtn-secret");
		await userEvent.click(within(dialog).getByRole("button", { name: "Region" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "EU" }));
		await waitFor(() => expect(connect).toBeEnabled());
		await userEvent.click(connect);
		await waitFor(() => expect(mocks.client.createComputeConnection).toHaveBeenCalledWith("org-1", {
			provider: "daytona",
			label: "Team Daytona",
			config: { target: "eu" },
			secrets: { apiKey: "dtn-secret" },
		}));
		await waitFor(() => expect(mocks.client.validateComputeConnection).toHaveBeenCalledWith("org-1", "c-1"));
		expect(mocks.telemetry.reportComputeConnectionAdded).toHaveBeenCalledWith("daytona");
		await waitFor(() => expect(mocks.telemetry.reportComputeConnectionValidated).toHaveBeenCalledWith("daytona", true, undefined));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		// The key never shows anywhere on the page.
		expect(document.body.textContent).not.toContain("dtn-secret");
	});

	it("names the provider when no name is given, and keeps a refused add in the dialog", async () => {
		mocks.client.createComputeConnection.mockRejectedValue(new CloudCpError("ORG_ADMIN_REQUIRED", { status: 403, code: "ORG_ADMIN_REQUIRED" }));
		renderSection();
		await userEvent.click(await screen.findByRole("button", { name: "Add connection" }));
		const dialog = await screen.findByRole("dialog");
		await userEvent.click(within(dialog).getByRole("button", { name: "Provider" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "E2B" }));
		await userEvent.type(within(dialog).getByLabelText("API key"), "e2b-secret{Enter}");
		await waitFor(() => expect(mocks.client.createComputeConnection).toHaveBeenCalledWith("org-1", {
			provider: "e2b", label: "E2B", config: {}, secrets: { apiKey: "e2b-secret" },
		}));
		expect(await within(dialog).findByRole("alert")).toHaveTextContent("Only organization owners and admins can change compute.");
		expect(mocks.telemetry.reportComputeConnectionFailed).toHaveBeenCalledWith("e2b", "add", "ORG_ADMIN_REQUIRED");
	});

	it("prepares an account and reports it once the list shows it ready", async () => {
		const fresh = connection({ prepare: { state: "none", updatedAt: null } });
		mocks.client.listComputeConnections.mockResolvedValue({ connections: [fresh] });
		mocks.client.prepareComputeConnection.mockResolvedValue({ ...fresh, prepare: { state: "running", updatedAt: "2026-12-04T00:00:00Z" } });
		const queryClient = renderSection();
		await userEvent.click(await screen.findByRole("button", { name: "Prepare account" }));
		await waitFor(() => expect(mocks.client.prepareComputeConnection).toHaveBeenCalledWith("org-1", "c-1"));
		expect(mocks.telemetry.reportComputeConnectionPrepared).not.toHaveBeenCalled();
		mocks.client.listComputeConnections.mockResolvedValue({ connections: [{ ...fresh, prepare: { state: "ready", updatedAt: "2026-12-04T00:10:00Z" } }] });
		await act(async () => { await queryClient.refetchQueries(); });
		await waitFor(() => expect(row("Team Daytona")).toHaveTextContent("Ready"));
		expect(mocks.telemetry.reportComputeConnectionPrepared).toHaveBeenCalledTimes(1);
		expect(mocks.telemetry.reportComputeConnectionPrepared).toHaveBeenCalledWith("daytona");
	});

	it("rotates a key without ever reading the stored one, then checks the new one", async () => {
		let current = connection({ validation: { state: "invalid", checkedAt: "2026-12-04T00:00:00Z", errorCode: "unauthorized" } });
		// The control plane's list answers with the connection as it is now.
		mocks.client.listComputeConnections.mockImplementation(async () => ({ connections: [current] }));
		mocks.client.updateComputeConnection.mockImplementation(async () => (current = { ...current, validation: { state: "unvalidated", checkedAt: null } }));
		mocks.client.validateComputeConnection.mockImplementation(async () => (current = { ...current, validation: { state: "valid", checkedAt: "2026-12-04T00:05:00Z" } }));
		renderSection();
		await userEvent.click(await screen.findByRole("button", { name: "Rotate key" }));
		const dialog = await screen.findByRole("dialog", { name: "Rotate key for Team Daytona" });
		const key = within(dialog).getByLabelText("API key");
		expect(key).toHaveValue("");
		expect(key).toHaveAttribute("placeholder", "Stored");
		expect(within(dialog).getByRole("button", { name: "Save key" })).toBeDisabled();
		await userEvent.type(key, "fresh-key");
		await userEvent.click(within(dialog).getByRole("button", { name: "Save key" }));
		await waitFor(() => expect(mocks.client.updateComputeConnection).toHaveBeenCalledWith("org-1", "c-1", { secrets: { apiKey: "fresh-key" } }));
		await waitFor(() => expect(mocks.client.validateComputeConnection).toHaveBeenCalledWith("org-1", "c-1"));
		await waitFor(() => expect(row("Team Daytona")).toHaveTextContent("Ready"));
	});

	it("reports a key the provider refuses on validate", async () => {
		let current = connection({ validation: { state: "unvalidated", checkedAt: null } });
		mocks.client.listComputeConnections.mockImplementation(async () => ({ connections: [current] }));
		mocks.client.validateComputeConnection.mockImplementation(async () => (current = { ...current, validation: { state: "invalid", checkedAt: "2026-12-04T00:05:00Z", errorCode: "quota_exceeded" } }));
		renderSection();
		await userEvent.click(await screen.findByRole("button", { name: "Validate" }));
		await waitFor(() => expect(within(row("Team Daytona")).getByRole("alert")).toHaveTextContent("Not valid: quota exceeded"));
		expect(mocks.telemetry.reportComputeConnectionValidated).toHaveBeenCalledWith("daytona", false, "quota_exceeded");
	});

	it("blocks deleting a connection sessions still run on", async () => {
		mocks.client.listComputeConnections.mockResolvedValue({ connections: [connection({ sessionsActive: 2 })] });
		renderSection();
		await userEvent.click(await screen.findByRole("button", { name: "More actions for Team Daytona" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete Team Daytona?" });
		expect(dialog).toHaveTextContent("2 sessions still run on it. End them first.");
		expect(within(dialog).getByRole("button", { name: "Delete" })).toBeDisabled();
		expect(mocks.client.deleteComputeConnection).not.toHaveBeenCalled();
	});

	it("deletes an unused connection", async () => {
		mocks.client.listComputeConnections.mockResolvedValue({ connections: [connection()] });
		mocks.client.deleteComputeConnection.mockResolvedValueOnce(undefined);
		renderSection();
		await userEvent.click(await screen.findByRole("button", { name: "More actions for Team Daytona" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete Team Daytona?" });
		expect(dialog).toHaveTextContent("Its key is deleted, and projects that use it go back to the Orchestrator VM.");
		mocks.client.listComputeConnections.mockResolvedValue({ connections: [] });
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await waitFor(() => expect(screen.queryByText("Team Daytona")).toBeNull());
		expect(mocks.client.deleteComputeConnection).toHaveBeenCalledWith("org-1", "c-1", undefined);
	});

	it("says so when sessions started on it meanwhile", async () => {
		mocks.client.listComputeConnections.mockResolvedValue({ connections: [connection()] });
		mocks.client.deleteComputeConnection.mockRejectedValueOnce(new CloudCpError("in use", { status: 409, code: "COMPUTE_CONNECTION_IN_USE" }));
		renderSection();
		await userEvent.click(await screen.findByRole("button", { name: "More actions for Team Daytona" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete Team Daytona?" });
		mocks.client.listComputeConnections.mockResolvedValue({ connections: [connection({ sessionsActive: 1 })] });
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
		await waitFor(() => expect(dialog).toHaveTextContent("1 session still runs on it. End it first."));
		expect(within(dialog).getByRole("button", { name: "Delete" })).toBeDisabled();
		expect(mocks.telemetry.reportComputeConnectionFailed).toHaveBeenCalledWith("daytona", "delete", "COMPUTE_CONNECTION_IN_USE");
	});

	// Review 2026-12-05: with no session running, the control plane still refuses
	// while ended sessions' sandboxes are in the account (forever, if the key was
	// revoked); the dialog said sessions run on it and had no way out.
	it("deletes anyway when only ended sessions' sandboxes are left in the account", async () => {
		mocks.client.listComputeConnections.mockResolvedValue({ connections: [connection()] });
		mocks.client.deleteComputeConnection
			.mockRejectedValueOnce(new CloudCpError("in use", { status: 409, code: "COMPUTE_CONNECTION_IN_USE" }))
			.mockResolvedValueOnce(undefined);
		renderSection();
		await userEvent.click(await screen.findByRole("button", { name: "More actions for Team Daytona" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete Team Daytona?" });
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
		await waitFor(() => expect(dialog).toHaveTextContent("No session runs on it, but sandboxes of ended sessions are still in your account. Delete anyway to leave them there."));
		expect(mocks.client.deleteComputeConnection).toHaveBeenNthCalledWith(1, "org-1", "c-1", undefined);
		mocks.client.listComputeConnections.mockResolvedValue({ connections: [] });
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete anyway" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(mocks.client.deleteComputeConnection).toHaveBeenNthCalledWith(2, "org-1", "c-1", { force: true });
	});

	// The control plane names the case (COMPUTE_CONNECTION_CLEANING_UP) and counts the sandboxes: no re-read.
	it("offers Delete anyway at once when the control plane says the account is still being cleaned up", async () => {
		mocks.client.listComputeConnections.mockResolvedValue({ connections: [connection()] });
		mocks.client.deleteComputeConnection
			.mockRejectedValueOnce(new CloudCpError("cleaning up", { status: 409, code: "COMPUTE_CONNECTION_CLEANING_UP", details: { sandboxesRemaining: 2 } }))
			.mockResolvedValueOnce(undefined);
		renderSection();
		await userEvent.click(await screen.findByRole("button", { name: "More actions for Team Daytona" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete Team Daytona?" });
		const reads = mocks.client.listComputeConnections.mock.calls.length;
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
		await waitFor(() => expect(dialog).toHaveTextContent("2 sandboxes of ended sessions are still being removed from your account. Delete anyway to leave them there."));
		expect(mocks.client.listComputeConnections.mock.calls.length).toBe(reads);
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete anyway" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(mocks.client.deleteComputeConnection).toHaveBeenNthCalledWith(2, "org-1", "c-1", { force: true });
	});

	// Review 2026-12-05: a control plane answers a member's change with a plain 403
	// "forbidden" about access to the org, not the contract's ORG_ADMIN_REQUIRED.
	it("says a refused change is for owners and admins, whatever the 403's code", async () => {
		mocks.client.listComputeConnections.mockResolvedValue({ connections: [connection({ validation: { state: "unvalidated", checkedAt: null } })] });
		mocks.client.validateComputeConnection.mockRejectedValue(new CloudCpError("You do not have access to this organization.", { status: 403, code: "forbidden" }));
		renderSection();
		await userEvent.click(await screen.findByRole("button", { name: "Validate" }));
		await waitFor(() => expect(row("Team Daytona")).toHaveTextContent("Only organization owners and admins can change compute."));
	});

	it("shows a Coder connection read-only, with the way to its own settings", async () => {
		mocks.offering = { byoCompute: true, customCoder: true };
		mocks.coder = { data: { baseUrl: "https://coder.test", tokenSet: true } };
		renderSection();
		const coderRow = (await screen.findByText("Managed in Coder settings")).closest<HTMLElement>(".settings-row-bar")!;
		expect(coderRow).toHaveTextContent("Coder");
		expect(within(coderRow).queryByRole("button", { name: /More actions/ })).toBeNull();
		await userEvent.click(within(coderRow).getByRole("button", { name: "Open Coder settings" }));
		expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global", section: "coder" });
		// A Coder connection alone is not "nothing connected".
		expect(screen.queryByText("No connections yet. Sessions run on the Orchestrator VM.")).toBeNull();
	});

	it("shows the Coder connection the control plane lists read-only, once", async () => {
		mocks.offering = { byoCompute: true, customCoder: true };
		mocks.coder = { data: { baseUrl: "https://coder.test", tokenSet: true } };
		mocks.client.listComputeConnections.mockResolvedValue({ connections: [
			connection(),
			connection({ id: "c-coder", provider: "coder", label: "Acme Coder", readOnly: true, usable: true }),
		] });
		renderSection();
		await screen.findByText("Team Daytona");
		expect(screen.getAllByText("Managed in Coder settings")).toHaveLength(1);
		const coderRow = screen.getByText("Acme Coder").closest<HTMLElement>(".settings-row-bar")!;
		expect(within(coderRow).queryByRole("button", { name: /More actions/ })).toBeNull();
		expect(within(coderRow).getByRole("button", { name: "Open Coder settings" })).toBeInTheDocument();
	});

	it("says the list could not load, and retries", async () => {
		mocks.client.listComputeConnections.mockRejectedValue(new Error("offline"));
		renderSection();
		// The list is asked for once more before it says so.
		expect(await screen.findByRole("alert", {}, { timeout: 5000 })).toHaveTextContent("Couldn't load connections.");
		mocks.client.listComputeConnections.mockResolvedValue({ connections: [connection()] });
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(await screen.findByText("Team Daytona")).toBeInTheDocument();
	});
});
