import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { captureFileReference, formatCapturedFileReferences } from "../../../shared/chat-file-reference";
import { cloudAttachmentReference } from "../../lib/cloud-attachments";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SideChatsState } from "../../lib/side-chats";
import { agentModelsQueryKey } from "../../hooks/useAgentModelsQuery";
import { settingsQueryKey } from "../../hooks/useSettings";
import type { CloudCpClient, CloudCpClientEvent } from "../../lib/cloud-cp";
import { narrowComposerFiles, PATH_SEARCH_RETRY_MS, resetComposerFileSearchForTests, searchComposerFiles } from "../../lib/cloud-composer-files";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import { reportPlanRefusal, reportUpgradeViewed } from "../../lib/cloud-telemetry";
import { useUiStore } from "../../stores/ui-store";
import type { WorkspaceSession } from "../../types/workspace";
import type { ChatDraftExcerptReference } from "../../lib/chat-drafts";
import { sessionUiKey } from "../../lib/hosts";
import { SENT_OUTSIDE_TRANSCRIPT } from "./ChatWorkspace";
import { orchestratorTellText } from "../../types/conversation";
import { orchestratorModeMarker } from "../../types/conversation";
import type { ChatConfigOption, ChatModel, ConversationActivity, ConversationMessage, TurnSettings } from "../../types/conversation";
import type { AgentSwitchProps, PickerSource } from "./AgentSwitchPicker";
import { cloudSessionsQueryKey, sharedCloudWorkspacesQueryKey } from "../../hooks/useWorkspaceQuery";
import { workerUpdatesOf } from "./WorkerUpdates";
import { recordCloudTerminalSelection, QUEUED_STEER_STALE_MS, cloudSteeringQueuedTurns, nextQueuedSteerDeadline, appendCloudEvents, CHAT_EVENTS_CACHE_MS, cloudExcerptText, cloudAnnotationContent, cloudMessageBody, cloudQueuedSteerErrors, CloudSessionChatSurface, cloudStartupChecklist, cloudWorkspaceFilePath, ownMessageTurns, planRefusalCode, showsConversation, toSnapshot, withCloudLoginRefusal, withEndedTurns, retireEndedTurns, activeEndedTurns, markEndedTurn } from "./CloudSessionChatSurface";
import { isSubagentSpawn, launchedSession } from "./subagent-team";
import { CLOUD_CHAT_NEWEST, CLOUD_CHAT_READ_BACK_PAGES, cloudChatHistoryKey, mergeCloudEvents } from "../../lib/cloud-chat-history";
import { clearPreviousAccountState } from "../../hooks/useCloudAccountSwitchReset";
import { TurnSettingsBar } from "./TurnSettingsBar";
import { isSubagentLaunch, partitionSubagentSteps, readSubagent } from "./subagent-team";
import { noteCloudWorkerStarting, resetCloudWorkerStartingForTests, WORKER_STARTING_CODE } from "../../lib/cloud-worker-starting";

