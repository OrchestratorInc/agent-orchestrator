import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../stores/ui-store";
import { appShortcutBus } from "../test/app-shortcut-bus";
import type { ProjectSettingsSaveState } from "./ProjectSettingsForm";
import { SettingsDialog } from "./SettingsPageTestHarness";
import { TooltipProvider } from "./ui/tooltip";
import { globalSettingsItemsFor, teamsPageFor, type TeamsPage, visibleGlobalSettings } from "./settings/settingsCatalog";
import { CloudCpError } from "../lib/cloud-cp";

vi.mock("./NotificationCenter", () => ({ NotificationCenter: () => <button type="button" aria-label="Notifications" /> }));

const { getMock, putMock, postMock, cloudProjectsState, localWorkspacesState } = vi.hoisted(() => ({
	getMock: vi.fn(),
	putMock: vi.fn(),
	postMock: vi.fn(),
	cloudProjectsState: {
		data: [] as Array<{ id: string; orgId?: string; displayName: string; orchestratorMode?: "v1" | "v2"; identity?: { name: string } }> | undefined,
		isLoading: false,
		isError: false,
		error: null as Error | null,
		refetch: vi.fn(),
	},
	localWorkspacesState: { ids: [] as string[] },
}));

vi.mock("../lib/api-client", () => ({
	apiClient: { GET: getMock, PUT: putMock, POST: postMock },
	apiErrorCode: (error: { code?: string }) => error?.code,
	apiErrorMessage: () => "request failed",
	hasTrustedApiBaseUrl: () => true,
}));

vi.mock("./ProjectSettingsForm", () => ({
	ProjectSettingsForm: ({
		cloudOrgId,
		onSaveState,
	}: {
		cloudOrgId?: string;
		onSaveState?: (state: ProjectSettingsSaveState) => void;
	}) => (
		<>
			{cloudOrgId ? <div data-testid="cloud-project-settings">{cloudOrgId}</div> : null}
			<button
				type="button"
				onClick={() =>
					onSaveState?.({
						phase: "pending",
					})
				}
			>
				Start pending save
			</button>
			<button
				type="button"
				onClick={() =>
					onSaveState?.({
						phase: "failed",
						error: "Display name must be 100 characters or fewer",
					})
				}
			>
				Trigger failed save
			</button>
			<button type="button" onClick={() => onSaveState?.({ phase: "saved" })}>
				Complete save
			</button>
			<button type="button" onClick={() => onSaveState?.({ phase: "pending", dirty: true, unsaveable: true, requestPending: true })}>
				Start request with invalid draft
			</button>
			<button type="button" onClick={() => onSaveState?.({ phase: "saving", dirty: true, unsaveable: true })}>
				Start saving invalid draft
			</button>
		</>
	),
}));

vi.mock("./GlobalSettingsForm", () => ({
	GlobalSettingsForm: ({ focusAgentId, hostId, harnessView, onHarnessViewChange, section }: { focusAgentId?: string; hostId?: string; harnessView?: string; onHarnessViewChange?: (view: "local" | "cloud") => void; section: string }) => (
		<>
			<div data-focus-agent={focusAgentId} data-host={hostId} data-harness-view={harnessView} data-testid="global-settings-section">{section}</div>
			{section === "harness" ? <button onClick={() => onHarnessViewChange?.("local")} type="button">Pick local agents</button> : null}
			{section === "general" ? <div className="settings-row-bar" data-testid="copy-on-select-row"><span>Copy on select</span><button type="button">Toggle copy on select</button></div> : null}
		</>
	),
}));

// Cloud projects come from the control plane; none by default, so the
// local-daemon form stays in play unless a test seeds one.
vi.mock("../hooks/useWorkspaceQuery", () => ({
	useCloudProjectsQuery: () => cloudProjectsState,
	workspaceQueryOptions: {
		queryKey: ["workspaces"],
		queryFn: () => Promise.resolve(localWorkspacesState.ids.map((id: string) => ({ id }))),
	},
}));

// Project settings › Sharing shows the whole project's sharing panel on the
// page; the panel has its own suites.
vi.mock("./ShareSessionDialog", () => ({
	ShareSessionDialog: () => <div role="dialog" data-testid="share-dialog" />,
	ProjectSharePanel: (props: { orgId: string; projectId: string; people?: boolean }) => (
		<div data-testid="project-share-panel" data-org={props.orgId} data-project={props.projectId} data-people={String(props.people)} />
	),
}));

vi.mock("./ProjectScriptsSettings", () => ({
	ProjectScriptsSettings: ({ projectId }: { projectId: string }) => <div data-testid="project-scripts-settings">{projectId}</div>,
	CloudProjectScriptsSettings: ({ projectId, cloudOrgId }: { projectId: string; cloudOrgId: string }) => <div data-testid="cloud-project-scripts-settings">{cloudOrgId}/{projectId}</div>,
}));

vi.mock("./ProjectInstructionsSettings", () => ({
	ProjectInstructionsSettings: ({ projectId, onSaveState }: { projectId: string; onSaveState?: (state: { phase: string; dirty?: boolean }) => void }) => (
		<div data-testid="project-instructions-settings">
			{projectId}
			<button type="button" onClick={() => onSaveState?.({ phase: "idle", dirty: true })}>Mark instructions dirty</button>
			<button type="button" onClick={() => onSaveState?.({ phase: "saved", dirty: false })}>Mark instructions clean</button>
		</div>
	),
}));

// The dialog reads the cloud gate to decide whether the Cloud nav page exists;
// mocked so these tests need no QueryClientProvider (same pattern as Sidebar).
// Cloud is off unless a test turns it on (then the org can share, as for Teams).
const teamsGate = vi.hoisted(() => ({ cloudEnabled: false, teams: true, myTeamsAsked: [] as boolean[], secretsOrgs: [] as string[] }));
const signIns = vi.hoisted(() => ({ asked: false, kept: undefined as { id: string; name: string }[] | undefined, remove: vi.fn() }));
vi.mock("../hooks/useCloudGate", () => ({
	useCloudGate: () => ({ cloudEnabled: teamsGate.cloudEnabled, localEnabled: true }),
}));

