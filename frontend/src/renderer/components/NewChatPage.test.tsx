import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginChatComposerMutation, cancelChatComposerMutation, prepareChatComposerDelivery, readChatSessionDraft, writeChatAttachments, writeChatComposerText } from "../lib/chat-drafts";
import { takeComposerHandoff, watchComposerHandoff } from "../lib/chat-context-bus";
import { REPORT_PROBLEM_PROMPT } from "../lib/report-problem";
import type { ApprovalMode, ChatModel } from "../types/conversation";
import { rememberChatSettingsTemplate } from "../lib/chat-settings-template";
import type { AgentSwitchProps, PickerSource } from "./chat/AgentSwitchPicker";
import type { ChatWorkspaceProps } from "./chat/ChatWorkspace";
import { NewChatPage } from "./NewChatPage";
import { useUiStore } from "../stores/ui-store";
import { publishSavedRemoteHosts } from "../lib/saved-remote-hosts";
import { rememberStandaloneAgent } from "../lib/cloud-standalone-agents";
import { CLOUD_STANDALONE_WORKSPACE_ID, STANDALONE_WORKSPACE_ID } from "../types/workspace";

const h = vi.hoisted(() => ({
	navigate: vi.fn(),
	launch: vi.fn(),
	launchFallback: vi.fn(),
	chooseTurnSettings: vi.fn(),
	switchAgent: vi.fn(),
	noteBriefTyped: vi.fn(),
	briefTyped: false,
	fallbackAction: undefined as string | undefined,
	isCloudProject: false,
	error: undefined as string | undefined,
	status: undefined as string | undefined,
	errorAction: undefined as { label: string; onClick: () => void; input?: { label: string; value: string; onChange: (value: string) => void } } | undefined,
	remoteLoadError: undefined as string | undefined,
	remoteLoadErrorAction: undefined as { label: string; onClick: () => void } | undefined,
	canSubmit: true,
	replay: { agent: "codex", model: "gpt-6", effort: "high", approvalMode: undefined as string | undefined, mode: undefined as string | undefined },
	workspace: undefined as ChatWorkspaceProps | undefined,
	harness: "codex",
	chatModels: [{ id: "gpt-6", displayName: "GPT-6", default: true }] as ChatModel[],
	model: "gpt-6",
	approvalMode: "auto" as ApprovalMode,
	approvalModes: undefined as ApprovalMode[] | undefined,
	modelWarning: undefined as string | undefined,
	modelWarningRetries: true,
	offering: { ready: false, loaded: false, org: undefined as { id: string } | undefined, features: [] as string[], maxAttachmentBytes: undefined as number | undefined },
	workspaces: [] as Array<Record<string, unknown>>,
	remoteWorkspaces: [] as Array<Record<string, unknown>>,
	remoteHostWorkspaceQuery: vi.fn(),
	preparedSessionId: "",
	autoCompact: undefined as { value?: "200k" | "1m" | "off"; beforeStart?: boolean; onChange: (value?: "200k" | "1m" | "off") => void } | undefined,
}));

vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => h.navigate,
	useRouter: () => ({ preloadRoute: async () => undefined, history: { canGoBack: () => false, back: vi.fn() } }),
}));
// In-app link navigation is tested on its own (app-links, chat-app-links e2e).
vi.mock("../lib/use-session-link-navigation", () => ({ useSessionLinkNavigation: () => () => true }));
// What the settings bar's agent and model picker is given; the picker is tested on its own.
const modelPicker = vi.hoisted(() => ({ current: undefined as PickerSource | undefined, agentSwitch: undefined as AgentSwitchProps | undefined, autoCompact: undefined as { kind?: string; value?: string; title?: string; onChange: (value?: "200k" | "1m" | "off") => void } | undefined }));
vi.mock("./chat/AgentSwitchPicker", async (original) => ({
	...await original<typeof import("./chat/AgentSwitchPicker")>(),
	AgentModelPicker: ({ current, agentSwitch, autoCompact }: { current: PickerSource; agentSwitch?: AgentSwitchProps; autoCompact?: typeof modelPicker.autoCompact }) => {
		modelPicker.current = current;
		modelPicker.agentSwitch = agentSwitch;
		modelPicker.autoCompact = autoCompact;
		return null;
	},
}));
vi.mock("./settings/MobileDevicesSection", () => ({ mobileDevicesQueryKey: ["mobile-devices"], fetchDevices: async () => [] }));
vi.mock("./chat/ChatWorkspace", () => ({
	ChatWorkspace: (props: ChatWorkspaceProps) => {
		h.workspace = props;
		return <>{props.draftNotice}</>;
	},
}));
vi.mock("./TaskComposer", () => ({
	useTaskLaunch: () => ({
		launch: h.launch,
		launchFallback: h.launchFallback,
		fallbackAction: h.fallbackAction,
		fallbackLabel: "Create as Terminal UI",
		error: h.error,
		status: h.status,
		errorAction: h.errorAction,
		remoteLoadError: h.remoteLoadError,
		remoteLoadErrorAction: h.remoteLoadErrorAction,
		submitMode: undefined,
		isCloudProject: h.isCloudProject,
		canSubmit: h.canSubmit,
		catalogProjectId: "proj-1",
		launchSnapshot: () => ({ ...h.replay }),
		effectiveInterface: "chat",
		refreshModels: async () => undefined,
		notePreparationUsed: () => undefined,
		preparedSessionId: h.preparedSessionId,
		modelWarning: h.modelWarning,
		modelWarningRetries: h.modelWarningRetries,
		chatModels: h.chatModels,
		turnSettings: { model: h.model, reasoningEffort: "high", approvalMode: h.approvalMode },
		approvalModes: h.approvalModes,
		chooseTurnSettings: h.chooseTurnSettings,
		switchAgent: h.switchAgent,
		noteBriefTyped: h.noteBriefTyped,
		briefTyped: h.briefTyped,
		autoCompact: h.autoCompact,
		agent: { value: h.harness },
		model: {},
		effort: {},
		showEffort: false,
		renderAgentControl: () => null,
		renderModelControl: () => null,
		renderEffortControl: () => null,
	}),
}));
vi.mock("../hooks/useCloudOffering", () => ({ useCloudOffering: () => h.offering }));
vi.mock("../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => ({ data: h.workspaces, cloudSources: { own: "ready", shared: "ready" } }),
	useCloudProjectsQuery: () => ({ data: [], isPending: false }),
	useRemoteWorkspaces: () => {
		const hostIds = [...new Set(h.remoteWorkspaces.flatMap((workspace: { hostId?: string }) => workspace.hostId ?? []))];
		return { data: h.remoteWorkspaces, pendingHostIds: [], failedHostIds: [], loadedProjectHostIds: hostIds, loadedSessionHostIds: hostIds };
	},
	useRemoteHostWorkspacesQuery: (_hostId: string, options: { enabled?: boolean }) => {
		h.remoteHostWorkspaceQuery(options);
		return { data: h.remoteWorkspaces };
	},
	workspaceQueryKeyForHost: () => ["workspaces"],
}));

const draftScope = { sessionId: "new-chat:local", incarnation: "new-chat:local" };

function renderPage(hostId?: string) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	let mount = 0;
	const page = (projectId: string) => <QueryClientProvider client={queryClient}><NewChatPage key={mount} projectId={projectId} hostId={hostId} /></QueryClientProvider>;
	const { rerender } = render(page("proj-1"));
	return Object.assign(queryClient, {
		showProject: (projectId: string) => rerender(page(projectId)),
		refresh: () => rerender(page("proj-1")),
		remount: () => { mount += 1; rerender(page("proj-1")); },
	});
}

beforeEach(() => {
	window.localStorage.removeItem("ao.newTask.pendingLaunch.v1");
	h.navigate.mockReset();
	h.launch.mockReset();
	h.launchFallback.mockReset();
	h.chooseTurnSettings.mockReset();
	h.switchAgent.mockReset();
	h.noteBriefTyped.mockReset();
	h.briefTyped = false;
	h.fallbackAction = undefined;
	h.isCloudProject = false;
	h.error = undefined;
	h.status = undefined;
	h.errorAction = undefined;
	h.remoteLoadError = undefined;
	h.remoteLoadErrorAction = undefined;
	h.canSubmit = true;
	h.replay = { agent: "codex", model: "gpt-6", effort: "high", approvalMode: undefined, mode: undefined };
	h.workspace = undefined;
	h.harness = "codex";
	h.chatModels = [{ id: "gpt-6", displayName: "GPT-6", default: true }];
	h.model = "gpt-6";
	modelPicker.current = undefined;
	modelPicker.autoCompact = undefined;
	h.autoCompact = undefined;
	h.approvalMode = "auto";
	h.approvalModes = undefined;
	h.modelWarning = undefined;
	h.modelWarningRetries = true;
	h.offering = { ready: false, loaded: false, org: undefined, features: [], maxAttachmentBytes: undefined };
	h.workspaces = [{ id: "proj-1", name: "Project", kind: "project", sessions: [] }];
	h.remoteWorkspaces = [];
	h.remoteHostWorkspaceQuery.mockReset();
	h.preparedSessionId = "";
	window.localStorage.clear();
});