const cloudMocks = vi.hoisted(() => ({
	listChatEvents: vi.fn(),
	sendSessionMessage: vi.fn(),
	cancelTurn: vi.fn(),
	steerTurn: vi.fn(),
	editQueuedMessage: vi.fn(),
	deleteQueuedMessage: vi.fn(),
	steerQueuedMessage: vi.fn(),
	decideChatApproval: vi.fn(),
	resolveChatInput: vi.fn(),
	listChatModels: vi.fn(),
	listChatSkills: vi.fn(),
	getWorkspaceReviewTree: vi.fn(),
	searchWorkspaceReview: vi.fn(),
	listUserAgentModels: vi.fn(),
	resumeSession: vi.fn(),
	requestWorkspaceCheckout: vi.fn(),
	listUserProviderConnections: vi.fn(),
	getSession: vi.fn(),
	getInterfaceTransition: vi.fn(),
	startInterfaceTransition: vi.fn(),
	resolveFileReference: vi.fn(),
	listSideChats: vi.fn(),
	createSideChat: vi.fn(),
	updateSideChat: vi.fn(),
	closeSideChat: vi.fn(),
	listSideChatEvents: vi.fn(),
	sendSideChatMessage: vi.fn(),
	interruptSideChat: vi.fn(),
	cancelSideChatTurn: vi.fn(),
	decideSideChatApproval: vi.fn(),
	chatProps: vi.fn(),
	listAgentAccounts: vi.fn(),
	getSessionAgentAccount: vi.fn(),
	switchSessionAgentAccount: vi.fn(),
}));
const billing = vi.hoisted(() => ({ offering: { selfServeBilling: true, canManageBilling: true }, plan: "starter", limit: 15 as number | undefined }));
vi.mock("../../lib/cloud-telemetry", async (original) => ({
	...await original<typeof import("../../lib/cloud-telemetry")>(),
	reportPlanRefusal: vi.fn(),
	reportUpgradeViewed: vi.fn(),
}));
vi.mock("../../hooks/useCloudBilling", () => ({
	useCloudBilling: () => ({ data: { plan: billing.plan, limits: { maxRunningSandboxes: billing.limit } }, offering: billing.offering }),
}));
// The control plane's base URL and attachment limit, for the tests that attach files.
const cloudSetup = vi.hoisted(() => ({ baseUrl: "", maxAttachmentBytes: undefined as number | undefined, features: [] as string[], agentSwitchHarnesses: [] as string[], chatHarnesses: ["claude-code", "codex", "cursor"] as string[], meUserId: "user-1", agentAccounts: false, fillTimeline: false }));
vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ ready: true, client: cloudMocks, baseUrl: cloudSetup.baseUrl, userId: "user-1" }),
}));
vi.mock("../../hooks/useCloudMeUserId", () => ({ useCloudMeUserId: () => cloudSetup.meUserId }));
const restoreSession = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/useRestoreSession", () => ({ useRestoreSession: () => restoreSession }));
vi.mock("../../hooks/useCloudOffering", () => ({
	useCloudOffering: () => ({
		features: [...(cloudSetup.maxAttachmentBytes === undefined ? [] : ["attachments"]), ...cloudSetup.features],
		maxAttachmentBytes: cloudSetup.maxAttachmentBytes,
		agentSwitchHarnesses: cloudSetup.agentSwitchHarnesses,
		agentAccounts: cloudSetup.agentAccounts,
		chatHarnesses: cloudSetup.chatHarnesses,
	}),
}));
vi.mock("./ChatWorkspace", async () => {
	const { useEffect, useRef } = await import("react");
	return {
		SENT_OUTSIDE_TRANSCRIPT: Symbol.for("test.sentOutsideTranscript"),
		Timeline: () => null,
		localEchoContent: () => undefined,
		ChatWorkspace: (props: unknown) => {
			cloudMocks.chatProps(props);
			const chat = props as { hasOlder?: boolean; loadingOlder?: boolean; onLoadOlder?: () => void; snapshot: { items: { id: string }[] } };
			// With fillTimeline, the timeline's fill (Timeline's loadOlderToFill): a
			// list no row fills yet reads an older page itself, once per oldest row,
			// in the same commit the chat first offers older history.
			const filledFor = useRef<string | undefined>(undefined);
			const oldestRow = chat.snapshot.items[0]?.id ?? "";
			useEffect(() => {
				if (!cloudSetup.fillTimeline || !chat.hasOlder || chat.loadingOlder || !chat.onLoadOlder || filledFor.current === oldestRow) return;
				filledFor.current = oldestRow;
				chat.onLoadOlder();
			});
			return <div data-testid="cloud-chat">{(props as { composerNotice?: ReactNode }).composerNotice}</div>;
		},
	};
});
// What the composer's agent and model picker is given, for the settings bar drawn from the chat's props.
const composerPicker = vi.hoisted(() => ({ current: undefined as PickerSource | undefined }));
vi.mock("./AgentSwitchPicker", async (original) => ({
	...await original<typeof import("./AgentSwitchPicker")>(),
	AgentModelPicker: ({ current }: { current: PickerSource }) => {
		composerPicker.current = current;
		return null;
	},
}));

/** The chat's settings bar as ChatWorkspace draws it from these props, by what its picker shows. */
function composerFor(props: { models: ChatModel[]; configOptions?: ChatConfigOption[]; snapshot: { settings: TurnSettings }; agentSwitch?: AgentSwitchProps }): PickerSource {
	composerPicker.current = undefined;
	render(<TurnSettingsBar harness="claude-code" models={props.models} settings={props.snapshot.settings} configOptions={props.configOptions}
		onChange={vi.fn()} onChangeConfigOption={vi.fn()} agentSwitch={props.agentSwitch} />);
	return composerPicker.current!;
}