// The dialog reads the org's offering to gate the Coder and Upgrade pages.
// Nothing resolved here (signed out), so neither page is visible.
vi.mock("../hooks/useCloudOffering", () => ({
	useCloudOffering: (_enabled?: boolean, forOrgId?: string) => {
		const orgId = forOrgId || "org-1";
		return { customCoder: false, selfServeBilling: false, ...(teamsGate.cloudEnabled ? { loaded: true, features: ["share", ...(teamsGate.secretsOrgs.includes(orgId) ? ["secrets"] : [])], org: { id: orgId } } : {}) };
	},
}));

vi.mock("../hooks/useSavedSignIns", () => ({
	useSavedSignIns: (_orgId: string, _projectId: string, enabled = true) => {
		signIns.asked ||= enabled;
		const kept = enabled ? signIns.kept : undefined;
		return {
			client: { deleteSavedSignIns: signIns.remove }, ready: true, userId: "user-1", queryKey: ["cloud-saved-sign-ins"],
			list: { isLoading: false, isPending: false, isError: kept === undefined, data: kept && { signIns: kept.map((one) => ({ kind: "website", expiresAt: "2026-02-01T00:00:00Z", sessions: [], ...one })) } },
		};
	},
}));
vi.mock("./settings/SecretsSection", () => ({
	SecretsSection: ({ orgId, scope }: { orgId: string; scope: { projectId: string } }) => <div data-testid="secrets-section">{orgId}/{scope.projectId}</div>,
}));
vi.mock("../hooks/useTeamsEnabled", () => ({ useTeamsEnabled: () => teamsGate.teams }));
vi.mock("../hooks/useTeams", async (importOriginal) => ({
	...await importOriginal<typeof import("../hooks/useTeams")>(),
	useMyTeams: (enabled: boolean) => {
		teamsGate.myTeamsAsked.push(enabled);
		return { isPending: false, error: null, data: [] };
	},
}));
vi.mock("../lib/cloud-session", () => ({
	useCloudSession: () => ({ status: "unauthenticated", session: null }),
}));