describe("NewChatPage", () => {
	it("loads remote workspace metadata on a direct host visit", () => {
		h.remoteWorkspaces = [{ id: "proj-1", name: "Project", kind: "project", path: "C:\\work\\repo", sessions: [] }];
		renderPage("studio");
		expect(h.remoteHostWorkspaceQuery).toHaveBeenCalledWith({ enabled: true, subscribed: true });
		expect(h.workspace?.filePathsCaseInsensitive).toBe(true);
	});

	it("uses a commands hint for Cloud tasks and leaves the local skills hint unchanged", () => {
		h.isCloudProject = true;
		const page = renderPage();
		expect(h.workspace?.skills).toEqual([]);
		expect(h.workspace?.emptyComposerPlaceholder).toBe("Ask anything, / for commands, @ for context");

		h.isCloudProject = false;
		page.refresh();
		expect(h.workspace?.emptyComposerPlaceholder).toBeUndefined();
	});

	it("moves off a Cloud standalone agent's project once it knows it: a shared one to the Scratchpad, the person's own to a new agent", () => {
		h.workspaces = [
			{ id: "proj-1", name: "Project", kind: "project", sessions: [] },
			{ id: "agent-shared", name: "Their agent", kind: "cloud", standaloneAgent: true, shared: { source: "link" }, sessions: [] },
			{ id: "agent-1", name: "My agent", kind: "cloud", standaloneAgent: true, sessions: [] },
		];
		const page = renderPage();
		expect(h.navigate).not.toHaveBeenCalled();
		page.showProject("agent-shared");
		expect(h.navigate).toHaveBeenLastCalledWith({ to: "/new", search: { project: undefined, host: undefined }, replace: true });
		page.showProject("agent-1");
		expect(h.navigate).toHaveBeenLastCalledWith({ to: "/new", search: { project: CLOUD_STANDALONE_WORKSPACE_ID, host: undefined }, replace: true });
	});

	it("offers Retry beside a model notice only when reading the list again can clear it", () => {
		h.modelWarning = "Couldn't load Orchestrator Cloud's models for Codex.";
		renderPage();
		expect(screen.getByText("Couldn't load Orchestrator Cloud's models for Codex.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
		cleanup();
		h.modelWarning = "This project's model, gpt-x, isn't available to your Codex account on Orchestrator Cloud, so its tasks use the default. Change it in Project settings.";
		h.modelWarningRetries = false;
		renderPage();
		expect(screen.getByText(/isn't available to your Codex account on Orchestrator Cloud/)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
	});
	it("passes the prepared session id as assetSessionId instead of the synthetic draft id", () => {
		const page = renderPage();
		expect(h.workspace?.assetSessionId).toBe("");
		h.preparedSessionId = "proj-1-42";
		page.refresh();
		expect(h.workspace?.assetSessionId).toBe("proj-1-42");
	});

	it("counts an edit of the brief as typing, not a restored draft", () => {
		writeChatComposerText(draftScope, "Fix the build");
		const page = renderPage();
		act(() => h.workspace?.onComposerInput?.("Fix the build", 13));
		expect(h.noteBriefTyped).not.toHaveBeenCalled();
		act(() => {
			writeChatComposerText(draftScope, "Fix the lint");
			useUiStore.setState((state) => ({ newChatDraftRevision: state.newChatDraftRevision + 1 }));
		});
		act(() => h.workspace?.onComposerInput?.("Fix the lint", 12));
		expect(h.noteBriefTyped).not.toHaveBeenCalled();
		act(() => h.workspace?.onComposerInput?.("Fix the builds", 14));
		expect(h.noteBriefTyped).toHaveBeenCalledTimes(1);
		h.briefTyped = true;
		page.refresh();
		expect(h.workspace?.onComposerInput).toBeUndefined();
	});

	it("shows a confirmed branch choice as status before the next send", () => {
		h.status = "Branch fix/login selected for your next task.";
		renderPage();
		expect(screen.getByRole("status").textContent).toContain("fix/login");
		expect(screen.queryByRole("alert")).toBeNull();
	});
	it("creates the session on first send and hands its brief to the session chat", async () => {
		let resolve!: (sessionId: string) => void;
		h.launch.mockReturnValue(new Promise<string>((done) => { resolve = done; }));
		const queryClient = renderPage();
		expect(h.workspace?.draftSettings).toBeTruthy();

		let sent!: Promise<unknown>;
		act(() => { sent = Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")); });
		// While the session is created the brief is already the user's turn; only the
		// project picker leaves, and the agent, model, and effort hold still.
		expect(h.workspace?.localEchos).toEqual([expect.objectContaining({ clientMessageId: "cid-1", text: "Fix the build" })]);
		expect(h.workspace?.draftSettings).toEqual(expect.objectContaining({ props: expect.objectContaining({
			harness: "codex",
			settings: { model: "gpt-6", reasoningEffort: "high", approvalMode: "auto" },
		}) }));
		expect(h.workspace?.openingStartedAt).toEqual(expect.any(String));
		await waitFor(() => expect(h.launch).toHaveBeenCalledWith("Fix the build", {
			clientRequestId: "cid-1",
			replay: { agent: "codex", model: "gpt-6", effort: "high", approvalMode: undefined, mode: undefined },
		}));

		await act(async () => {
			resolve("sess-1");
			await sent;
		});
		expect(queryClient.getQueryData(["session-launch-settings", "sess-1"])).toEqual(expect.objectContaining({
			harness: "codex",
			settings: { model: "gpt-6", reasoningEffort: "high", approvalMode: "auto" },
		}));
		expect(queryClient.getQueryData(["session-opening-started", "sess-1"])).toEqual(expect.any(String));
		expect(queryClient.getQueryData(["conversation-local-echos"])).toEqual({
			"sess-1": [expect.objectContaining({ clientMessageId: "cid-1", text: "Fix the build", opening: true })],
		});
		await waitFor(() => expect(h.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-1" },
			replace: true,
		}));
	});

	it("hands a follow-up typed while the session is created to the session's composer", async () => {
		let resolve!: (sessionId: string) => void;
		h.launch.mockReturnValue(new Promise<string>((done) => { resolve = done; }));
		renderPage();
		// The box takes typing while the session is created, as its placeholder says.
		expect(h.workspace?.followUpWhileOpening).toBe(true);
		const takeDraft = vi.fn(() => ({ text: "Also add tests", send: true }));
		h.workspace!.composerRef!.current = { focus: vi.fn(), isEmpty: () => false, setDraft: vi.fn(), takeDraft };

		let sent!: Promise<unknown>;
		act(() => { sent = Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")); });
		await act(async () => {
			resolve("sess-1");
			await sent;
		});

		await waitFor(() => expect(h.navigate).toHaveBeenCalledWith(expect.objectContaining({ params: { projectId: "proj-1", sessionId: "sess-1" } })));
		expect(takeDraft).toHaveBeenCalledOnce();
		expect(takeComposerHandoff("sess-1")).toEqual({ text: "Also add tests", send: true });
	});

	it("keeps a follow-up typed while a refused brief started, below the brief it returns", async () => {
		h.launch.mockRejectedValue(Object.assign(new Error("Agent is not installed"), { name: "TaskCreateError", code: "AGENT_NOT_INSTALLED" }));
		renderPage();
		const setDraft = vi.fn();
		h.workspace!.composerRef!.current = { focus: vi.fn(), isEmpty: () => false, setDraft, takeDraft: () => ({ text: "Also add tests", send: true }) };

		await act(async () => {
			// The composer puts the refused brief back as the send rejects.
			await Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")).catch(() => {
				writeChatComposerText(draftScope, "Fix the build");
			});
		});

		await waitFor(() => expect(setDraft).toHaveBeenCalledWith("Fix the build\n\nAlso add tests"));
		expect(h.navigate).not.toHaveBeenCalled();
		expect(takeComposerHandoff("sess-1")).toBeUndefined();
	});

	it("keeps a Cloud task's box shut while it starts: its session takes no follow-up from here", () => {
		h.isCloudProject = true;
		renderPage();
		expect(h.workspace?.followUpWhileOpening).toBe(false);
	});

	it("starts a cloud project's task on the page, with its approval mode and without attachments", async () => {
		h.isCloudProject = true;
		h.launch.mockResolvedValue("cloud-sess-1");
		const queryClient = renderPage();
		const queryClientEchos = () => queryClient.getQueryData(["conversation-local-echos"]);
		// No hand-over to the old dialog: the page stays and offers the same composer.
		expect(h.navigate).not.toHaveBeenCalled();
		expect(h.workspace?.holdAttachments).toBe(false);
		expect(h.workspace?.skills).toEqual([]);
		// The settings bar (inside the draft's fragment) offers the approval mode.
		expect(h.workspace?.draftSettings).toEqual(expect.objectContaining({ props: { children: expect.objectContaining({ props: expect.objectContaining({ showApprovalMode: true }) }) } }));
		await act(async () => { await h.workspace?.onSend?.("Fix the build", undefined, "cid-1"); });
		expect(h.launch).toHaveBeenCalledWith("Fix the build", expect.objectContaining({ clientRequestId: "cid-1" }));
		// A cloud session opens on its own surface, so no local echo is seeded for it.
		expect(queryClientEchos()).toBeUndefined();
		await waitFor(() => expect(h.navigate).toHaveBeenCalledWith(expect.objectContaining({ params: { projectId: "proj-1", sessionId: "cloud-sess-1" } })));
	});

	it("offers a Cloud session beside the local one where Cloud starts standalone agents", async () => {
		const user = userEvent.setup();
		// The project picker sits in the composer's tray.
		const openPicker = async () => {
			cleanup();
			render(<QueryClientProvider client={new QueryClient()}><NewChatPage projectId={STANDALONE_WORKSPACE_ID} /></QueryClientProvider>);
			const tray = h.workspace?.composerTray;
			cleanup();
			render(<QueryClientProvider client={new QueryClient()}>{tray}</QueryClientProvider>);
			await user.click(screen.getByRole("button", { name: "Project: Standalone session" }));
		};
		await openPicker();
		expect(await screen.findByRole("menuitem", { name: "Standalone session" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "Cloud session" })).toBeNull();

		h.offering = { ready: true, loaded: true, org: { id: "org-1" }, features: ["share", "standalone_agents"], maxAttachmentBytes: undefined };
		await openPicker();
		await user.click(await screen.findByRole("menuitem", { name: "Cloud session" }));
		expect(h.navigate).toHaveBeenCalledWith(expect.objectContaining({ to: "/new", search: expect.objectContaining({ project: CLOUD_STANDALONE_WORKSPACE_ID }) }));
	});

	it("filters V2 orchestrators by machine and opens the remote copy of a local project ID", async () => {
		const user = userEvent.setup();
		const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
		client.setQueryData(["settings"], { orchestratorMode: "v2" });
		const project = { id: "app", name: "repo", sessions: [], identity: { name: "Atlas", setUp: true, color: "violet" } };
		h.workspaces = [project, { ...project, id: "cloud-app", kind: "cloud", identity: { ...project.identity, name: "Nova" } }];
		h.remoteWorkspaces = [{ ...project, hostId: "studio" }];
		render(<QueryClientProvider client={client}><NewChatPage projectId="app" /></QueryClientProvider>);
		const tray = h.workspace?.composerTray;
		cleanup();
		render(<QueryClientProvider client={client}>{tray}</QueryClientProvider>);
		await user.click(screen.getByRole("button", { name: "Orchestrator: Atlas" }));
		expect(screen.getAllByRole("menuitem", { name: /Atlas/ })).toHaveLength(2);
		expect(screen.getByRole("menuitem", { name: /Nova/ })).toBeInTheDocument();
		await user.click(screen.getByRole("menuitem", { name: /Machine/ }));
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "studio" }));
		expect(screen.queryByRole("menuitem", { name: /Nova/ })).toBeNull();
		expect(h.navigate).not.toHaveBeenCalled();
		await user.click(screen.getByRole("menuitem", { name: /Atlas/ }));
		expect(h.navigate).toHaveBeenCalledWith({ to: "/new", search: { host: "studio", project: "app" }, replace: true });
	});

	it("starts a standalone session or a new project on a saved machine, and shows one it can't reach as offline", async () => {
		const user = userEvent.setup();
		const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
		client.setQueryData(["settings"], { orchestratorMode: "v2" });
		publishSavedRemoteHosts([
			{ hostId: "studio", label: "Studio", status: "connected" },
			{ hostId: "old", label: "Old Mac", status: "offline", failureReason: "incompatible" },
		]);
		render(<QueryClientProvider client={client}><NewChatPage projectId={STANDALONE_WORKSPACE_ID} /></QueryClientProvider>);
		const tray = h.workspace?.composerTray;
		cleanup();
		render(<QueryClientProvider client={client}>{tray}</QueryClientProvider>);
		expect(screen.getByRole("button", { name: "Orchestrator: Standalone session" })).toHaveTextContent("This computer");
		const filterTo = async (name: string) => {
			await user.click(screen.getByRole("button", { name: "Orchestrator: Standalone session" }));
			await user.click(screen.getByRole("menuitem", { name: /Machine/ }));
			fireEvent.click(await screen.findByRole("menuitemradio", { name: new RegExp(name) }));
		};
		await filterTo("Old Mac");
		expect(screen.getByRole("menuitem", { name: /Standalone session.*Old Mac · Offline/ })).toHaveAttribute("aria-disabled", "true");
		expect(screen.getByText("Orchestrator versions are incompatible. Update Orchestrator on this computer and the remote host.")).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "Create new" })).toBeNull();
		await user.keyboard("{Escape}{Escape}");
		await filterTo("Studio");
		await user.click(screen.getByRole("menuitem", { name: /Standalone session/ }));
		expect(h.navigate).toHaveBeenCalledWith({ to: "/new", search: { host: "studio", project: STANDALONE_WORKSPACE_ID }, replace: true });
		await filterTo("Studio");
		await user.click(screen.getByRole("menuitem", { name: "Create new" }));
		expect(useUiStore.getState().createProjectHostId).toBe("studio");
		publishSavedRemoteHosts([]);
	});

	it("lists the person's Cloud projects beside local ones from a local start, most recently active first", async () => {
		const user = userEvent.setup();
		h.workspaces = [
			{ id: "idle-1", name: "Idle repo", kind: "project", sessions: [] },
			{ id: "proj-1", name: "Local repo", kind: "project", sessions: [{ id: "s-1", updatedAt: "2026-11-30T00:00:00Z", lastInteractionAt: "2026-11-20T00:00:00Z" }] },
			{ id: "cloud-1", name: "Cloud repo", kind: "cloud", sessions: [{ id: "s-2", updatedAt: "2026-11-25T00:00:00Z", createdAt: "2026-11-25T00:00:00Z" }] },
			// Shared from another organization: a new task cannot launch there.
			{ id: "cloud-shared", name: "Their repo", kind: "cloud", shared: { source: "link" }, sessions: [{ id: "s-3", updatedAt: "2026-11-28T00:00:00Z" }] },
		];
		render(<QueryClientProvider client={new QueryClient()}><NewChatPage projectId={STANDALONE_WORKSPACE_ID} /></QueryClientProvider>);
		const tray = h.workspace?.composerTray;
		cleanup();
		render(<QueryClientProvider client={new QueryClient()}>{tray}</QueryClientProvider>);
		await user.click(screen.getByRole("button", { name: "Project: Standalone session" }));
		await screen.findByRole("menuitem", { name: "Local repo" });
		// By accessible name: an avatar's letter tile is hidden from it, and a Cloud
		// project's name ends with its Cloud mark.
		const items = screen.getAllByRole("menuitem");
		const order = [/^Standalone session$/, /^Cloud repo/, /^Local repo$/, /^Idle repo$/].map((name) => items.indexOf(screen.getByRole("menuitem", { name })));
		expect(order).toEqual([...order].sort((left, right) => left - right));
		expect(screen.queryByRole("menuitem", { name: /^Their repo/ })).toBeNull();
	});

	// A Cloud session of its own takes files as a project's task does: they
	// ride the first message of its Chat session.
	it("offers files on a Cloud project's task and on a Cloud session where the control plane takes them", () => {
		h.isCloudProject = true;
		h.offering = { ready: true, loaded: true, org: { id: "org-1" }, features: ["attachments", "standalone_agents"], maxAttachmentBytes: 25 * 1024 * 1024 };
		renderPage();
		expect(h.workspace?.holdAttachments).toBe(true);
		expect(h.workspace?.cloudAttachments).toEqual({ maxBytes: 25 * 1024 * 1024 });
		expect(h.workspace?.attachmentsRefusal).toBeUndefined();
		cleanup();
		render(<QueryClientProvider client={new QueryClient()}><NewChatPage projectId={CLOUD_STANDALONE_WORKSPACE_ID} /></QueryClientProvider>);
		expect(h.workspace?.holdAttachments).toBe(true);
		expect(h.workspace?.cloudAttachments).toEqual({ maxBytes: 25 * 1024 * 1024 });
		expect(h.workspace?.attachmentsRefusal).toBeUndefined();
	});

	it("says why a Cloud session takes no files where the control plane takes none", () => {
		h.isCloudProject = true;
		h.offering = { ready: true, loaded: true, org: { id: "org-1" }, features: ["standalone_agents"], maxAttachmentBytes: undefined };
		render(<QueryClientProvider client={new QueryClient()}><NewChatPage projectId={CLOUD_STANDALONE_WORKSPACE_ID} /></QueryClientProvider>);
		expect(h.workspace?.cloudAttachments).toBeUndefined();
		// A draft that brought files from another target keeps them, with why this one takes none.
		expect(h.workspace?.attachmentsRefusal).toBe("File attachments are not supported for cloud tasks yet.");
	});

	// A send whose answer was lost keeps the files it went with until its
	// outcome is known, even if the target stopped taking files meanwhile:
	// its retry carries them under the same request, and only a new send
	// meets the refusal.
	it("keeps a pending send's files held, without the refusal, until its outcome is known", async () => {
		h.isCloudProject = true;
		h.offering = { ready: true, loaded: true, org: { id: "org-1" }, features: [], maxAttachmentBytes: undefined };
		const page = renderPage();
		expect(h.workspace?.holdAttachments).toBe(false);
		expect(h.workspace?.attachmentsRefusal).toBe("Files can't start a task in this Cloud project yet. Remove them to continue.");
		prepareChatComposerDelivery(draftScope, { kind: "send", clientMessageId: "cid-1", requestText: "Read this", composerText: "Read this", attachments: [] });
		h.launch.mockRejectedValue(new TypeError("Failed to fetch"));
		await act(async () => {
			await Promise.resolve(h.workspace?.onSend?.("Read this", [{ mimeType: "text/plain", data: "aGk=" }], "cid-1")).catch(() => undefined);
		});
		page.refresh();
		expect(h.workspace?.holdAttachments).toBe(true);
		expect(h.workspace?.attachmentsRefusal).toBeUndefined();
	});

	it("opens a new Cloud standalone agent on the project the control plane made for it", async () => {
		h.isCloudProject = true;
		h.launch.mockImplementation(async () => {
			rememberStandaloneAgent("agent-sess-1", "agent-1");
			return "agent-sess-1";
		});
		render(<QueryClientProvider client={new QueryClient()}><NewChatPage projectId={CLOUD_STANDALONE_WORKSPACE_ID} /></QueryClientProvider>);
		await act(async () => { await h.workspace?.onSend?.("Fix the build", undefined, "cid-1"); });
		await waitFor(() => expect(h.navigate).toHaveBeenCalledWith(expect.objectContaining({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "agent-1", sessionId: "agent-sess-1" },
		})));
	});

	it("takes attachments before a workspace exists and uploads them with the task", async () => {
		h.launch.mockResolvedValue("sess-1");
		renderPage();
		expect(h.workspace?.holdAttachments).toBe(true);
		const files = [{ mimeType: "image/png", data: "iVBORw==", name: "shot.png" }];

		await act(async () => { await h.workspace?.onSend?.("What is this?", files, "cid-1"); });

		expect(h.launch).toHaveBeenCalledWith("What is this?", expect.objectContaining({ clientRequestId: "cid-1", attachments: files }));
	});

	it("takes the session's top bar from the send until the page returns the brief or closes", async () => {
		useUiStore.setState({ newChatSending: false });
		let refuse!: (error: unknown) => void;
		h.launch.mockReturnValueOnce(new Promise<string>((_, fail) => { refuse = fail; }));
		renderPage().showProject(STANDALONE_WORKSPACE_ID);
		expect(useUiStore.getState().newChatSending).toBe(false);
		expect(useUiStore.getState().startingStandaloneTitle).toBeUndefined();

		let sent!: Promise<unknown>;
		act(() => { sent = Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")).catch(() => undefined); });
		// Set before the first message paints, so it lands where the session shows it.
		expect(useUiStore.getState().newChatSending).toBe(true);
		expect(useUiStore.getState().startingStandaloneTitle).toBe("Fix the build");
		await waitFor(() => expect(h.launch).toHaveBeenCalled());
		await act(async () => {
			refuse(Object.assign(new Error("Agent is not installed"), { name: "TaskCreateError", code: "AGENT_NOT_INSTALLED" }));
			await sent;
		});
		expect(useUiStore.getState().newChatSending).toBe(false);
		expect(useUiStore.getState().startingStandaloneTitle).toBeUndefined();

		// Leaving mid-send gives the bar back too.
		h.launch.mockReturnValueOnce(new Promise<string>(() => undefined));
		act(() => { void Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-2")).catch(() => undefined); });
		expect(useUiStore.getState().newChatSending).toBe(true);
		cleanup();
		expect(useUiStore.getState().newChatSending).toBe(false);
		expect(useUiStore.getState().startingStandaloneTitle).toBeUndefined();
	});

	it("returns a refused brief to the composer and restores the selectors", async () => {
		h.launch.mockRejectedValue(Object.assign(new Error("Agent is not installed"), { name: "TaskCreateError", code: "AGENT_NOT_INSTALLED" }));
		renderPage();
		let outcome: unknown;
		await act(async () => {
			outcome = await Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")).catch((error: unknown) => error);
		});
		expect(outcome).toMatchObject({ message: "Agent is not installed", code: "TASK_CREATE_FAILED" });
		expect(h.workspace?.localEchos).toBeUndefined();
		expect(h.workspace?.draftSettings).toBeTruthy();
		expect(h.navigate).not.toHaveBeenCalled();
	});

	it("clears a typed model refusal so the next send uses the reviewed choice", async () => {
		h.launch.mockRejectedValueOnce(Object.assign(new Error("Review the agent default and start again"), { name: "TaskCreateError", code: "UNSUPPORTED_MODEL" }))
			.mockResolvedValueOnce("sess-2");
		renderPage();
		let refusal: unknown;
		await act(async () => {
			refusal = await Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")).catch((error: unknown) => error);
		});
		expect(refusal).toMatchObject({ code: "TASK_CREATE_FAILED" });
		expect(JSON.parse(window.localStorage.getItem("ao.newTask.pendingLaunch.v1") ?? "{}")).toEqual({});
		h.replay = { ...h.replay, model: "agent-default" };
		await act(async () => { await h.workspace?.onSend?.("Fix the build", undefined, "cid-2"); });
		expect(h.launch).toHaveBeenNthCalledWith(2, "Fix the build", expect.objectContaining({
			clientRequestId: "cid-2",
			replay: expect.objectContaining({ model: "agent-default" }),
		}));
	});

	it("shows the new branch input after a primary send conflict", async () => {
		h.launch.mockRejectedValue(new Error("Branch is in use"));
		const page = renderPage();
		await act(async () => {
			await Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")).catch(() => undefined);
		});
		const chooseBranch = vi.fn();
		h.error = "That branch is open in another worktree.";
		h.errorAction = {
			label: "Choose new branch",
			onClick: chooseBranch,
			input: {
				label: "New branch name",
				value: "",
				onChange: (value) => {
					if (h.errorAction?.input) h.errorAction.input.value = value;
					page.refresh();
				},
			},
		};
		act(() => page.refresh());
		expect(screen.getByRole("alert")).toHaveTextContent(h.error);
		const button = screen.getByRole("button", { name: "Choose new branch" });
		expect(button).toBeDisabled();
		fireEvent.change(screen.getByRole("textbox", { name: "New branch name" }), { target: { value: "fix/new-branch" } });
		expect(button).toBeEnabled();
		fireEvent.click(button);
		expect(chooseBranch).toHaveBeenCalledOnce();
	});

	it("keeps only the way out when the composer already shows the refused send's reason", async () => {
		const reason = "Out of usage credits. Tasks on your own compute use credits for orchestration. Ask an admin to add credits, or run on Orchestrator Cloud.";
		h.launch.mockRejectedValue(Object.assign(new Error(reason), { name: "TaskCreateError", code: "CREDITS_REQUIRED", status: 402 }));
		const page = renderPage();
		await act(async () => {
			await Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")).catch(() => undefined);
		});
		const runOnCloud = vi.fn();
		h.error = reason;
		h.errorAction = { label: "Run on Orchestrator Cloud", onClick: runOnCloud };
		act(() => page.refresh());
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.queryByText(reason)).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Run on Orchestrator Cloud" }));
		expect(runOnCloud).toHaveBeenCalledOnce();
	});

	it("shows the install action after a primary send reports a missing agent", async () => {
		h.launch.mockRejectedValue(new Error("Agent binary not found"));
		const page = renderPage();
		await act(async () => {
			await Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")).catch(() => undefined);
		});
		const openSettings = vi.fn();
		h.error = "This agent is not installed.";
		h.errorAction = { label: "Open Agent Harnesses", onClick: openSettings };
		act(() => page.refresh());
		expect(screen.getByRole("alert")).toHaveTextContent(h.error);
		fireEvent.click(screen.getByRole("button", { name: "Open Agent Harnesses" }));
		expect(openSettings).toHaveBeenCalledOnce();
	});

	it("offers Harness settings beside the no-agent message", () => {
		const openSettings = vi.fn();
		h.remoteLoadError = "No agent is ready. Set one up in Settings.";
		h.remoteLoadErrorAction = { label: "Open Agent Harnesses", onClick: openSettings };
		renderPage();
		expect(screen.getByRole("alert")).toHaveTextContent(h.remoteLoadError);
		fireEvent.click(screen.getByRole("button", { name: "Open Agent Harnesses" }));
		expect(openSettings).toHaveBeenCalledOnce();
	});

	it("keeps the Harness settings action after a send is refused for having no agent", async () => {
		const openSettings = vi.fn();
		h.canSubmit = false;
		h.remoteLoadError = "No agent is ready. Set one up in Settings.";
		h.remoteLoadErrorAction = { label: "Open Agent Harnesses", onClick: openSettings };
		renderPage();
		let refusal: unknown;
		await act(async () => {
			refusal = await Promise.resolve(h.workspace?.onSend?.("Set up my project", undefined, "cid-1")).catch((error: unknown) => error);
		});
		expect(refusal).toMatchObject({ message: h.remoteLoadError });
		// The composer shows the refused send's reason, so the notice keeps only the action.
		expect(screen.queryByText(h.remoteLoadError)).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Open Agent Harnesses" }));
		expect(openSettings).toHaveBeenCalledOnce();
	});

	it("leaves a lost response uncertain so the composer retries with the same request id", async () => {
		h.launch.mockRejectedValue(new TypeError("Failed to fetch"));
		renderPage();
		let outcome: unknown;
		await act(async () => {
			outcome = await Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")).catch((error: unknown) => error);
		});
		expect(outcome).toBeInstanceOf(TypeError);
		expect(outcome).not.toHaveProperty("code");
		expect(h.navigate).not.toHaveBeenCalled();
	});

	// A Cloud create's error carries the control plane's HTTP status.
	const createError = (message: string, status: number, code?: string) =>
		Object.assign(new Error(message), { name: "TaskCreateError", status, ...(code ? { code } : {}) });

	it.each([
		{ status: 500, code: "internal_error" },
		{ status: 502, code: undefined },
		{ status: 503, code: "unavailable" },
		{ status: 504, code: undefined },
		{ status: 429, code: "rate_limited" },
		{ status: 429, code: undefined },
	])("leaves a $status ($code) answer to a create uncertain, so the composer retries it with the same request id", async ({ status, code }) => {
		h.isCloudProject = true;
		// The composer holds the send while it is in flight, as it does in the app.
		prepareChatComposerDelivery(draftScope, { kind: "send", clientMessageId: "cid-1", requestText: "Fix the build", composerText: "Fix the build", attachments: [] });
		h.launch.mockRejectedValue(createError("The control plane could not finish the request.", status, code));
		renderPage();
		let outcome: unknown;
		await act(async () => {
			outcome = await Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")).catch((error: unknown) => error);
		});
		// The error itself, not a final refusal: the composer keeps the send and offers "Retry message safely".
		expect(outcome).toMatchObject({ status });
		expect(outcome).not.toMatchObject({ code: "TASK_CREATE_FAILED" });
		expect(JSON.parse(window.localStorage.getItem("ao.newTask.pendingLaunch.v1") ?? "{}").local).toMatchObject({ clientMessageId: "cid-1" });
		expect(h.navigate).not.toHaveBeenCalled();
	});

	it.each([
		{ status: 409, code: "WORKER_SLOTS_FULL", message: "All your plan's running sessions are in use." },
		{ status: 402, code: "PLAN_REQUIRED", message: "Cloud sessions need a plan." },
		{ status: 429, code: "WEEKLY_LIMIT_REACHED", message: "You have used this week's Cloud hours." },
		{ status: 422, code: "validation_error", message: "The brief is too long." },
	])("keeps a $status $code refusal final, with its own message", async ({ status, code, message }) => {
		h.isCloudProject = true;
		h.launch.mockRejectedValue(createError(message, status, code));
		renderPage();
		let outcome: unknown;
		await act(async () => {
			outcome = await Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")).catch((error: unknown) => error);
		});
		expect(outcome).toMatchObject({ message, code: "TASK_CREATE_FAILED" });
	});

	it("becomes a fresh new chat when it moved to another project during the hand-off", async () => {
		let resolve!: (sessionId: string) => void;
		h.launch.mockReturnValue(new Promise<string>((done) => { resolve = done; }));
		const page = renderPage();
		let sent!: Promise<unknown>;
		act(() => { sent = Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")); });
		await waitFor(() => expect(h.launch).toHaveBeenCalled());
		// The session exists; before the page hands over, a new task opens for another project.
		await act(async () => {
			resolve("sess-1");
			page.showProject("proj-2");
			await sent;
		});
		await waitFor(() => expect(h.workspace?.localEchos).toBeUndefined());
		expect(h.navigate).not.toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({ sessionId: "sess-1" }) }));
		expect(h.workspace?.busy).toBe(false);
	});

	it("lets a starting send finish in the background on a New Task request, under a fresh page", async () => {
		useUiStore.setState({ newChatBackgroundStarts: [] });
		let resolve!: (sessionId: string) => void;
		h.launch.mockReturnValue(new Promise<string>((done) => { resolve = done; }));
		const queryClient = renderPage();
		let sent!: Promise<unknown>;
		act(() => { sent = Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")); });
		await waitFor(() => expect(h.launch).toHaveBeenCalled());
		const takeDraft = vi.fn(() => ({ text: "Also add tests", send: true }));
		h.workspace!.composerRef!.current = { focus: vi.fn(), isEmpty: () => false, setDraft: vi.fn(), takeDraft };
		const pageKey = useUiStore.getState().newChatPageKey;

		// ⌘N for the same project changes no URL: the composer is let go now and the page remounts.
		act(() => { useUiStore.setState((state) => ({ newChatResetNonce: state.newChatResetNonce + 1 })); });
		await act(async () => { await sent; });
		expect(takeDraft).toHaveBeenCalledOnce();
		expect(useUiStore.getState().newChatBackgroundStarts).toEqual([{ id: "cid-1", hostKey: "local", name: "Fix the build" }]);
		await waitFor(() => expect(useUiStore.getState().newChatPageKey).toBe(pageKey + 1));
		act(() => queryClient.remount());
		expect(screen.getByRole("status").textContent).toBe("Starting “Fix the build” in the background…");

		await act(async () => {
			resolve("sess-1");
			await new Promise((done) => setTimeout(done, 0));
		});
		await waitFor(() => expect(useUiStore.getState().newChatBackgroundStarts).toEqual([]));
		expect(queryClient.getQueryData(["conversation-local-echos"])).toEqual({
			"sess-1": [expect.objectContaining({ clientMessageId: "cid-1", text: "Fix the build", opening: true })],
		});
		// Nobody watches a background start, so the follow-up waits unsent in its session's box.
		expect(takeComposerHandoff("sess-1")).toEqual({ text: "Also add tests", send: false });
		expect(h.navigate).not.toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({ sessionId: "sess-1" }) }));
	});

	it("gives a background start's follow-up to its session's composer when that is already open", async () => {
		useUiStore.setState({ newChatBackgroundStarts: [] });
		let resolve!: (sessionId: string) => void;
		h.launch.mockReturnValue(new Promise<string>((done) => { resolve = done; }));
		renderPage();
		let sent!: Promise<unknown>;
		act(() => { sent = Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")); });
		await waitFor(() => expect(h.launch).toHaveBeenCalled());
		h.workspace!.composerRef!.current = { focus: vi.fn(), isEmpty: () => false, setDraft: vi.fn(), takeDraft: () => ({ text: "Also add tests", send: true }) };
		act(() => { useUiStore.setState((state) => ({ newChatResetNonce: state.newChatResetNonce + 1 })); });
		await act(async () => { await sent; });

		// The session was opened from the sidebar before its create answered.
		const received: ({ text: string; send: boolean } | undefined)[] = [];
		const unsubscribe = watchComposerHandoff("sess-1", () => received.push(takeComposerHandoff("sess-1")));
		await act(async () => {
			resolve("sess-1");
			await new Promise((done) => setTimeout(done, 0));
		});
		await waitFor(() => expect(received).toEqual([{ text: "Also add tests", send: false }]));
		expect(takeComposerHandoff("sess-1")).toBeUndefined();
		unsubscribe();
	});

	it("keeps a retry of a send whose answer was lost on its page through a New Task request", async () => {
		useUiStore.setState({ newChatBackgroundStarts: [], globalToasts: [], globalToast: null });
		prepareChatComposerDelivery(draftScope, { kind: "send", clientMessageId: "cid-1", requestText: "Fix the build", composerText: "Fix the build", attachments: [] });
		window.localStorage.setItem("ao.newTask.pendingLaunch.v1", JSON.stringify({ local: { clientMessageId: "cid-1", projectId: "proj-1", replay: h.replay, settings: {} } }));
		let refuse!: (error: unknown) => void;
		h.launch.mockReturnValue(new Promise<string>((_, fail) => { refuse = fail; }));
		renderPage();
		let outcome!: Promise<unknown>;
		act(() => { outcome = Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")).catch((error: unknown) => error); });
		await waitFor(() => expect(h.launch).toHaveBeenCalled());
		act(() => { useUiStore.setState((state) => ({ newChatResetNonce: state.newChatResetNonce + 1 })); });
		expect(useUiStore.getState().newChatBackgroundStarts).toEqual([]);

		await act(async () => {
			refuse(Object.assign(new Error("Agent is not installed"), { name: "TaskCreateError", code: "AGENT_NOT_INSTALLED" }));
			await outcome;
		});
		expect(await outcome).toMatchObject({ code: "AGENT_NOT_INSTALLED" });
		expect(useUiStore.getState().globalToast).toBeNull();
	});

	it("lets go of a send asked to before its launch began, once it begins", async () => {
		useUiStore.setState({ newChatBackgroundStarts: [] });
		h.canSubmit = false;
		h.launch.mockReturnValue(new Promise<string>(() => undefined));
		const page = renderPage();
		let sent!: Promise<unknown>;
		act(() => { sent = Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")); });
		act(() => { useUiStore.setState((state) => ({ newChatResetNonce: state.newChatResetNonce + 1 })); });
		expect(useUiStore.getState().newChatBackgroundStarts).toEqual([]);

		h.canSubmit = true;
		act(() => page.refresh());
		await act(async () => { await sent; });
		expect(h.launch).toHaveBeenCalledOnce();
		expect(useUiStore.getState().newChatBackgroundStarts).toEqual([{ id: "cid-1", hostKey: "local", name: "Fix the build" }]);
	});

	it("says a background start failed and restores its brief from the toast once the box is free", async () => {
		useUiStore.setState({ newChatBackgroundStarts: [], globalToasts: [], globalToast: null });
		let refuse!: (error: unknown) => void;
		h.launch.mockReturnValue(new Promise<string>((_, fail) => { refuse = fail; }));
		renderPage();
		let sent!: Promise<unknown>;
		act(() => { sent = Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")); });
		await waitFor(() => expect(h.launch).toHaveBeenCalled());
		act(() => { useUiStore.setState((state) => ({ newChatResetNonce: state.newChatResetNonce + 1 })); });
		await act(async () => { await sent; });

		await act(async () => {
			refuse(Object.assign(new Error("Agent is not installed"), { name: "TaskCreateError", code: "AGENT_NOT_INSTALLED" }));
			await new Promise((done) => setTimeout(done, 0));
		});
		const toast = useUiStore.getState().globalToast;
		expect(toast).toMatchObject({ title: "“Fix the build” didn't start", body: "Agent is not installed", tone: "error", durationMs: 0, action: { label: "Restore message" } });
		expect(useUiStore.getState().newChatBackgroundStarts).toEqual([]);

		// A box holding another message, or a send from the fresh page, keeps the brief in its toast.
		writeChatComposerText(draftScope, "Something new");
		act(() => toast?.action?.run());
		let again = useUiStore.getState().globalToast;
		expect(again).toMatchObject({ title: "“Fix the build” didn't start", body: "Send or clear the message box, then restore this one.", action: { label: "Restore message" } });
		expect(again?.nonce).not.toBe(toast?.nonce);
		expect(readChatSessionDraft(draftScope).composer.text).toBe("Something new");
		writeChatComposerText(draftScope, "");
		// Typing the box holds but could not save counts too.
		h.workspace!.composerRef!.current = { focus: vi.fn(), isEmpty: () => false, setDraft: vi.fn(), takeDraft: vi.fn() };
		act(() => again?.action?.run());
		again = useUiStore.getState().globalToast;
		expect(again?.body).toBe("Send or clear the message box, then restore this one.");
		expect(readChatSessionDraft(draftScope).composer.text).toBe("");
		// So does a file still being read, which would land in the restored brief.
		h.workspace!.composerRef!.current = { focus: vi.fn(), isEmpty: () => true, hasPendingAttachments: () => true, setDraft: vi.fn(), takeDraft: vi.fn() };
		act(() => again?.action?.run());
		again = useUiStore.getState().globalToast;
		expect(again?.body).toBe("Send or clear the message box, then restore this one.");
		expect(readChatSessionDraft(draftScope).composer.text).toBe("");
		h.workspace!.composerRef!.current = { focus: vi.fn(), isEmpty: () => true, setDraft: vi.fn(), takeDraft: vi.fn() };
		const token = beginChatComposerMutation(draftScope)!;
		act(() => again?.action?.run());
		again = useUiStore.getState().globalToast;
		expect(again?.body).toBe("Send or clear the message box, then restore this one.");
		cancelChatComposerMutation(draftScope, token);

		const nonce = useUiStore.getState().newTaskRequest?.nonce;
		act(() => again?.action?.run());
		expect(readChatSessionDraft(draftScope).composer.text).toBe("Fix the build");
		expect(useUiStore.getState().newTaskRequest).toMatchObject({ projectId: "proj-1" });
		expect(useUiStore.getState().newTaskRequest?.nonce).not.toBe(nonce);
	});

	it("says a background start whose answer was lost may have started anyway", async () => {
		useUiStore.setState({ newChatBackgroundStarts: [], globalToasts: [], globalToast: null });
		let refuse!: (error: unknown) => void;
		h.launch.mockReturnValue(new Promise<string>((_, fail) => { refuse = fail; }));
		renderPage();
		let sent!: Promise<unknown>;
		act(() => { sent = Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")); });
		await waitFor(() => expect(h.launch).toHaveBeenCalled());
		act(() => { useUiStore.setState((state) => ({ newChatResetNonce: state.newChatResetNonce + 1 })); });
		await act(async () => { await sent; });

		await act(async () => {
			refuse(new TypeError("Failed to fetch"));
			await new Promise((done) => setTimeout(done, 0));
		});
		expect(useUiStore.getState().globalToast).toMatchObject({
			title: "Couldn't confirm “Fix the build” started",
			body: "Check the sidebar before you send it again.",
			action: { label: "Restore message" },
		});
		// Nothing goes back on its own: it may already be running.
		expect(readChatSessionDraft(draftScope).composer.text).toBe("");
	});

	it("starts the fallback once when its button is clicked twice", async () => {
		h.fallbackAction = "tui";
		h.launchFallback.mockReturnValue(new Promise<string>(() => undefined));
		writeChatComposerText(draftScope, "Fix the build");
		renderPage();
		const button = screen.getByRole("button", { name: "Create as Terminal UI" });
		act(() => {
			fireEvent.click(button);
			fireEvent.click(button);
		});
		expect(h.launchFallback).toHaveBeenCalledTimes(1);
	});

	it.each(["tui", "bypass-permissions"])("passes the current held files to the %s fallback and waits for preparation", async (fallback) => {
		h.fallbackAction = fallback;
		h.launchFallback.mockResolvedValue("fallback-session");
		writeChatComposerText(draftScope, "Read the attached file");
		renderPage();
		const files = [{ mimeType: "text/plain", data: btoa("hello"), name: "notes.txt" }];
		const removedFile = { mimeType: "image/png", data: "iVBORw==", name: "removed.png" };
		act(() => h.workspace?.onHeldAttachmentsChange?.([...files, removedFile], true));
		const button = screen.getByRole("button", { name: "Create as Terminal UI" });
		expect(button).toBeDisabled();

		act(() => h.workspace?.onHeldAttachmentsChange?.(files, false));
		await act(async () => fireEvent.click(button));
		expect(h.launchFallback).toHaveBeenCalledWith("Read the attached file", expect.any(String), files, undefined);
	});

	it("keeps a refused retry on its project and shows why", async () => {
		prepareChatComposerDelivery(draftScope, { kind: "send", clientMessageId: "cid-1", requestText: "Fix the build", composerText: "Fix the build", attachments: [] });
		h.launch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
		renderPage();
		await act(async () => {
			await Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")).catch(() => undefined);
		});
		h.launch.mockRejectedValueOnce(Object.assign(new Error("Claude Code needs you to sign in again."), { name: "TaskCreateError", code: "AGENT_AUTH_REQUIRED" }));
		let outcome: unknown;
		await act(async () => {
			outcome = await Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-1")).catch((error: unknown) => error);
		});
		// The composer still holds the first attempt, whose outcome is unknown.
		expect(outcome).toMatchObject({ code: "AGENT_AUTH_REQUIRED" });
		expect(JSON.parse(window.localStorage.getItem("ao.newTask.pendingLaunch.v1") ?? "{}").local).toMatchObject({ clientMessageId: "cid-1", projectId: "proj-1" });
		expect(screen.getByRole("alert")).toHaveTextContent("Claude Code needs you to sign in again.");
	});
});

describe("New chats on the host chosen in Settings", () => {
	const REPO = "github.com/acme/app";
	type Search = { project?: string; host?: string };
	let testSuite = true;
	let client: QueryClient;

	/** The page at an address, following its own navigations as the /new route does. */
	function openAt(start: Search) {
		client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(["settings"], { testSuite });
		function Address() {
			const [search, setSearch] = useState(start);
			h.navigate.mockImplementation(({ search: next }: { search: Search }) => setSearch(next));
			return <NewChatPage key={search.host ?? "local"} projectId={search.project ?? STANDALONE_WORKSPACE_ID} hostId={search.host} />;
		}
		const view = render(<QueryClientProvider client={client}><Address /></QueryClientProvider>);
		let tray: ReturnType<typeof render> | undefined;
		return {
			refresh: () => view.rerender(<QueryClientProvider client={client}><Address /></QueryClientProvider>),
			tray: () => {
				tray?.unmount();
				tray = render(<QueryClientProvider client={client}>{h.workspace?.composerTray}</QueryClientProvider>);
				return tray.container;
			},
		};
	}
	const host = (status: "connecting" | "connected" | "offline") => act(() => publishSavedRemoteHosts([{ hostId: "box", label: "Build box", status }]));
	const type = (text: string) => {
		writeChatComposerText(draftScope, text);
		h.workspace!.composerRef!.current = { focus: vi.fn(), isEmpty: () => !text, setDraft: vi.fn(), takeDraft: vi.fn() };
	};
	const draftOn = (hostId: string) => readChatSessionDraft({ sessionId: `new-chat:${hostId}`, incarnation: `new-chat:${hostId}` }).composer.text;

	beforeEach(() => {
		h.workspaces = [
			{ id: "proj-1", name: "App", kind: "project", repoKey: REPO, sessions: [] },
			{ id: "local-only", name: "Notes", kind: "project", repoKey: "github.com/acme/notes", sessions: [] },
		];
		h.remoteWorkspaces = [{ id: "app-there", name: "App", kind: "project", hostId: "box", repoKey: REPO, sessions: [] }];
		testSuite = true;
		useUiStore.setState({ defaultHost: "box", developerMode: true });
		host("connected");
	});
	afterEach(() => {
		useUiStore.setState({ defaultHost: "local", developerMode: false, newChatSentTo: undefined });
		act(() => publishSavedRemoteHosts([]));
		h.navigate.mockReset();
	});

	it("changes nothing while this computer is the choice, or once the chosen host is gone", () => {
		useUiStore.setState({ defaultHost: "local" });
		const page = openAt({ project: "proj-1" });
		// Developer mode's own picker, which says nothing of a chosen host.
		expect(within(page.tray()).getByRole("button", { name: "Run on This computer" })).toBeInTheDocument();
		expect(within(page.tray()).queryByRole("status")).toBeNull();
		act(() => {
			publishSavedRemoteHosts([]);
			useUiStore.setState({ defaultHost: "box" });
		});
		expect(within(page.tray()).getByRole("button", { name: "Run on This computer" })).toBeInTheDocument();
		expect(within(page.tray()).queryByRole("status")).toBeNull();
		expect(h.navigate).not.toHaveBeenCalled();
	});

	it.each([
		["Test suite is off", { testSuite: false, developerMode: true }],
		["Developer mode is off, with Test suite still on", { testSuite: true, developerMode: false }],
	])("starts here while %s, whatever host was chosen", (_, off) => {
		testSuite = off.testSuite;
		useUiStore.setState({ developerMode: off.developerMode });
		const page = openAt({ project: "proj-1" });
		expect(h.navigate).not.toHaveBeenCalled();
		expect(h.workspace?.remoteHostId).toBeUndefined();
		host("offline");
		expect(page.tray()).not.toHaveTextContent("Build box");
	});

	it("opens on the host's copy of the repository with the typed brief, never showing this computer's page", () => {
		writeChatComposerText(draftScope, "Fix the build");
		const page = openAt({ project: "proj-1" });
		expect(h.navigate.mock.calls).toEqual([[{ to: "/new", search: { project: "app-there", host: "box" }, replace: true }]]);
		expect(h.workspace?.remoteHostId).toBe("box");
		expect(h.remoteHostWorkspaceQuery).not.toHaveBeenCalledWith({ enabled: false, subscribed: false });
		// Moved, not copied: a brief sent from the host must not come back with the next new chat.
		expect([draftOn("box"), draftOn("local")]).toEqual(["Fix the build", ""]);
		page.tray();
		expect(screen.getByRole("button", { name: "Run on Build box" })).toBeInTheDocument();
	});

	it.each([
		["Test suite is switched off", () => client.setQueryData(["settings"], { testSuite: false })],
		["Developer mode is switched off", () => useUiStore.setState({ developerMode: false })],
		["this computer is chosen again", () => useUiStore.setState({ defaultHost: "local" })],
	])("comes back with the typed brief when %s", async (_, change) => {
		writeChatComposerText(draftScope, "Fix the build");
		openAt({ project: "proj-1" });
		expect(h.workspace?.remoteHostId).toBe("box");
		act(() => { change(); });
		await waitFor(() => expect(h.navigate).toHaveBeenLastCalledWith({ to: "/new", search: { project: "proj-1", host: undefined }, replace: true }));
		expect(h.workspace?.remoteHostId).toBeUndefined();
		expect([draftOn("box"), draftOn("local")]).toEqual(["", "Fix the build"]);
		expect(h.navigate).toHaveBeenCalledTimes(2);
	});

	it("stays on the same host's project once the person opens it there, after a chat came back from it", async () => {
		openAt({ project: "proj-1" });
		act(() => useUiStore.setState({ developerMode: false }));
		await waitFor(() => expect(h.workspace?.remoteHostId).toBeUndefined());
		cleanup();
		h.navigate.mockClear();

		openAt({ project: "app-there", host: "box" });
		expect(h.workspace?.remoteHostId).toBe("box");
		expect(h.navigate).not.toHaveBeenCalled();
	});

	it("stays there too when the person asked for that project while its page was open", () => {
		openAt({ project: "proj-1" });
		expect(h.workspace?.remoteHostId).toBe("box");
		act(() => useUiStore.getState().requestNewTask("app-there", "box"));
		h.navigate.mockClear();
		act(() => useUiStore.setState({ developerMode: false }));
		expect(h.workspace?.remoteHostId).toBe("box");
		expect(h.navigate).not.toHaveBeenCalled();
	});

	it("stays on a host that the person opened, or with files on it, when Test suite is switched off", () => {
		openAt({ project: "app-there", host: "box" });
		act(() => useUiStore.setState({ developerMode: false }));
		expect(h.workspace?.remoteHostId).toBe("box");
		cleanup();

		useUiStore.setState({ developerMode: true });
		openAt({ project: "proj-1" });
		writeChatAttachments({ sessionId: "new-chat:box", incarnation: "new-chat:box" }, [{ id: "a", path: ".ao/attachments/a.png", name: "a.png", mimeType: "image/png", bytes: 1 }]);
		act(() => useUiStore.setState({ developerMode: false }));
		expect(h.workspace?.remoteHostId).toBe("box");
	});

	it("keeps this computer once it is picked for the chat, whichever project the chat then moves to", async () => {
		const user = userEvent.setup();
		const page = openAt({ project: "proj-1" });
		page.tray();
		await user.click(screen.getByRole("button", { name: "Run on Build box" }));
		await user.click(screen.getByRole("menuitem", { name: "This computer" }));
		expect(h.navigate).toHaveBeenLastCalledWith({ to: "/new", search: { project: "proj-1", host: "local" }, replace: true });
		expect(h.workspace?.remoteHostId).toBeUndefined();
		page.tray();
		await user.click(screen.getByRole("button", { name: "Project: App" }));
		await user.click(screen.getByRole("menuitem", { name: "Notes" }));
		expect(h.navigate).toHaveBeenLastCalledWith({ to: "/new", search: { project: "local-only", host: "local" }, replace: true });
		page.refresh();
		expect(h.navigate).toHaveBeenCalledTimes(3);
	});

	it("takes this computer's copy of the open project as a pick of this computer, and another project as no pick", async () => {
		const user = userEvent.setup();
		const page = openAt({});
		expect(h.navigate).toHaveBeenLastCalledWith(expect.objectContaining({ search: { project: STANDALONE_WORKSPACE_ID, host: "box" } }));
		page.tray();
		await user.click(screen.getByRole("button", { name: /^Project: Standalone session/ }));
		await user.click(screen.getByRole("menuitem", { name: "App" }));
		expect(h.navigate).toHaveBeenLastCalledWith(expect.objectContaining({ search: { project: "app-there", host: "box" } }));
		page.tray();
		await user.click(screen.getByRole("button", { name: "Project: App" }));
		await user.click(screen.getByRole("menuitem", { name: "App" }));
		expect(h.navigate).toHaveBeenLastCalledWith(expect.objectContaining({ search: { project: "proj-1", host: "local" } }));
		expect(h.workspace?.remoteHostId).toBeUndefined();
	});

	it("leaves a chat on the computer its address names", () => {
		openAt({ project: "proj-1", host: "studio" });
		expect(h.workspace?.remoteHostId).toBe("studio");
		cleanup();
		openAt({ project: "proj-1", host: "local" });
		expect(h.workspace?.remoteHostId).toBeUndefined();
		expect(h.navigate).not.toHaveBeenCalled();
	});

	it("starts here and says why when the host is offline or lacks the repository", () => {
		host("offline");
		const offline = openAt({ project: "proj-1" });
		expect(offline.tray()).toHaveTextContent("This computer· Build box is offline");
		cleanup();
		host("connected");
		const missing = openAt({ project: "local-only" });
		expect(missing.tray()).toHaveTextContent("This computer· Project not on Build box");
		expect(h.navigate).not.toHaveBeenCalled();
	});

	it("moves once a host still connecting is there, but not a brief typed after the page said it starts here", () => {
		host("connecting");
		const page = openAt({ project: "proj-1" });
		expect(page.tray()).toHaveTextContent("This computer· Connecting to Build box…");
		type("Fix the build");
		host("connected");
		expect(h.workspace?.remoteHostId).toBe("box");
		expect(draftOn("box")).toBe("Fix the build");
		cleanup();
		h.navigate.mockClear();
		host("offline");
		openAt({ project: "proj-1" });
		type("Add tests");
		host("connected");
		expect(h.navigate).not.toHaveBeenCalled();
		expect(draftOn("local")).toBe("Add tests");
	});

	it("does not leave a starting send or a brief with files behind", async () => {
		host("connecting");
		h.launch.mockReturnValue(new Promise(() => undefined));
		openAt({ project: "proj-1" });
		await act(async () => { void h.workspace?.onSend?.("Fix the build", undefined, "cid-1"); });
		host("connected");
		expect(h.navigate).not.toHaveBeenCalled();
		cleanup();
		writeChatAttachments(draftScope, [{ id: "a", path: ".ao/attachments/a.png", name: "a.png", mimeType: "image/png", bytes: 1 }]);
		openAt({ project: "proj-1" });
		expect(h.navigate).not.toHaveBeenCalled();
	});
});

describe("Home (the New session page the app opens on)", () => {
	const orchestrators = (n: number) => Array.from({ length: n }, (_, i) => ({
		id: `proj-${i}`, name: `proj-${i}`, kind: "project",
		sessions: [{ id: `proj-${i}-orchestrator`, kind: "orchestrator", status: "idle", createdAt: new Date(Date.UTC(2026, 11, 20 - i)).toISOString(), prs: [] }],
	}));
	const renderAt = (home: boolean) =>
		render(<QueryClientProvider client={new QueryClient()}><NewChatPage home={home} projectId={STANDALONE_WORKSPACE_ID} /></QueryClientProvider>);

	it("shows the recent orchestrators under the composer: 3, then up to 10 after Show more", () => {
		h.workspaces = orchestrators(12);
		renderAt(true);
		expect(screen.getByTestId("home-recents")).toBeInTheDocument();
		expect(screen.getByText("proj-2")).toBeInTheDocument();
		expect(screen.queryByText("proj-3")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Show more" }));
		expect(screen.getByText("proj-9")).toBeInTheDocument();
		expect(screen.queryByText("proj-10")).toBeNull();
	});

	it("keeps a project pick on Home, so its recents stay", async () => {
		h.workspaces = [{ id: "proj-1", name: "Project", kind: "project", sessions: [] }];
		renderAt(true);
		const tray = h.workspace?.composerTray;
		cleanup();
		render(<QueryClientProvider client={new QueryClient()}>{tray}</QueryClientProvider>);
		await userEvent.setup().click(screen.getByRole("button", { name: "Project: Standalone session" }));
		await userEvent.setup().click(await screen.findByRole("menuitem", { name: "Project" }));
		expect(h.navigate).toHaveBeenLastCalledWith({ to: "/", search: { project: "proj-1", host: undefined }, replace: true });
	});

	it("leaving Home mid-send lets the send finish in the background; the '+' page is unchanged", async () => {
		for (const home of [true, false]) {
			useUiStore.setState({ newChatBackgroundStarts: [] });
			h.launch.mockReset().mockReturnValue(new Promise<string>(() => {}));
			const { unmount } = renderAt(home);
			act(() => { void h.workspace?.onSend?.("Fix the build", undefined, `cid-${home}`); });
			await waitFor(() => expect(h.launch).toHaveBeenCalled());
			const takeDraft = vi.fn(() => ({ text: "Also add tests", send: true }));
			h.workspace!.composerRef!.current = { focus: vi.fn(), isEmpty: () => false, setDraft: vi.fn(), takeDraft };
			unmount();
			expect(useUiStore.getState().newChatBackgroundStarts).toEqual(home ? [{ id: "cid-true", hostKey: "local", name: "Fix the build" }] : []);
			// Home's follow-up goes with the send, to its session.
			expect(takeDraft).toHaveBeenCalledTimes(home ? 1 : 0);
		}
	});

	it("a New Task from Home detaches an in-flight launch first, so /new opens editable, and a late refusal is still reported", async () => {
		useUiStore.setState({ newChatBackgroundStarts: [], globalToasts: [], globalToast: null });
		let refuse!: (error: Error) => void;
		h.launch.mockReset().mockReturnValue(new Promise<string>((_, reject) => { refuse = reject; }));
		const pageKey = useUiStore.getState().newChatPageKey;
		const { unmount } = renderAt(true);
		let sent!: Promise<unknown>;
		act(() => { sent = Promise.resolve(h.workspace?.onSend?.("Fix the build", undefined, "cid-home")).catch((error: unknown) => error); });
		await waitFor(() => expect(h.launch).toHaveBeenCalled());
		// NewTaskNavigator resets Home before it navigates away.
		act(() => { useUiStore.setState((state) => ({ newChatResetNonce: state.newChatResetNonce + 1 })); });
		await act(async () => { await sent; });
		expect(useUiStore.getState().newChatBackgroundStarts).toEqual([{ id: "cid-home", hostKey: "local", name: "Fix the build" }]);
		await waitFor(() => expect(useUiStore.getState().newChatPageKey).toBe(pageKey + 1));
		unmount();
		// The page /new opens on is not held by the launch.
		renderAt(false);
		expect(h.workspace?.busy).toBe(false);
		await act(async () => {
			refuse(Object.assign(new Error("Agent is not installed"), { name: "TaskCreateError", code: "AGENT_NOT_INSTALLED" }));
			await new Promise((done) => setTimeout(done, 0));
		});
		expect(useUiStore.getState().globalToast?.title ?? useUiStore.getState().globalToasts.at(-1)?.title).toContain("Fix the build");
	});

	it("the '+' New session page has no recents", () => {
		h.workspaces = orchestrators(5);
		renderAt(false);
		expect(screen.queryByTestId("home-recents")).toBeNull();
		expect(screen.queryByText("proj-0")).toBeNull();
	});
});

describe("New chat opened from Report a problem", () => {
	const saveSend = (projectId: string) => window.localStorage.setItem("ao.newTask.pendingLaunch.v1", JSON.stringify({
		local: { clientMessageId: "cid-1", projectId, replay: {}, settings: {} },
	}));
	const renderReport = (projectId: string, report: boolean) => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const page = (id: string) => <QueryClientProvider client={queryClient}><NewChatPage projectId={id} report={report} /></QueryClientProvider>;
		const { rerender } = render(page(projectId));
		return { queryClient, refresh: () => rerender(page(projectId)) };
	};
	const picker = (queryClient: QueryClient) => {
		render(<QueryClientProvider client={queryClient}>{h.workspace?.composerTray}</QueryClientProvider>);
		return screen.getByRole("button", { name: /^Project: / });
	};
	beforeEach(() => prepareChatComposerDelivery(draftScope, { kind: "send", clientMessageId: "cid-1", requestText: "Fix the build", composerText: "Fix the build", attachments: [] }));

	it.each([
		{ report: true, heading: "What went wrong?" },
		{ report: false, heading: undefined },
	])("overrides the welcome heading only for report mode (report: $report)", ({ report, heading }) => {
		renderReport(STANDALONE_WORKSPACE_ID, report);
		expect(h.workspace?.welcomeHeading).toBe(heading);
	});

	it("stays on Scratchpad with the project picker locked", () => {
		const { queryClient } = renderReport(STANDALONE_WORKSPACE_ID, true);
		expect(picker(queryClient)).toBeDisabled();
		expect(h.navigate).not.toHaveBeenCalled();
	});

	it("leaves the project picker open on a normal new chat", () => {
		const { queryClient } = renderReport(STANDALONE_WORKSPACE_ID, false);
		expect(picker(queryClient)).toBeEnabled();
	});

	it("follows a saved send to its project, still as a report", () => {
		saveSend("proj-1");
		renderReport(STANDALONE_WORKSPACE_ID, true);
		expect(h.navigate).toHaveBeenCalledWith({ to: "/new", search: { project: "proj-1", host: undefined, report: true }, replace: true });
	});

	it("waits for a saved send on its project, then returns to Scratchpad", () => {
		saveSend("proj-1");
		const { refresh } = renderReport("proj-1", true);
		expect(h.navigate).not.toHaveBeenCalled();
		window.localStorage.removeItem("ao.newTask.pendingLaunch.v1");
		refresh();
		expect(h.navigate).toHaveBeenCalledWith({ to: "/new", search: { host: undefined, report: true }, replace: true });
	});

	it("leaves a normal new chat on its project", () => {
		renderReport("proj-1", false);
		expect(h.navigate).not.toHaveBeenCalled();
	});

	it.each([
		{ report: false, left: "keep this" },
		{ report: true, left: `${REPORT_PROBLEM_PROMPT}\n\nkeep this` },
	])("takes the report prompt out only for a normal new chat (report: $report)", ({ report, left }) => {
		window.localStorage.clear();
		writeChatComposerText(draftScope, `${REPORT_PROBLEM_PROMPT}\n\nkeep this`);
		renderReport(STANDALONE_WORKSPACE_ID, report);
		expect(readChatSessionDraft(draftScope).composer.text).toBe(left);
	});
});

describe("New Chat permission menu capabilities", () => {
	it.each([false, true])("offers only Kimi's default with saved template %s", async (saved) => {
		h.harness = "kimi";
		h.approvalMode = "default";
		h.approvalModes = ["default"];
		if (saved) rememberChatSettingsTemplate("kimi", undefined, { options: [
			{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-6", choices: [{ value: "gpt-6", name: "GPT-6" }] },
			{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "auto", choices: [
				{ value: "default", name: "Default", permissionMode: "default" },
				{ value: "auto", name: "Auto", permissionMode: "auto" },
				{ value: "bypass", name: "Bypass", permissionMode: "bypass-permissions" },
			] },
		] });
		const queryClient = renderPage();
		render(<QueryClientProvider client={queryClient}>{h.workspace?.draftSettings}</QueryClientProvider>);
		await userEvent.click(screen.getByRole("button", { name: saved ? "Mode" : "Approval policy for the next turn" }));
		expect(screen.getAllByRole("menuitemradio")).toHaveLength(1);
		expect(screen.getByRole("menuitemradio")).toHaveTextContent("Use agent permissions");
		expect(screen.queryByRole("menuitemradio", { name: /Auto-approve/ })).toBeNull();
		expect(screen.queryByRole("menuitemradio", { name: /Bypass/ })).toBeNull();
	});
	it("does not advertise generic permissions before capability discovery", () => {
		h.harness = "kimi";
		h.approvalModes = [];
		const queryClient = renderPage();
		render(<QueryClientProvider client={queryClient}>{h.workspace?.draftSettings}</QueryClientProvider>);
		expect(screen.queryByRole("button", { name: "Approval policy for the next turn" })).toBeNull();
		expect(screen.queryByText("Auto-approve")).toBeNull();
	});
});

describe("New Chat model menu", () => {
	// This computer's Claude Code defaults to Fable, so its saved bar describes its
	// Default row as Fable 5.2 beside a Fable 5.2 row of its own.
	const rememberLocalClaudeBar = () => rememberChatSettingsTemplate("claude-code", undefined, { options: [
		{ id: "model", name: "Model", category: "model", type: "select", currentValue: "default", choices: [
			{ value: "default", name: "Default (recommended)", description: "Fable 5.2" },
			{ value: "sonnet", name: "Sonnet 5.5" },
			{ value: "fable", name: "Fable 5.2" },
			{ value: "opus", name: "Opus 5.5" },
		] },
	] });
	const catalog: ChatModel[] = [
		{ id: "sonnet", displayName: "Sonnet 5.5", default: true },
		{ id: "fable", displayName: "Fable 5.2", default: false },
		{ id: "opus", displayName: "Opus 5.5", default: false },
	];

	it("lists Cloud's own models for a Cloud task, not this computer's saved Claude Code bar", () => {
		h.harness = "claude-code";
		h.isCloudProject = true;
		h.chatModels = catalog;
		h.model = "sonnet";
		rememberLocalClaudeBar();
		const queryClient = renderPage();
		// Drawn from Cloud's catalog, as the session's own bar is, not from this computer's agent.
		expect(h.workspace?.draftSettings).toEqual(expect.objectContaining({ props: { children: expect.objectContaining({
			props: expect.objectContaining({ models: catalog, configOptions: undefined }),
		}) } }));
		render(<QueryClientProvider client={queryClient}>{h.workspace?.draftSettings}</QueryClientProvider>);
		expect(modelPicker.current?.models.map((model) => [model.id, model.label])).toEqual([
			["sonnet", "Sonnet 5.5"], ["fable", "Fable 5.2"], ["opus", "Opus 5.5"],
		]);
		expect(modelPicker.current?.modelId).toBe("sonnet");
		// Cloud's chat does not keep Ultracode for later messages, so a Cloud task does not offer it.
		expect(modelPicker.current?.onToggleUltracode).toBeUndefined();
	});

	it("asks for Ultracode in the opening message and keeps it on in the session's chat", async () => {
		h.harness = "claude-code";
		h.chatModels = catalog;
		h.model = "sonnet";
		h.launch.mockResolvedValue("sess-1");
		const queryClient = renderPage();
		render(<QueryClientProvider client={queryClient}>{h.workspace?.draftSettings}</QueryClientProvider>);
		expect(modelPicker.current?.ultracode).toBe(false);
		act(() => modelPicker.current?.onToggleUltracode?.(true));

		await act(async () => { await h.workspace?.onSend?.("Fix the build", undefined, "cid-1"); });
		expect(h.launch).toHaveBeenCalledWith("Ultracode:\nFix the build", expect.objectContaining({ clientRequestId: "cid-1" }));
		// The brief shows what was typed; the session's chat starts with Ultracode on.
		expect(h.workspace?.localEchos).toEqual([expect.objectContaining({ text: "Fix the build" })]);
		expect(queryClient.getQueryData(["session-launch-settings", "sess-1"])).toEqual(expect.objectContaining({ ultracode: true }));
	});

	it("offers Claude Code's compaction window before the task starts", () => {
		h.harness = "claude-code";
		h.chatModels = catalog;
		h.model = "sonnet";
		const onChange = vi.fn();
		h.autoCompact = { value: "1m", beforeStart: true, onChange };
		const queryClient = renderPage();
		render(<QueryClientProvider client={queryClient}>{h.workspace?.draftSettings}</QueryClientProvider>);
		expect(modelPicker.autoCompact).toEqual(expect.objectContaining({ kind: "window", value: "1m" }));
		// Nothing is running yet, so the hint does not warn of a restart.
		expect(modelPicker.autoCompact?.title).not.toContain("restarts the agent");
		modelPicker.autoCompact?.onChange("200k");
		expect(onChange).toHaveBeenCalledWith("200k");
	});

	it("keeps the model this computer's agent defaults to in a local task's menu", () => {
		h.harness = "claude-code";
		h.chatModels = catalog;
		h.model = "sonnet";
		rememberLocalClaudeBar();
		const queryClient = renderPage();
		render(<QueryClientProvider client={queryClient}>{h.workspace?.draftSettings}</QueryClientProvider>);
		// Drawn from the agent's saved controls, which a new task can start with.
		expect(h.workspace?.draftSettings).toEqual(expect.objectContaining({ props: { children: expect.objectContaining({
			props: expect.objectContaining({ configOptions: [expect.objectContaining({ id: "model", currentValue: "sonnet" })] }),
		}) } }));
		expect(modelPicker.current?.models.map((model) => [model.id, model.label])).toEqual([
			["sonnet", "Sonnet 5.5"], ["fable", "Fable 5.2"], ["opus", "Opus 5.5"],
		]);
	});

	it("keeps a project-pinned model the account's catalog lacks re-selectable after picking a listed one", () => {
		const note = "Set for this project · Codex doesn't list it for this account";
		h.chatModels = [
			{ id: "gpt-6", displayName: "GPT-6", default: true },
			{ id: "gpt-5.4-mini", displayName: "gpt-5.4-mini", default: false, hint: note },
		];
		h.model = "gpt-5.4-mini";
		const page = renderPage();
		const showBar = () => render(<QueryClientProvider client={page}>{h.workspace?.draftSettings}</QueryClientProvider>);
		showBar();
		expect(modelPicker.current?.modelId).toBe("gpt-5.4-mini");
		expect(modelPicker.current?.models.find((model) => model.id === "gpt-5.4-mini")).toEqual(expect.objectContaining({ hint: note }));
		act(() => modelPicker.current?.onPickModel?.("gpt-6"));
		expect(h.chooseTurnSettings).toHaveBeenLastCalledWith(expect.objectContaining({ model: "gpt-6" }));

		h.model = "gpt-6";
		page.refresh();
		showBar();
		expect(modelPicker.current?.modelId).toBe("gpt-6");
		expect(modelPicker.current?.models.map((model) => model.id)).toEqual(["gpt-6", "gpt-5.4-mini"]);
		act(() => modelPicker.current?.onPickModel?.("gpt-5.4-mini"));
		expect(h.chooseTurnSettings).toHaveBeenLastCalledWith(expect.objectContaining({ model: "gpt-5.4-mini" }));
	});

	it.each([
		{ harness: "agy", model: "gemini-4-neon-high", shownEffort: "high", expectedEffort: undefined },
		{ harness: "cursor", model: "claude-opus-4-7-high", shownEffort: "high", expectedEffort: undefined },
		{ harness: "codex", model: "gpt-6", shownEffort: "high", expectedEffort: "high" },
	])("switches to $harness with effort $expectedEffort when the picker reports shownEffort $shownEffort", ({ harness, model, shownEffort, expectedEffort }) => {
		const page = renderPage();
		render(<QueryClientProvider client={page}>{h.workspace?.draftSettings}</QueryClientProvider>);
		act(() => modelPicker.agentSwitch?.onPendingChange({ harness, model, shownEffort }));
		expect(h.switchAgent).toHaveBeenLastCalledWith(harness, { model, effort: expectedEffort });
	});
});