const session = {
	id: "session-1",
	workspaceId: "project-1",
	workspaceName: "project",
	title: "Cloud session",
	provider: "codex",
	kind: "worker",
	mode: "chat",
	status: "working",
	runtimeConnected: true,
	updatedAt: "2026-09-22T00:00:00Z",
	prs: [],
} satisfies WorkspaceSession;

function capturedCloudExcerpt(): ChatDraftExcerptReference {
	return {
		id: "captured", order: 2, conversationId: `cloud:${session.id}`, messageId: "deleted-source", revision: 0, role: "assistant", text: "缓存",
		snapshot: {
			version: 1, referenceFormat: "numbered-v1", rawText: "**缓存**", captureMode: "exact", sourceTurnId: "source-turn",
			sourceRange: { start: 20, end: 26, offsetUnit: "utf-16" }, renderedRange: { start: 4, end: 6, offsetUnit: "utf-16" }, prefix: "the ", suffix: " rest",
			turn: { id: "source-turn", messages: [{ role: "user", text: "FROZEN_QUESTION\n" + "问".repeat(1000) }, { role: "assistant", text: "FROZEN_ANSWER\n" + "答".repeat(1000) }], truncated: true },
		},
	};
}

describe("CloudSessionChatSurface", () => {
	beforeEach(() => {
		localStorage.clear();
		// A session's starting backoff is module state: one test's must not hold the next one's reads.
		resetCloudWorkerStartingForTests();
		vi.mocked(reportPlanRefusal).mockClear();
		vi.mocked(reportUpgradeViewed).mockClear();
		billing.offering = { selfServeBilling: true, canManageBilling: true };
		billing.plan = "starter";
		billing.limit = 15;
		cloudMocks.listUserAgentModels.mockReset().mockResolvedValue({ models: [] });
		cloudSetup.baseUrl = "";
		cloudSetup.maxAttachmentBytes = undefined;
		cloudSetup.features = [];
		cloudSetup.agentSwitchHarnesses = [];
		cloudSetup.chatHarnesses = ["claude-code", "codex", "cursor"];
		cloudSetup.meUserId = "user-1";
		cloudSetup.agentAccounts = false;
		cloudSetup.fillTimeline = false;
	});

	describe("switching the session's agent", () => {
		const cloudSession = { ...session, cloud: { orgId: "org-1", createdByUserId: "user-1" } };
		const transition = {
			id: "transition-1", sessionId: session.id, sourceMode: "chat", targetMode: "chat", policy: "drain", phase: "requested",
			sourceHarness: "codex", targetHarness: "claude-code", createdAt: session.updatedAt, updatedAt: session.updatedAt,
		};
		beforeEach(() => {
			cloudSetup.agentSwitchHarnesses = ["claude-code", "codex", "cursor", "opencode"];
			cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
			cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
			// Signed in to Claude Code and Cursor; not to opencode, which has no Chat anyway.
			cloudMocks.listUserProviderConnections.mockReset().mockResolvedValue({ providerConnections: [
				{ provider: "claude-code", label: "default", validationState: "valid" },
				{ provider: "cursor", label: "default", validationState: "valid" },
			] });
			cloudMocks.getSession.mockReset().mockResolvedValue({ session: { interfaceMode: "chat" } });
			cloudMocks.getInterfaceTransition.mockReset().mockResolvedValue({ supported: true, targetMode: "tui" });
			cloudMocks.startInterfaceTransition.mockReset().mockResolvedValue({ transition });
			cloudMocks.sendSessionMessage.mockReset().mockResolvedValue({ event: {} });
			cloudMocks.chatProps.mockClear();
		});

		function renderSurface() {
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
			return render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={cloudSession} /></QueryClientProvider>);
		}

		describe("the composer's account switch", () => {
			beforeEach(() => {
				cloudSetup.agentAccounts = true;
				cloudMocks.listAgentAccounts.mockReset().mockResolvedValue({ agentAccounts: [
					{ id: "a-1", agent: "codex", name: "Work", validationState: "valid" },
					{ id: "a-2", agent: "codex", name: "Personal", validationState: "valid" },
				] });
				cloudMocks.getSessionAgentAccount.mockReset().mockResolvedValue({ accountId: "a-1", agent: "codex" });
				cloudMocks.switchSessionAgentAccount.mockReset().mockResolvedValue({ transition: { id: "account-move", phase: "requested" } });
			});

			it("gives the composer's picker the creator's account choices", async () => {
				renderSurface();
				await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.account?.options).toHaveLength(2));
				expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.account).toMatchObject({
					value: "a-1", disabled: false, options: [{ id: "a-1", label: "Work" }, { id: "a-2", label: "Personal" }],
				});
			});

			it("asks to stop a working agent before moving from the composer", async () => {
				const user = userEvent.setup();
				const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
				render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...cloudSession, activity: { state: "active", lastActivityAt: session.updatedAt } }} /></QueryClientProvider>);
				await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.account?.value).toBe("a-1"));
				act(() => cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.account.onPick("a-2"));
				expect(cloudMocks.switchSessionAgentAccount).not.toHaveBeenCalled();
				await user.click(await screen.findByRole("button", { name: "Stop and move" }));
				await waitFor(() => expect(cloudMocks.switchSessionAgentAccount).toHaveBeenCalledWith("org-1", session.id, { accountId: "a-2", policy: "interrupt" }));
			});

			it("shows an account-switch failure in the composer's notice", async () => {
				cloudMocks.switchSessionAgentAccount.mockRejectedValue(new Error("Account move refused"));
				renderSurface();
				await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.account?.value).toBe("a-1"));
				act(() => cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.account.onPick("a-2"));
				expect(await screen.findByText("Account move refused")).toBeInTheDocument();
			});

			it("passes account-move queue state to the chat workspace", async () => {
				const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
				render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={cloudSession} accountMoving accountMoveQueues /></QueryClientProvider>);
				await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0]).toMatchObject({ accountMoving: true, accountMoveQueues: true }));
			});
		});

		it("offers the agents the control plane can switch to that the person is signed in to", async () => {
			renderSurface();
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.agents.map((agent: { id: string }) => agent.id))
				.toEqual(["claude-code", "codex", "cursor"]));
			expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch).toMatchObject({ disabled: false, cloudOrgId: "org-1", harnessView: "cloud" });
		});

		it.each([
			{ source: "codex", target: "agy", model: "gemini-3-pro" },
			{ source: "agy", target: "claude-code", model: "sonnet" },
		] as const)("switches the Cloud composer from $source to $target with the next message", async ({ source, target, model }) => {
			cloudSetup.agentSwitchHarnesses = ["claude-code", "codex", "agy"];
			cloudSetup.chatHarnesses = ["claude-code", "codex", "agy"];
			cloudMocks.listUserProviderConnections.mockResolvedValue({ providerConnections: [
				{ provider: "claude-code", label: "default", validationState: "valid" },
				{ provider: "agy", label: "default", validationState: "valid" },
			] });
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
			render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...cloudSession, provider: source }} /></QueryClientProvider>);
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.agents.map((agent: { id: string }) => agent.id)).toContain(target));
			act(() => cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.onPendingChange({ harness: target, model, effort: "high" }));
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.pending).toMatchObject({ harness: target }));
			await act(async () => { await cloudMocks.chatProps.mock.lastCall?.[0].onSend("Continue the task", undefined, "agy-switch"); });
			expect(cloudMocks.startInterfaceTransition).toHaveBeenCalledWith("org-1", session.id,
				{ targetMode: "chat", policy: "drain", targetHarness: target, model, reasoningEffort: "high" });
			expect(cloudMocks.startInterfaceTransition.mock.invocationCallOrder[0]).toBeLessThan(cloudMocks.sendSessionMessage.mock.invocationCallOrder[0]);
			expect(cloudMocks.sendSessionMessage.mock.calls[0][2]).toMatchObject({ text: "Continue the task" });
			expect(cloudMocks.sendSessionMessage.mock.calls[0][2]).not.toHaveProperty("model");
		});

		it("keeps the session's agent where the control plane cannot switch it", async () => {
			cloudSetup.agentSwitchHarnesses = [];
			renderSurface();
			await waitFor(() => expect(cloudMocks.chatProps).toHaveBeenCalled());
			expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch).toMatchObject({ agents: [{ id: "codex" }], disabled: true });
		});

		// The new agent runs on the creator's login for it, and the control plane
		// refuses anyone else (403): a member sees the session's agent, no switch.
		it("offers no switch to a member who did not start the session", async () => {
			cloudSetup.meUserId = "user-2";
			renderSurface();
			// Once the person's logins are in, the creator would be offered Claude Code and Cursor.
			await waitFor(() => expect(cloudMocks.listUserProviderConnections).toHaveBeenCalled());
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
			expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch).toMatchObject({ agents: [{ id: "codex" }], disabled: true });
		});

		it("switches with the next message, which goes to the new agent without the old agent's picks", async () => {
			localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:codex`, JSON.stringify({ model: "gpt-5-codex", reasoningEffort: "high" }));
			renderSurface();
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.onPendingChange({ harness: "claude-code", model: "claude-opus-4-5", effort: "high" }));
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.pending).toMatchObject({ harness: "claude-code" }));
			await act(async () => { await cloudMocks.chatProps.mock.lastCall?.[0].onSend("now with Claude", undefined, "switch-1"); });
			expect(cloudMocks.startInterfaceTransition).toHaveBeenCalledWith("org-1", session.id,
				{ targetMode: "chat", policy: "drain", targetHarness: "claude-code", model: "claude-opus-4-5", reasoningEffort: "high" });
			expect(cloudMocks.sendSessionMessage).toHaveBeenCalledTimes(1);
			expect(cloudMocks.startInterfaceTransition.mock.invocationCallOrder[0]).toBeLessThan(cloudMocks.sendSessionMessage.mock.invocationCallOrder[0]);
			const request = cloudMocks.sendSessionMessage.mock.calls[0][2];
			expect(request.text).toBe("now with Claude");
			expect(request).not.toHaveProperty("model");
			expect(request).not.toHaveProperty("reasoningEffort");
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.pending).toBeUndefined());
		});

		it("keeps the switch's model and effort as the new agent's choice, so its next message sends them", async () => {
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
			const surface = (provider: WorkspaceSession["provider"]) => <QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...cloudSession, provider }} /></QueryClientProvider>;
			const view = render(surface("codex"));
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.onPendingChange({ harness: "claude-code", model: "sonnet", effort: "low" }));
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.pending).toMatchObject({ harness: "claude-code" }));
			await act(async () => { await cloudMocks.chatProps.mock.lastCall?.[0].onSend("now with Claude", undefined, "switch-3"); });
			expect(cloudMocks.startInterfaceTransition).toHaveBeenCalledWith("org-1", session.id,
				expect.objectContaining({ targetHarness: "claude-code", model: "sonnet", reasoningEffort: "low" }));
			// The switch committed: the session now runs Claude Code, on the model and effort it was switched with.
			view.rerender(surface("claude-code"));
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings).toMatchObject({ model: "sonnet", reasoningEffort: "low" }));
			await act(async () => { await cloudMocks.chatProps.mock.lastCall?.[0].onSend("and again", undefined, "after-switch"); });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({ text: "and again", model: "sonnet", reasoningEffort: "low" });

			// On Claude the effort becomes High; then to Codex and back to Claude, switched on Low again.
			act(() => cloudMocks.chatProps.mock.lastCall?.[0].onChooseSettings({ ...cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings, reasoningEffort: "high" }));
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings).toMatchObject({ reasoningEffort: "high" }));
			const switchTo = async (harness: string, model: string, provider: WorkspaceSession["provider"]) => {
				act(() => cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.onPendingChange({ harness, model, effort: "low" }));
				await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.pending).toMatchObject({ harness }));
				await act(async () => { await cloudMocks.chatProps.mock.lastCall?.[0].onSend(`now with ${harness}`, undefined, `switch-${harness}`); });
				view.rerender(surface(provider));
			};
			await switchTo("codex", "gpt-5.6-terra", "codex");
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings).toMatchObject({ model: "gpt-5.6-terra", reasoningEffort: "low" }));
			await switchTo("claude-code", "sonnet", "claude-code");
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings).toMatchObject({ model: "sonnet", reasoningEffort: "low" }));
			await act(async () => { await cloudMocks.chatProps.mock.lastCall?.[0].onSend("back on Claude", undefined, "after-switch-back"); });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({ text: "back on Claude", model: "sonnet", reasoningEffort: "low" });
		});

		it("keeps the draft and says why when the switch is refused", async () => {
			cloudMocks.startInterfaceTransition.mockReset().mockRejectedValue(
				new CloudCpError("The session's owner has no valid cursor login.", { status: 409, code: "AGENT_LOGIN_REQUIRED" }));
			renderSurface();
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.onPendingChange({ harness: "cursor" }));
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.pending).toMatchObject({ harness: "cursor" }));
			let failure: unknown;
			await act(async () => {
				failure = await cloudMocks.chatProps.mock.lastCall?.[0].onSend("hi", undefined, "switch-2").catch((error: unknown) => error);
			});
			expect(failure).toMatchObject({ code: "AGENT_SWITCH_FAILED" });
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].composerNotice).toBeTruthy());
			expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.pending).toBeUndefined();
		});
	});

	const timedOut = () => new CloudCpError("The worker did not complete the request in time.", { status: 504, code: "WORKER_TIMEOUT" });
	const claude = { ...session, provider: "claude-code" as const, cloud: { orgId: "org-1" } };
	const listed = [{ id: "opus", displayName: "Opus 5.6", default: true, efforts: ["medium", "high"] }];
	const good = { models: listed, model: "opus", modes: ["default", "plan"], accountListed: true };
	const props = () => cloudMocks.chatProps.mock.lastCall![0];
	const show = (client: QueryClient) => render(<QueryClientProvider client={client}><CloudSessionChatSurface session={claude} /></QueryClientProvider>);
	const out: string[] = [];
	const report = (label: string) => out.push(label + " " + JSON.stringify({ calls: cloudMocks.listChatModels.mock.calls.length, error: props().commandError ?? null,
		models: props().models?.length, options: (props().configOptions ?? []).map((o: { id: string }) => o.id), approval: props().approvalModes, send: typeof props().onSend }));
	const setup = () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listUserAgentModels.mockResolvedValue({ source: "worker", models: listed });
		return new QueryClient({ defaultOptions: { queries: { retry: false } } });
	};
	const wait = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
	afterEach(async () => { vi.useRealTimers(); (await import("node:fs")).appendFileSync("/tmp/rca/ui.txt", out.splice(0).join("\n") + "\n"); });
	const t0 = { v: 0 }; const at = () => ((Date.now() - t0.v) / 1000).toFixed(0);
	const slow = (error: () => Error) => () => new Promise((_, reject) => setTimeout(() => reject(error()), 25_000));
	const start = () => { const c = setup(); t0.v = Date.now(); cloudMocks.listChatSkills.mockReset().mockResolvedValue({ skills: [] }); return c; };
	const untilRed = async (label: string, max: number) => { for (let i = 0; i < max / 5 && !props()?.commandError; i++) await wait(5_000); report(label + " t=" + at()); };
	it("A", async () => {
		const client = start(); cloudMocks.listChatModels.mockReset().mockImplementation(slow(timedOut));
		const view = show(client); await untilRed("A catalog only", 300);
		await wait(600_000); report("A 10 min later, chat left open");
		view.unmount(); cloudMocks.listChatModels.mockReset().mockResolvedValue(good);
		show(client); await wait(500); report("A reopened, worker answers");
	});
	it("B", async () => {
		const client = start(); cloudMocks.listChatModels.mockReset().mockResolvedValue(good);
		const view = show(client); await wait(500); view.unmount();
		cloudMocks.listChatModels.mockReset().mockImplementation(slow(timedOut));
		t0.v = Date.now(); show(client); await untilRed("B own list already held", 300);
	});
	it("C", async () => {
		const client = start(); let n = 0;
		const failed = () => new CloudCpError("The worker could not complete the operation.", { status: 422, code: "WORKER_OPERATION_FAILED" });
		cloudMocks.listChatModels.mockReset().mockImplementation(() => n++ % 2 ? Promise.reject(failed()) : slow(timedOut)());
		show(client); await untilRed("C timeout and failure alternate", 600);
	});
	it("D", async () => {
		const client = start(); let n = 0;
		cloudMocks.listChatModels.mockReset().mockImplementation(() => n++ < 2 ? slow(timedOut)() : Promise.resolve(good));
		show(client); await wait(120_000); report("D two timeouts then an answer");
	});
});