describe("SettingsDialog", () => {
	beforeEach(() => {
		getMock.mockReset().mockResolvedValue({ data: { status: "ok", project: { id: "proj-1", name: "Example", config: { env: { EXISTING: "old" } } } } });
		putMock.mockReset().mockResolvedValue({ data: { status: "ok" } });
		postMock.mockReset().mockResolvedValue({ data: { operationId: "login-1", status: "cancelled" } });
		useUiStore.setState({ developerMode: false, settingsModal: null, navigationGestures: true });
		cloudProjectsState.data = [];
		teamsGate.secretsOrgs = [];
		signIns.asked = false;
		signIns.kept = undefined;
		signIns.remove.mockReset().mockResolvedValue({ signIns: [] });
		cloudProjectsState.isLoading = false;
		cloudProjectsState.isError = false;
		cloudProjectsState.error = null;
		cloudProjectsState.refetch.mockReset();
		localWorkspacesState.ids = [];
		teamsGate.cloudEnabled = false;
		teamsGate.teams = true;
		teamsGate.myTeamsAsked = [];
	});

	it("lists Teams where the workspace can share, in a build with Teams", async () => {
		teamsGate.cloudEnabled = true;
		useUiStore.getState().openGlobalSettings();
		renderSettingsDialog();
		const nav = await screen.findByRole("navigation", { name: "Settings sections" });
		expect(within(nav).getByRole("button", { name: "Teams" })).toBeInTheDocument();
		expect(teamsGate.myTeamsAsked).toContain(true);
	});

	it("has no Teams page in a build without Teams, and never asks for the person's teams", async () => {
		teamsGate.cloudEnabled = true;
		teamsGate.teams = false;
		useUiStore.getState().openGlobalSettings();
		renderSettingsDialog();
		const nav = await screen.findByRole("navigation", { name: "Settings sections" });
		expect(within(nav).queryByRole("button", { name: "Teams" })).toBeNull();
		expect(teamsGate.myTeamsAsked.length).toBeGreaterThan(0);
		expect(teamsGate.myTeamsAsked).not.toContain(true);
	});

	afterEach(() => vi.restoreAllMocks());

	function settingsTree(props: { routedProjectIsCloud?: boolean } = {}, queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
		return <QueryClientProvider client={queryClient}><TooltipProvider><SettingsDialog {...props} /></TooltipProvider></QueryClientProvider>;
	}

	function renderSettingsDialog(props: { routedProjectIsCloud?: boolean } = {}) {
		return render(settingsTree(props));
	}

	async function swipeSettings(direction: "back" | "forward", target = screen.getByTestId("settings-page")) {
		fireEvent.wheel(target, { deltaX: direction === "back" ? -150 : 150, deltaMode: 0 });
		await act(() => new Promise((resolve) => setTimeout(resolve, 160)));
	}

	it("swipes through visited global sections, then returns to the app", async () => {
		useUiStore.getState().openGlobalSettings();
		renderSettingsDialog();
		await screen.findByTestId("settings-page");
		const sections = within(screen.getByRole("navigation", { name: "Settings sections" })).getAllByRole("button");
		await userEvent.click(sections[1]);
		await userEvent.click(sections[2]);
		await swipeSettings("back");
		expect(sections[1]).toHaveAttribute("aria-current", "page");
		await swipeSettings("forward");
		expect(sections[2]).toHaveAttribute("aria-current", "page");
		await swipeSettings("back");
		await swipeSettings("back");
		expect(sections[0]).toHaveAttribute("aria-current", "page");
		await swipeSettings("back");
		expect(useUiStore.getState().settingsModal).toBeNull();
	});

	it("discards forward section history after a new selection and resets on reopen", async () => {
		useUiStore.getState().openGlobalSettings();
		renderSettingsDialog();
		await screen.findByTestId("settings-page");
		const sections = within(screen.getByRole("navigation", { name: "Settings sections" })).getAllByRole("button");
		await userEvent.click(sections[1]);
		await userEvent.click(sections[2]);
		await swipeSettings("back");
		await userEvent.click(sections[3]);
		await swipeSettings("forward");
		expect(sections[3]).toHaveAttribute("aria-current", "page");
		act(() => { useUiStore.getState().closeSettings(); useUiStore.getState().openGlobalSettings(); });
		await swipeSettings("forward");
		expect(sections[0]).toHaveAttribute("aria-current", "page");
		await swipeSettings("back");
		expect(useUiStore.getState().settingsModal).toBeNull();
	});

	it("swipes through project sections and waits for an in-flight save before leaving", async () => {
		useUiStore.getState().openProjectSettings("proj-1");
		renderSettingsDialog();
		const dialog = await screen.findByRole("dialog");
		await userEvent.click(screen.getByRole("button", { name: "Agents" }));
		await swipeSettings("back", dialog);
		expect(screen.getByRole("button", { name: "General" })).toHaveAttribute("aria-current", "page");
		await swipeSettings("forward", dialog);
		expect(screen.getByRole("button", { name: "Agents" })).toHaveAttribute("aria-current", "page");
		await userEvent.click(screen.getByRole("button", { name: "Start pending save" }));
		await swipeSettings("back", dialog);
		expect(screen.getByRole("button", { name: "Agents" })).toHaveAttribute("aria-current", "page");
		await userEvent.click(screen.getByRole("button", { name: "Complete save" }));
		await swipeSettings("back", dialog);
		await swipeSettings("back", dialog);
		expect(useUiStore.getState().settingsModal).toBeNull();
	});

	it("discards invalid environment drafts when swiping back or forward between sections", async () => {
		useUiStore.getState().openProjectSettings("proj-1");
		renderSettingsDialog();
		const dialog = await screen.findByRole("dialog");
		await userEvent.click(screen.getByRole("button", { name: "Environment" }));
		fireEvent.change(await screen.findByLabelText("Name 1"), { target: { value: "BAD-NAME" } });
		await swipeSettings("back", dialog);
		expect(screen.getByRole("button", { name: "General" })).toHaveAttribute("aria-current", "page");
		await swipeSettings("forward", dialog);
		expect(await screen.findByLabelText("Name 1")).toHaveValue("EXISTING");

		await userEvent.click(screen.getByRole("button", { name: "Agents" }));
		await swipeSettings("back", dialog);
		fireEvent.change(await screen.findByLabelText("Name 1"), { target: { value: "BAD-NAME" } });
		await swipeSettings("forward", dialog);
		expect(screen.getByRole("button", { name: "Agents" })).toHaveAttribute("aria-current", "page");
		await swipeSettings("back", dialog);
		expect(await screen.findByLabelText("Name 1")).toHaveValue("EXISTING");
		expect(putMock).not.toHaveBeenCalled();
	});

	it("closes on a back swipe from the initial section with an invalid environment draft", async () => {
		useUiStore.getState().openProjectSettings("proj-1", { section: "environment" });
		renderSettingsDialog();
		const dialog = await screen.findByRole("dialog");
		fireEvent.change(await screen.findByLabelText("Name 1"), { target: { value: "BAD-NAME" } });
		await swipeSettings("back", dialog);
		expect(useUiStore.getState().settingsModal).toBeNull();
		expect(putMock).not.toHaveBeenCalled();
	});

	it("shows General for a page this project does not offer, as an in-app link to Sharing on a local project asks", async () => {
		useUiStore.getState().openProjectSettings("proj-1", { section: "sharing" });
		renderSettingsDialog();
		await screen.findByRole("dialog");
		expect(await screen.findByRole("button", { name: "General" })).toHaveAttribute("aria-current", "page");
		expect(screen.queryByRole("button", { name: "Sharing" })).toBeNull();
	});

	it.each(["Start request with invalid draft", "Start saving invalid draft"])("blocks swipes for %s", async (saveAction) => {
		useUiStore.getState().openProjectSettings("proj-1");
		renderSettingsDialog();
		const dialog = await screen.findByRole("dialog");
		await userEvent.click(screen.getByRole("button", { name: "Agents" }));
		await swipeSettings("back", dialog);
		await userEvent.click(screen.getByRole("button", { name: saveAction }));
		await swipeSettings("forward", dialog);
		expect(screen.getByRole("button", { name: "General" })).toHaveAttribute("aria-current", "page");
		await swipeSettings("back", dialog);
		expect(useUiStore.getState().settingsModal).not.toBeNull();
	});

	it("offers setup and cleanup through one local Scripts page", async () => {
		useUiStore.getState().openProjectSettings("proj-1");
		renderSettingsDialog();
		await userEvent.click(await screen.findByRole("button", { name: "Scripts" }));
		expect(screen.getByTestId("project-scripts-settings")).toHaveTextContent("proj-1");
		expect(screen.queryByRole("button", { name: "Workspace setup" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Workspace cleanup" })).not.toBeInTheDocument();
	});

	it("gates the local Instructions page behind Developer mode and the Project instructions flag", async () => {
		useUiStore.setState({ developerMode: false, projectInstructions: false });
		useUiStore.getState().openProjectSettings("proj-1", { section: "instructions" });
		renderSettingsDialog();
		expect(await screen.findByRole("button", { name: "Scripts" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Instructions" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "General" })).toHaveAttribute("aria-current", "page");

		act(() => useUiStore.setState({ developerMode: true, projectInstructions: true }));
		expect(await screen.findByRole("button", { name: "Instructions" })).toHaveAttribute("aria-current", "page");
		expect(screen.getByTestId("project-instructions-settings")).toHaveTextContent("proj-1");

		// Unsaved drafts stay mounted if the flag is disabled from global settings until saved/cleared.
		await userEvent.click(screen.getByRole("button", { name: "Mark instructions dirty" }));
		act(() => useUiStore.setState({ projectInstructions: false }));
		expect(screen.getByTestId("project-instructions-settings")).toHaveTextContent("proj-1");
		await userEvent.click(screen.getByRole("button", { name: "Mark instructions clean" }));
		expect(screen.queryByTestId("project-instructions-settings")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "General" })).toHaveAttribute("aria-current", "page");
		act(() => useUiStore.setState({ developerMode: false, projectInstructions: false }));
	});

	it("does not dismiss project settings while a save is pending", async () => {
		useUiStore.getState().openProjectSettings("proj-1");
		renderSettingsDialog();

		await userEvent.click(await screen.findByRole("button", { name: "Start pending save" }));
		const closeButton = screen.getByRole("button", { name: "Close settings" });
		await userEvent.click(closeButton);
		expect(useUiStore.getState().settingsModal).toEqual({ scope: "project", projectId: "proj-1" });

		await userEvent.keyboard("{Escape}");
		expect(useUiStore.getState().settingsModal).toEqual({ scope: "project", projectId: "proj-1" });
		await userEvent.click(screen.getByRole("button", { name: "Complete save" }));
		expect(useUiStore.getState().settingsModal).toBeNull();
	});

	it("renders visible error message when project settings save fails", async () => {
		useUiStore.getState().openProjectSettings("proj-1");
		renderSettingsDialog();

		await userEvent.click(await screen.findByRole("button", { name: "Trigger failed save" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Display name must be 100 characters or fewer");
	});

	it("in Orchestrator V2 titles every project's settings as an orchestrator's and adds a Pull requests page", async () => {
		const projectGet = getMock.getMockImplementation()!;
		getMock.mockImplementation(async (path: string, init?: unknown) => path === "/api/v1/settings" ? { data: { orchestratorMode: "v2" } } : projectGet(path, init));
		localWorkspacesState.ids = ["proj-1"];
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		useUiStore.getState().openProjectSettings("proj-1");
		const { unmount } = render(settingsTree({}, client));
		const nav = await screen.findByRole("navigation", { name: "Settings sections" });
		expect(await within(nav).findByRole("button", { name: "Pull requests" })).toBeInTheDocument();
		expect(screen.getByText("Orchestrator settings")).toBeInTheDocument();
		expect(screen.queryByText("Project settings")).toBeNull();
		unmount();

		cloudProjectsState.data = [{ id: "cloud-1", orgId: "org-1", displayName: "ao-landing" }];
		useUiStore.getState().openProjectSettings("cloud-1");
		render(settingsTree({}, client));
		expect(await screen.findByTestId("cloud-project-settings")).toHaveTextContent("org-1");
		expect(await screen.findByText("Orchestrator settings")).toBeInTheDocument();
	});

	it("shows a Cloud project in V2 as its orchestrator's settings, whatever this desktop's own mode", async () => {
		cloudProjectsState.data = [{ id: "cloud-1", orgId: "org-1", displayName: "ao-landing", orchestratorMode: "v2", identity: { name: "Nova" } }];
		useUiStore.getState().openProjectSettings("cloud-1");
		renderSettingsDialog();
		expect(await screen.findByText("Orchestrator settings")).toBeInTheDocument();
		const nav = screen.getByRole("navigation", { name: "Settings sections" });
		expect(within(nav).getByRole("button", { name: "Pull requests" })).toBeInTheDocument();
	});

	it("keeps Project settings and no Pull requests page in Orchestrator V1", async () => {
		useUiStore.getState().openProjectSettings("proj-1");
		renderSettingsDialog();
		const nav = await screen.findByRole("navigation", { name: "Settings sections" });
		expect(within(nav).queryByRole("button", { name: "Pull requests" })).toBeNull();
		expect(screen.getByText("Project settings")).toBeInTheDocument();
	});

	it("loads a cloud project's settings from the control plane, not the local daemon", async () => {
		cloudProjectsState.data = [{ id: "cloud-1", orgId: "org-1", displayName: "ao-landing" }];
		useUiStore.getState().openProjectSettings("cloud-1");
		renderSettingsDialog();

		// Opened without a Cloud org, the project is still routed to its control-plane settings.
		expect(await screen.findByTestId("cloud-project-settings")).toHaveTextContent("org-1");
		expect(screen.getByRole("button", { name: "General" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Agents" })).toBeInTheDocument();
		// Scripts and environment are project settings on Cloud projects too.
		for (const section of ["Scripts", "Environment"]) {
			expect(screen.getByRole("button", { name: section })).toBeInTheDocument();
		}
		expect(screen.queryByTestId("project-scripts-settings")).not.toBeInTheDocument();
	});

	it("offers Sharing in a cloud project's settings, with the project's sharing on the page", async () => {
		teamsGate.cloudEnabled = true;
		cloudProjectsState.data = [{ id: "cloud-1", orgId: "org-1", displayName: "ao-landing" }];
		useUiStore.getState().openProjectSettings("cloud-1");
		renderSettingsDialog();

		const nav = await screen.findByRole("navigation", { name: "Settings sections" });
		await userEvent.click(within(nav).getByRole("button", { name: "Sharing" }));
		// The whole project, in a build with Teams: people and links, on the page.
		const panel = await screen.findByTestId("project-share-panel");
		expect(panel.dataset).toMatchObject({ org: "org-1", project: "cloud-1", people: "true" });
		// Project settings is the window; sharing opens no second one in it.
		expect(screen.queryByTestId("share-dialog")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Share" })).not.toBeInTheDocument();
	});

	it("has no Sharing page where the project's organization can't share it", async () => {
		// Sharing is off for the organization (or Cloud is), as for a session's Share.
		cloudProjectsState.data = [{ id: "cloud-1", orgId: "org-1", displayName: "ao-landing" }];
		useUiStore.getState().openProjectSettings("cloud-1");
		const first = renderSettingsDialog();
		expect(await screen.findByRole("button", { name: "Agents" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Sharing" })).not.toBeInTheDocument();
		first.unmount();

		// A project of another organization than the one signed in.
		teamsGate.cloudEnabled = true;
		useUiStore.getState().openProjectSettings("cloud-2", { cloudOrgId: "org-2" });
		renderSettingsDialog();
		expect(await screen.findByRole("button", { name: "Agents" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Sharing" })).not.toBeInTheDocument();

		// A local project.
		localWorkspacesState.ids = ["proj-1"];
		act(() => useUiStore.getState().openProjectSettings("proj-1"));
		expect(await screen.findByRole("button", { name: "Agents" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Sharing" })).not.toBeInTheDocument();
	});

	it("shows a cloud project's Secrets by the offering of the project's own organization", async () => {
		teamsGate.cloudEnabled = true;
		teamsGate.secretsOrgs = ["org-2"];
		cloudProjectsState.data = [{ id: "cloud-1", orgId: "org-1", displayName: "ao-landing" }];
		useUiStore.getState().openProjectSettings("cloud-1");
		const first = renderSettingsDialog();
		expect(await screen.findByRole("button", { name: "Agents" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Secrets" })).not.toBeInTheDocument();
		first.unmount();

		useUiStore.getState().openProjectSettings("cloud-2", { cloudOrgId: "org-2", section: "secrets" });
		renderSettingsDialog();
		expect(await screen.findByTestId("secrets-section")).toHaveTextContent("org-2/cloud-2");
	});

	it.each([
		["the person has none", []],
		["an older control plane refuses the list", undefined],
	])("shows no saved sign-ins while the feature is off and %s", async (_when, kept) => {
		teamsGate.cloudEnabled = true;
		signIns.kept = kept;
		cloudProjectsState.data = [{ id: "cloud-1", orgId: "org-1", displayName: "ao-landing" }];
		useUiStore.getState().openProjectSettings("cloud-1");
		renderSettingsDialog();
		expect(await screen.findByRole("button", { name: "Agents" })).toBeInTheDocument();
		expect(signIns.asked).toBe(true);
		expect(screen.queryByRole("button", { name: "Saved sign-ins" })).not.toBeInTheDocument();
	});

	it("still lists and removes saved sign-ins while the feature is off", async () => {
		teamsGate.cloudEnabled = true;
		signIns.kept = [{ id: "saved-1", name: "tickets.example.com" }];
		cloudProjectsState.data = [{ id: "cloud-1", orgId: "org-1", displayName: "ao-landing" }];
		useUiStore.getState().openProjectSettings("cloud-1");
		renderSettingsDialog();
		fireEvent.click(await screen.findByRole("button", { name: "Saved sign-ins" }));
		expect(await screen.findByText(/Saving sign-ins is turned off/)).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Remove tickets.example.com" }));
		fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
		await waitFor(() => expect(signIns.remove).toHaveBeenCalledWith("org-1", "cloud-1", "saved-1"));
		await waitFor(() => expect(screen.queryByText("Remove tickets.example.com?")).not.toBeInTheDocument());
	});

	it("opens a cloud project's Scripts page from the control plane", async () => {
		cloudProjectsState.data = [{ id: "cloud-1", orgId: "org-1", displayName: "ao-landing" }];
		useUiStore.getState().openProjectSettings("cloud-1", { section: "scripts" });
		renderSettingsDialog();

		expect(await screen.findByTestId("cloud-project-scripts-settings")).toHaveTextContent("org-1/cloud-1");
		expect(screen.queryByTestId("project-scripts-settings")).not.toBeInTheDocument();
	});

	it("waits for the cloud project list before falling back to local project settings", async () => {
		cloudProjectsState.isLoading = true;
		useUiStore.getState().openProjectSettings("cloud-1");
		renderSettingsDialog();

		expect(await screen.findByText("Loading project settings…")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Start pending save" })).not.toBeInTheDocument();
	});

	it("surfaces a failed cloud lookup instead of asking the local daemon for a cloud project", async () => {
		cloudProjectsState.data = undefined;
		cloudProjectsState.isError = true;
		cloudProjectsState.error = new Error("Cloud control plane request failed with status 503.");
		useUiStore.getState().openProjectSettings("cloud-1");
		renderSettingsDialog();

		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load this cloud project. Cloud control plane request failed with status 503.");
		expect(screen.queryByRole("button", { name: "Start pending save" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(cloudProjectsState.refetch).toHaveBeenCalledTimes(1);
	});

	it("keeps local project settings when the cloud lookup fails for a project the daemon lists", async () => {
		cloudProjectsState.data = undefined;
		cloudProjectsState.isError = true;
		cloudProjectsState.error = new Error("offline");
		localWorkspacesState.ids = ["proj-1"];
		useUiStore.getState().openProjectSettings("proj-1");
		renderSettingsDialog();

		expect(await screen.findByRole("button", { name: "Start pending save" })).toBeInTheDocument();
	});

	it("does not offer local environment or workspace scripts for a remote project", async () => {
		useUiStore.setState({ developerMode: true, projectInstructions: true });
		useUiStore.getState().openProjectSettings("proj-1", "box-a");
		renderSettingsDialog();

		expect(await screen.findByRole("button", { name: "Agents" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Instructions" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Scripts" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Environment" })).not.toBeInTheDocument();
		useUiStore.setState({ developerMode: false, projectInstructions: false });
	});

	it("opens the requested global settings page", async () => {
		useUiStore.getState().openGlobalSettings("mobile");
		renderSettingsDialog();

		expect(await screen.findByTestId("global-settings-section")).toHaveTextContent("mobile");
		expect(screen.getByRole("button", { name: "Mobile" })).toHaveAttribute("data-active", "true");
	});

	it("scrolls to and briefly highlights the setting a deep link names", async () => {
		const original = Element.prototype.scrollIntoView;
		const scrollIntoView = vi.fn();
		Element.prototype.scrollIntoView = scrollIntoView;
		try {
			useUiStore.getState().openGlobalSettings("general", { focusSetting: "Copy on select" });
			renderSettingsDialog();

			const row = await screen.findByTestId("copy-on-select-row");
			await vi.waitFor(() => expect(row).toHaveClass("settings-focus-target"));
			expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" });
			await vi.waitFor(() => expect(row).not.toHaveClass("settings-focus-target"), { timeout: 3_000 });
		} finally {
			Element.prototype.scrollIntoView = original;
		}
	});

	it("searches settings from the rail, opens a hit's page on its row, and clears on the first Escape", async () => {
		useUiStore.getState().openGlobalSettings("mobile");
		renderSettingsDialog();
		await screen.findByTestId("global-settings-section");

		const field = screen.getByRole("combobox", { name: "Search settings" });
		await userEvent.type(field, "copy on sel");
		expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull();
		const hit = within(screen.getByRole("listbox", { name: "Matching settings" })).getAllByRole("option")[0];
		expect(hit).toHaveTextContent("Copy on selectGeneral");
		expect(field).toHaveAttribute("aria-activedescendant", hit.id);

		await userEvent.keyboard("{Enter}");
		expect(await screen.findByTestId("global-settings-section")).toHaveTextContent("general");
		await vi.waitFor(() => expect(screen.getByTestId("copy-on-select-row")).toHaveClass("settings-focus-target"));

		await userEvent.keyboard("{Escape}");
		expect(field).toHaveValue("");
		expect(screen.getByRole("navigation", { name: "Settings sections" })).toBeInTheDocument();
		expect(useUiStore.getState().settingsModal).not.toBeNull();
		// The hit was a visit, so Back returns to the page the search started on.
		await swipeSettings("back");
		expect(screen.getByTestId("global-settings-section")).toHaveTextContent("mobile");

		await userEvent.type(field, "zzzz");
		expect(screen.getByRole("status")).toHaveTextContent("No matching settings");
	});

	it("clears a rail search query on Escape from a page control before closing Settings", async () => {
		useUiStore.getState().openGlobalSettings("general");
		renderSettingsDialog();
		await screen.findByTestId("global-settings-section");

		const field = screen.getByRole("combobox", { name: "Search settings" });
		await userEvent.type(field, "copy on sel{Enter}");
		screen.getByRole("button", { name: "Toggle copy on select" }).focus();

		await userEvent.keyboard("{Escape}");
		expect(field).toHaveValue("");
		expect(useUiStore.getState().settingsModal).not.toBeNull();

		await userEvent.keyboard("{Escape}");
		expect(useUiStore.getState().settingsModal).toBeNull();
	});

	it("lets a populated Models filter take Escape before the rail search and before closing Settings", async () => {
		useUiStore.getState().openGlobalSettings("general");
		renderSettingsDialog();
		await screen.findByTestId("global-settings-section");
		const rail = screen.getByRole("combobox", { name: "Search settings" });
		await userEvent.type(rail, "copy");
		const filter = document.createElement("input");
		filter.setAttribute("data-settings-escape-filter", "");
		filter.value = "model";
		document.body.append(filter);
		filter.focus();
		try {
			await userEvent.keyboard("{Escape}");
			// Settings left both the rail query and itself alone: the filter owns this press.
			expect(rail).toHaveValue("copy");
			expect(useUiStore.getState().settingsModal).not.toBeNull();
			filter.value = "";
			filter.dataset.escapeCleared = "true";
			fireEvent.keyDown(filter, { key: "Escape", repeat: true });
			expect(rail).toHaveValue("copy");
			expect(useUiStore.getState().settingsModal).not.toBeNull();
			delete filter.dataset.escapeCleared;
			await userEvent.keyboard("{Escape}");
			expect(rail).toHaveValue("");
			await userEvent.keyboard("{Escape}");
			expect(useUiStore.getState().settingsModal).toBeNull();
		} finally {
			filter.remove();
		}
	});

	it("shows Remote hosts without Developer mode even while the connection switch is off", async () => {
		useUiStore.setState({ developerMode: false, remoteHosts: false });
		useUiStore.getState().openGlobalSettings("remoteHosts");
		renderSettingsDialog();

		expect(await screen.findByTestId("global-settings-section")).toHaveTextContent("remoteHosts");
		expect(screen.getByRole("button", { name: "Remote hosts" })).toHaveAttribute("data-active", "true");
	});

	it("opens Agents, where accounts live, and forwards its agent focus target", async () => {
		useUiStore.getState().openGlobalSettings("harness", { focusAgentId: "claude-code" });
		renderSettingsDialog();

		const form = await screen.findByTestId("global-settings-section");
		expect(form).toHaveTextContent("harness");
		expect(form).toHaveAttribute("data-focus-agent", "claude-code");
		expect(screen.getByRole("button", { name: "Agents" })).toHaveAttribute("data-active", "true");
		// Accounts are on each harness's Account tab; there is no page of their own.
		expect(screen.queryByRole("button", { name: "Accounts" })).toBeNull();
	});

	it("opens the Cloud agents for a Manage agents action from a Cloud project that names no view", async () => {
		useUiStore.getState().openGlobalSettings("harness", { focusAgentId: "codex", preserveProject: true });
		renderSettingsDialog({ routedProjectIsCloud: true });
		expect(await screen.findByTestId("global-settings-section")).toHaveAttribute("data-harness-view", "cloud");
	});

	it("opens the Cloud agents for a Manage agents action from a Cloud project's settings", async () => {
		cloudProjectsState.data = [{ id: "cloud-1", orgId: "org-1", displayName: "ao-landing" }];
		useUiStore.getState().openProjectSettings("cloud-1");
		useUiStore.getState().openGlobalSettings("harness", { preserveProject: true });
		renderSettingsDialog();
		expect(await screen.findByTestId("global-settings-section")).toHaveAttribute("data-harness-view", "cloud");
	});

	it("keeps a remote host's Manage agents action off the routed Cloud default", async () => {
		useUiStore.getState().openGlobalSettings("harness", { focusAgentId: "codex", hostId: "box-a", preserveProject: true });
		renderSettingsDialog({ routedProjectIsCloud: true });
		const form = await screen.findByTestId("global-settings-section");
		expect(form).toHaveAttribute("data-host", "box-a");
		expect(form).not.toHaveAttribute("data-harness-view");
	});

	it("follows a local project's settings over a routed Cloud project for a Manage agents action", async () => {
		localWorkspacesState.ids = ["proj-1"];
		useUiStore.getState().openProjectSettings("proj-1");
		useUiStore.getState().openGlobalSettings("harness", { preserveProject: true });
		renderSettingsDialog({ routedProjectIsCloud: true });
		expect(await screen.findByTestId("global-settings-section")).not.toHaveAttribute("data-harness-view");
	});

	it("keeps the view the user picked when the Cloud default settles later, until a new request", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		useUiStore.getState().openGlobalSettings("harness", { preserveProject: true });
		const view = render(settingsTree({}, queryClient));
		await userEvent.click(await screen.findByRole("button", { name: "Pick local agents" }));
		expect(screen.getByTestId("global-settings-section")).toHaveAttribute("data-harness-view", "local");

		view.rerender(settingsTree({ routedProjectIsCloud: true }, queryClient));
		expect(screen.getByTestId("global-settings-section")).toHaveAttribute("data-harness-view", "local");

		act(() => useUiStore.getState().openGlobalSettings("harness", { preserveProject: true }));
		expect(await screen.findByTestId("global-settings-section")).toHaveAttribute("data-harness-view", "cloud");
	});

	it("keeps the view a Manage agents action asks for, and names none outside a Cloud project", async () => {
		useUiStore.getState().openGlobalSettings("harness", { harnessView: "local" });
		const first = renderSettingsDialog({ routedProjectIsCloud: true });
		expect(await screen.findByTestId("global-settings-section")).toHaveAttribute("data-harness-view", "local");
		first.unmount();

		act(() => useUiStore.getState().openGlobalSettings("harness"));
		renderSettingsDialog();
		expect(await screen.findByTestId("global-settings-section")).not.toHaveAttribute("data-harness-view");
	});

	it("forwards the remote host from a Manage agents action to Agents", async () => {
		useUiStore.getState().openGlobalSettings("harness", { focusAgentId: "codex", hostId: "box-a" });
		renderSettingsDialog();
		const form = await screen.findByTestId("global-settings-section");
		expect(form).toHaveAttribute("data-focus-agent", "codex");
		expect(form).toHaveAttribute("data-host", "box-a");
	});

	it("does not replay the Agents focus target after navigating away during the same modal opening", async () => {
		useUiStore.getState().openGlobalSettings("harness", { focusAgentId: "claude-code" });
		renderSettingsDialog();
		expect(await screen.findByTestId("global-settings-section")).toHaveAttribute("data-focus-agent", "claude-code");

		await userEvent.click(screen.getByRole("button", { name: "General" }));
		await userEvent.click(screen.getByRole("button", { name: "Agents" }));

		expect(screen.getByTestId("global-settings-section")).not.toHaveAttribute("data-focus-agent");
	});

	it("mounts dialog chrome before the selected settings form", async () => {
		useUiStore.getState().openGlobalSettings("general");
		renderSettingsDialog();

		expect(screen.getByTestId("settings-dialog-body-pending")).toBeInTheDocument();
		expect(screen.queryByTestId("global-settings-section")).not.toBeInTheDocument();
		expect(await screen.findByTestId("global-settings-section")).toHaveTextContent("general");
	});

	it("does not expose Downloads as a standalone settings page", async () => {
		useUiStore.getState().openGlobalSettings("browserProfiles");
		renderSettingsDialog();

		expect(await screen.findByTestId("global-settings-section")).toHaveTextContent("browserProfiles");
		expect(screen.queryByRole("button", { name: "Downloads" })).not.toBeInTheDocument();
	});

	it("opens Diagnostics as its own page, and leaves it out of the whole-settings view", async () => {
		useUiStore.setState({ developerMode: true, diagnostics: true });
		useUiStore.getState().openGlobalSettings("diagnostics");
		renderSettingsDialog();

		expect(await screen.findByTestId("global-settings-section")).toHaveTextContent("diagnostics");
		expect(screen.getByRole("button", { name: "Diagnostics" })).toBeInTheDocument();
		// The live monitor is a page of its own: the aggregate view never mounts it.
		expect(globalSettingsItemsFor("all", { cloudEnabled: true, diagnostics: true, customCoder: false, selfServeBilling: false }).map((item) => item.id)).not.toContain("diagnostics");
		expect(visibleGlobalSettings({ cloudEnabled: true, diagnostics: true, customCoder: false, selfServeBilling: false }).map((item) => item.id)).toContain("diagnostics");
	});

	it("hides Diagnostics until its toggle is on in Developer mode, falling back to General if asked for", async () => {
		useUiStore.setState({ developerMode: true, diagnostics: false });
		useUiStore.getState().openGlobalSettings("diagnostics");
		renderSettingsDialog();

		expect(await screen.findByTestId("global-settings-section")).toHaveTextContent("general");
		expect(screen.queryByRole("button", { name: "Diagnostics" })).not.toBeInTheDocument();
		expect(visibleGlobalSettings({ cloudEnabled: true, diagnostics: false, customCoder: false, selfServeBilling: false }).map((item) => item.id)).not.toContain("diagnostics");
	});

	it("lists Connectors only in Developer mode", () => {
		const ids = (developerMode: boolean) => visibleGlobalSettings({ cloudEnabled: true, developerMode, diagnostics: false, customCoder: false, selfServeBilling: false }).map((item) => item.id);
		expect(ids(false)).not.toContain("connectors");
		expect(ids(true)).toContain("connectors");
	});

	it("hides Diagnostics outside Developer mode even with its toggle left on", async () => {
		useUiStore.setState({ developerMode: false, diagnostics: true });
		useUiStore.getState().openGlobalSettings("diagnostics");
		renderSettingsDialog();

		expect(await screen.findByTestId("global-settings-section")).toHaveTextContent("general");
		expect(screen.queryByRole("button", { name: "Diagnostics" })).not.toBeInTheDocument();
	});

	describe("offering gates", () => {
		const pages = (context: { customCoder: boolean; selfServeBilling: boolean; cloudEnabled?: boolean }) =>
			visibleGlobalSettings({ cloudEnabled: true, diagnostics: false, ...context }).map((item) => item.id);

		it("a B2C self-serve org sees Upgrade and no Coder page", () => {
			expect(pages({ customCoder: false, selfServeBilling: true })).toContain("billing");
			expect(pages({ customCoder: false, selfServeBilling: true })).not.toContain("coder");
		});

		it("a B2B contract org sees the Coder page and no Upgrade", () => {
			expect(pages({ customCoder: true, selfServeBilling: false })).toContain("coder");
			expect(pages({ customCoder: true, selfServeBilling: false })).not.toContain("billing");
		});

		it("an org on both sees both, and Upgrade only while self-serve", () => {
			expect(pages({ customCoder: true, selfServeBilling: true })).toEqual(expect.arrayContaining(["coder", "billing"]));
			expect(pages({ customCoder: true, selfServeBilling: false })).not.toContain("billing");
		});

		it("shows neither cloud page with cloud off", () => {
			const ids = pages({ customCoder: true, selfServeBilling: true, cloudEnabled: false });
			expect(ids).not.toContain("coder");
			expect(ids).not.toContain("billing");
		});

		it("shows Teams only where sharing is on, or for teams the person is in elsewhere", () => {
			const withTeams = (teams: TeamsPage, cloudEnabled = true) =>
				visibleGlobalSettings({ cloudEnabled, diagnostics: false, customCoder: false, selfServeBilling: false, teams }).map((item) => item.id);
			expect(withTeams("manage")).toContain("teams");
			expect(withTeams("member")).toContain("teams");
			expect(withTeams("none")).not.toContain("teams");
			expect(withTeams("manage", false)).not.toContain("teams");

			const elsewhere = { isPending: false, error: null, data: [{ orgId: "org-acme" }] };
			const here = { isPending: false, error: null, data: [{ orgId: "org-north" }] };
			expect(teamsPageFor({ share: true, orgId: "org-north", mine: here })).toBe("manage");
			expect(teamsPageFor({ share: false, orgId: "org-north", mine: elsewhere })).toBe("member");
			expect(teamsPageFor({ share: false, orgId: "org-north", mine: here })).toBe("none");
			// Not shown until the person's teams are known, nor by a control plane from before teams.
			expect(teamsPageFor({ share: true, orgId: "org-north", mine: { isPending: true, error: null } })).toBe("none");
			expect(teamsPageFor({ share: true, orgId: "org-north", mine: { isPending: false, error: new CloudCpError("404 page not found", { status: 404 }) } })).toBe("none");
		});
	});

	it("falls back to General when the Coder page is unavailable", async () => {
		useUiStore.getState().openGlobalSettings("coder");
		renderSettingsDialog();

		expect(await screen.findByTestId("global-settings-section")).toHaveTextContent("general");
		expect(screen.queryByRole("button", { name: "Coder" })).not.toBeInTheDocument();
	});

	it("renders inside the page and closes from Escape or Back", async () => {
		useUiStore.getState().openGlobalSettings("general");
		renderSettingsDialog();

		expect(await screen.findByTestId("settings-page")).toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		await vi.waitFor(() => expect(useUiStore.getState().settingsModal).toBeNull());

		useUiStore.getState().openGlobalSettings("general");
		await screen.findByRole("button", { name: "Back" });
		const sections = within(screen.getByRole("navigation", { name: "Settings sections" })).getAllByRole("button");
		await userEvent.click(sections[1]);
		await userEvent.click(sections[2]);
		// Closing returns to the page immediately, even with section history.
		await userEvent.click(screen.getByRole("button", { name: "Back" }));
		await vi.waitFor(() => expect(useUiStore.getState().settingsModal).toBeNull());
	});

	it("does not close when Escape is handled by a portaled nested menu", async () => {
		useUiStore.getState().openGlobalSettings("general");
		renderSettingsDialog();

		await screen.findByTestId("settings-page");
		const nestedMenu = document.createElement("div");
		nestedMenu.setAttribute("role", "menu");
		const nestedItem = document.createElement("button");
		nestedItem.setAttribute("role", "menuitem");
		nestedMenu.append(nestedItem);
		document.body.append(nestedMenu);
		nestedItem.focus();
		fireEvent.keyDown(nestedItem, { key: "Escape" });
		expect(useUiStore.getState().settingsModal).not.toBeNull();
		nestedMenu.remove();

		fireEvent.keyDown(screen.getByTestId("settings-page"), { key: "Escape" });
		await vi.waitFor(() => expect(useUiStore.getState().settingsModal).toBeNull());
	});

	it("stays open when Escape cancels an inline edit inside it", async () => {
		useUiStore.getState().openGlobalSettings("browserProfiles");
		renderSettingsDialog();

		const dialog = await screen.findByTestId("settings-page");
		const inlineEdit = document.createElement("input");
		inlineEdit.setAttribute("data-settings-inline-edit", "");
		dialog.append(inlineEdit);
		inlineEdit.focus();
		fireEvent.keyDown(inlineEdit, { key: "Escape" });
		expect(useUiStore.getState().settingsModal).not.toBeNull();
		inlineEdit.remove();

		fireEvent.keyDown(screen.getByTestId("settings-page"), { key: "Escape" });
		await vi.waitFor(() => expect(useUiStore.getState().settingsModal).toBeNull());
	});

	it("closes from Escape when a Harness focus target has not moved focus inside", async () => {
		useUiStore.getState().openGlobalSettings("harness", { focusAgentId: "stale-agent" });
		renderSettingsDialog();

		await screen.findByTestId("settings-page");
		document.body.focus();
		fireEvent.keyDown(document.body, { key: "Escape" });
		await vi.waitFor(() => expect(useUiStore.getState().settingsModal).toBeNull());
	});

	describe("section navigation chords", () => {
		type Listener = () => void;
		const listeners: Record<string, Set<Listener>> = {};
		const channels = ["onPreviousSessionShortcut", "onNextSessionShortcut", "onPreviousTabShortcut", "onNextTabShortcut"] as const;
		const fire = (channel: (typeof channels)[number]) => act(() => [...(listeners[channel] ?? [])].forEach((listener) => listener()));
		const navButtons = () => within(screen.getByRole("navigation", { name: "Settings sections" })).getAllByRole("button");
		const activeIndex = () => navButtons().findIndex((button) => button.getAttribute("aria-current") === "page");
		const jump = (index?: number) => act(() => appShortcutBus.emit({ id: "jump-to-session", index }));

		beforeEach(() => {
			for (const channel of channels) {
				listeners[channel] = new Set();
				(window.ao!.app as unknown as Record<string, unknown>)[channel] = (listener: Listener) => {
					listeners[channel].add(listener);
					return () => listeners[channel].delete(listener);
				};
			}
		});

		it.each([
			["onNextSessionShortcut", 1],
			["onNextTabShortcut", 1],
			["onPreviousSessionShortcut", -1],
			["onPreviousTabShortcut", -1],
		] as const)("%s steps the global section list and wraps", async (channel, direction) => {
			useUiStore.getState().openGlobalSettings();
			renderSettingsDialog();
			await screen.findByRole("navigation", { name: "Settings sections" });
			const count = navButtons().length;
			expect(count).toBeGreaterThan(2);
			const start = activeIndex();
			expect(start).toBe(0);
			fire(channel);
			expect(activeIndex()).toBe((start + direction + count) % count);
			// A full lap lands back on the starting section.
			for (let i = 1; i < count; i += 1) fire(channel);
			expect(activeIndex()).toBe(start);
		});

		it("jumps to the Nth section and ignores an out-of-range or missing index", async () => {
			useUiStore.getState().openGlobalSettings();
			renderSettingsDialog();
			await screen.findByRole("navigation", { name: "Settings sections" });
			jump(2);
			expect(activeIndex()).toBe(2);
			jump(999);
			expect(activeIndex()).toBe(2);
			jump();
			expect(activeIndex()).toBe(2);
			jump(0);
			expect(activeIndex()).toBe(0);
		});

		it("stands down for project settings, which are a dialog without these chords", async () => {
			useUiStore.getState().openProjectSettings("proj-1");
			renderSettingsDialog();
			await screen.findByRole("navigation", { name: "Settings sections" });
			for (const channel of channels) expect(listeners[channel].size).toBe(0);
		});

		it("does not listen while settings are closed, and unsubscribes when they close", async () => {
			renderSettingsDialog();
			for (const channel of channels) expect(listeners[channel].size).toBe(0);
			act(() => useUiStore.getState().openGlobalSettings());
			for (const channel of channels) expect(listeners[channel].size).toBe(1);
			act(() => useUiStore.getState().closeSettings());
			for (const channel of channels) expect(listeners[channel].size).toBe(0);
		});
	});
});
