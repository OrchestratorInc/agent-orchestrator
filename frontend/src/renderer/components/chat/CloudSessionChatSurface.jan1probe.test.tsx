import { cloudConversationReplayCases } from "../../../../../packages/shared/cloud/conversation.fixtures";
import { REACTION_NOTE } from "../../../../../packages/shared/chat/reaction";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { captureFileReference, formatCapturedFileReferences } from "../../../shared/chat-file-reference";
import { deleteBackwardInLexicalEditor, typeInLexicalEditor } from "../../test/lexical";
import { cloudAttachmentReference, type CloudAttachment } from "../../lib/cloud-attachments";
import { quoteForChat } from "../../lib/worker-message";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { SideChatsState } from "../../lib/side-chats";
import { cloudSideChatsKey } from "../../lib/cloud-side-chats";
import { agentModelsQueryKey } from "../../hooks/useAgentModelsQuery";
import { settingsQueryKey } from "../../hooks/useSettings";
import type { CloudCpClientEvent, CloudCpSessionLive } from "../../lib/cloud-cp";
import { narrowComposerFiles } from "../../lib/cloud-composer-files";
import { queryClient as appQueryClient } from "../../lib/query-client";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import { reportPlanRefusal, reportUpgradeViewed } from "../../lib/cloud-telemetry";
import { useUiStore } from "../../stores/ui-store";
import type { WorkspaceSession } from "../../types/workspace";
import { type ChatDraftExcerptReference, readChatSessionDraft, writeChatExcerptReferences, writeChatFileReferences } from "../../lib/chat-drafts";
import { withCloudSends } from "../../lib/cloud-sent-messages";
import { sessionUiKey } from "../../lib/hosts";
import { SENT_OUTSIDE_TRANSCRIPT, type ChatWorkspaceProps } from "./ChatWorkspace";
import { orchestratorTellText } from "../../types/conversation";
import { orchestratorModeMarker } from "../../types/conversation";
import type { ChatConfigOption, ChatModel, ConversationActivity, ConversationItem, ConversationMessage, TurnSettings } from "../../types/conversation";
import type { AgentSwitchProps, PickerSource } from "./AgentSwitchPicker";
import type { useCommandRuns } from "./CommandRuns";
import { formatArtifactBatchesWithMessage } from "../../../shared/artifact-comment-batch";
import { CLOUD_SETTINGS_WAIT_MS } from "../../../../../packages/shared/chat/cloud-approval";
import { cloudSessionsQueryKey, sharedCloudWorkspacesQueryKey } from "../../hooks/useWorkspaceQuery";
import { isOpeningBrief, relayedVia, workerUpdatesOf } from "./WorkerUpdates";
import { SendsDirectly } from "./chatBubble";
import { CLOUD_SETTINGS_SHARE_RETRY_MS, recordCloudTerminalSelection, cloudSteerOutcomes, QUEUED_STEER_STALE_MS, cloudSteeringQueuedTurns, nextQueuedSteerDeadline, appendCloudEvents, CHAT_EVENTS_CACHE_MS, cloudExcerptText, cloudAnnotationContent, cloudMessageBody, cloudQueuedSteerErrors, CloudSessionChatSurface, cloudStartupChecklist, cloudWorkspaceFilePath, ownMessageTurns, planRefusalCode, showsConversation, toSnapshot, withCloudLoginRefusal, withEndedTurns, retireEndedTurns, activeEndedTurns, markEndedTurn } from "./CloudSessionChatSurface";
import { isSubagentSpawn, launchedSession } from "./subagent-team";
import { CLOUD_CHAT_NEWEST, clearCloudChatCaches, CLOUD_CHAT_READ_BACK_PAGES, cloudChatHistoryKey, mergeCloudEvents } from "../../lib/cloud-chat-history";
import { clearPreviousAccountState } from "../../hooks/useCloudAccountSwitchReset";
import { TooltipProvider } from "../ui/tooltip";
import { TurnSettingsBar } from "./TurnSettingsBar";
import { isSubagentLaunch, partitionSubagentSteps, readSubagent } from "./subagent-team";
import { noteCloudWorkerStarting, resetCloudWorkerStartingForTests, WORKER_STARTING_CODE } from "../../lib/cloud-worker-starting";

const cloudMocks = vi.hoisted(() => ({
	markSessionRead: vi.fn(async () => ({})),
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
	listCommandRuns: vi.fn(),
	resumeSessionAgentUsageLimit: vi.fn(),
	setSessionChatSettings: vi.fn(),
}));
const daemonRequest = vi.fn<(path: string, query: URLSearchParams) => { status?: number; headers?: Record<string, string>; body: unknown }>();
function serveCloudDaemon() {
	daemonRequest.mockReset();
	appQueryClient.setQueryData(settingsQueryKey, { cloudControlPlaneUrl: "https://cp.test" });
	vi.stubGlobal("ao", { cloudCp: { request: async (sent: { path: string }) => {
		const url = new URL(sent.path, "https://cp.test");
		const { status = 200, headers = {}, body } = daemonRequest(url.pathname.split("/daemon")[1]!, url.searchParams);
		return { status, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) };
	} } });
	onTestFinished(() => {
		vi.unstubAllGlobals();
		appQueryClient.removeQueries({ queryKey: settingsQueryKey });
	});
}
const cloudLive = vi.hoisted(() => ({ current: undefined as CloudCpSessionLive | undefined }));
vi.mock("../../hooks/useCloudSessionLive", async (original) => {
	const actual = await original<typeof import("../../hooks/useCloudSessionLive")>();
	return { ...actual, useCloudSessionLive: (...args: Parameters<typeof actual.useCloudSessionLive>) => {
		const live = actual.useCloudSessionLive(...args);
		return cloudLive.current ?? live;
	} };
});
const reconnectEvents = vi.hoisted(() => vi.fn());
vi.mock("../../lib/cloud-cp/session-events-hub", async (original) => ({
	...await original<typeof import("../../lib/cloud-cp/session-events-hub")>(),
	reconnectCloudSessionEvents: reconnectEvents,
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
const cloudSetup = vi.hoisted(() => ({ baseUrl: "", maxAttachmentBytes: undefined as number | undefined, switchMessages: true, features: [] as string[], agentSwitchHarnesses: [] as string[], chatHarnesses: ["claude-code", "codex", "cursor"] as string[], meUserId: "user-1", agentAccounts: false, fillTimeline: false }));
vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ ready: true, client: cloudMocks, baseUrl: cloudSetup.baseUrl, userId: "user-1" }),
}));
vi.mock("../../hooks/useCloudMeUserId", () => ({ useCloudMeUserId: () => cloudSetup.meUserId }));
const restoreSession = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/useRestoreSession", () => ({ useRestoreSession: () => restoreSession }));
vi.mock("../../hooks/useCloudOffering", () => ({
	useCloudOffering: () => ({
		features: [...(cloudSetup.switchMessages ? ["agent-switch-messages"] : []), ...(cloudSetup.maxAttachmentBytes === undefined ? [] : ["attachments"]), ...cloudSetup.features],
		maxAttachmentBytes: cloudSetup.maxAttachmentBytes,
		agentSwitchHarnesses: cloudSetup.agentSwitchHarnesses,
		agentAccounts: cloudSetup.agentAccounts,
		chatHarnesses: cloudSetup.chatHarnesses,
	}),
}));
const commandRuns = vi.hoisted(() => ({ current: undefined as ReturnType<typeof useCommandRuns>["controls"] }));
vi.mock("./ChatWorkspace", async () => {
	const { useContext, useEffect, useRef } = await import("react");
	const { CommandRunsContext } = await import("./CommandRuns");
	return {
		SENT_OUTSIDE_TRANSCRIPT: Symbol.for("test.sentOutsideTranscript"),
		Timeline: ({ snapshot }: { snapshot?: { items: { id: string; text?: string }[] } }) => <>{snapshot?.items.map((item) => <p key={item.id}>{item.text}</p>)}</>,
		localEchoContent: () => undefined,
		ChatWorkspace: (props: unknown) => {
			const workspace = cloudMocks.chatProps(props);
			commandRuns.current = useContext(CommandRunsContext);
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
			return workspace ?? <div data-testid="cloud-chat">{(props as { composerNotice?: ReactNode }).composerNotice}</div>;
		},
	};
});
// What the composer's agent and model picker is given, for the settings bar drawn from the chat's props.
const composerPicker = vi.hoisted(() => ({ current: undefined as PickerSource | undefined }));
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
		cloudMocks.getSession.mockReset().mockResolvedValue({ session: { interfaceMode: "chat" } });
		// A session's starting backoff is module state: one test's must not hold the next one's reads.
		resetCloudWorkerStartingForTests();
		vi.mocked(reportPlanRefusal).mockClear();
		vi.mocked(reportUpgradeViewed).mockClear();
		billing.offering = { selfServeBilling: true, canManageBilling: true };
		billing.plan = "starter";
		billing.limit = 15;
		cloudMocks.listUserAgentModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.listUserProviderConnections.mockReset().mockResolvedValue({
			providerConnections: ["claude-code", "codex", "agy"].map((provider) => ({
				id: provider, provider, label: "default", validationState: "valid", updatedAt: session.updatedAt,
			})),
		});
		cloudSetup.baseUrl = "";
		cloudSetup.maxAttachmentBytes = undefined;
		cloudSetup.features = [];
		cloudSetup.agentSwitchHarnesses = [];
		cloudSetup.chatHarnesses = ["claude-code", "codex", "cursor"];
		cloudSetup.meUserId = "user-1";
		cloudSetup.agentAccounts = false;
		cloudSetup.fillTimeline = false;
		// Its live state, as a chat has it a moment after it opens: messages wait for it.
		cloudLive.current = {
			type: "session.live", viewers: [], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false, you: "user-1", chatSettings: {}, canConfigure: true,
		};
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
				{ provider: "codex", label: "default", validationState: "valid" },
			] });
			cloudMocks.getSession.mockReset().mockResolvedValue({ session: { interfaceMode: "chat" } });
			cloudMocks.getInterfaceTransition.mockReset().mockResolvedValue({ supported: true, targetMode: "tui" });
			cloudMocks.startInterfaceTransition.mockReset().mockImplementation(async (_org, _id, input) => {
				cloudMocks.getSession.mockResolvedValue({ session: { interfaceMode: "chat", harness: input.targetHarness } });
				const attempt = cloudMocks.startInterfaceTransition.mock.calls.length;
				return { transition: { ...transition, id: `transition-${attempt}`, targetHarness: input.targetHarness } };
			});
			cloudMocks.sendSessionMessage.mockReset().mockResolvedValue({ event: {} });
			cloudMocks.chatProps.mockClear();
		});

		function renderSurface() {
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
			return render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={cloudSession} /></QueryClientProvider>);
		}

		const chat = () => cloudMocks.chatProps.mock.lastCall?.[0];
		const codexModel = "gpt-6.3-astra";
		const claudeModel = "claude-opus-5-6";

		it.each([
			["claude-code", codexModel, claudeModel],
			["codex", claudeModel, codexModel],
		] as const)("rejects the other agent's worker response under stale %s props", async (provider, foreign, own) => {
			cloudLive.current = {
				type: "session.live", viewers: [], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false, you: "user-1",
				chatSettings: {}, canConfigure: true,
			};
			cloudMocks.setSessionChatSettings.mockReset().mockResolvedValue({});
			cloudMocks.listChatModels.mockImplementationOnce(async () => {
				cloudMocks.getSession.mockResolvedValueOnce({ session: { harness: provider === "codex" ? "claude-code" : "codex" } });
				return { model: foreign, reasoningEffort: "high", models: [{ id: foreign, displayName: foreign, default: true }] };
			}).mockResolvedValue({ models: [{ id: own, displayName: own, default: true }] });
			const client = new QueryClient();
			render(<QueryClientProvider client={client}><CloudSessionChatSurface session={{ ...cloudSession, provider }} /></QueryClientProvider>);
			await waitFor(() => expect(chat().models.some((model: ChatModel) => model.id === own)).toBe(true), { timeout: 3000 });
			expect(chat().commandError).toBeUndefined();
			expect(localStorage.getItem(`cloud-chat-settings:org-1:${session.id}:${provider}`)).toBeNull();
			expect(localStorage.getItem(`cloud-chat-native:org-1:${session.id}:${provider}`)).not.toContain(foreign);
			expect(cloudMocks.setSessionChatSettings).not.toHaveBeenCalled();
			await act(async () => { await chat().onSend("continue"); });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).not.toHaveProperty("model");
		});

		it("discards the unverified catalog and reads it again after a transient session check failure", async () => {
			cloudMocks.listChatModels.mockImplementationOnce(async () => {
				cloudMocks.getSession.mockRejectedValueOnce(new CloudCpError("Bad gateway", { status: 502 }));
				return { model: claudeModel, models: [{ id: claudeModel, displayName: "Opus" }] };
			}).mockResolvedValue({ models: [{ id: codexModel, displayName: "Astra", default: true }] });
			renderSurface();
			await waitFor(() => expect(chat().models.some((model: ChatModel) => model.id === codexModel)).toBe(true), { timeout: 3000 });
			expect(chat().commandError).toBeUndefined();
			expect(localStorage.getItem(`cloud-chat-native:org-1:${session.id}:codex`)).not.toContain(claudeModel);
			expect(localStorage.getItem(`cloud-chat-settings:org-1:${session.id}:codex`)).toBeNull();
		});

		it("recovers a restored Claude chat with the same Codex model in its saved settings and native report", async () => {
			cloudLive.current = {
				type: "session.live", viewers: [], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false, you: "user-1",
				chatSettings: {}, canConfigure: true,
			};
			cloudMocks.setSessionChatSettings.mockReset().mockResolvedValue({});
			const key = `cloud-chat-settings:org-1:${session.id}:claude-code`;
			cloudMocks.listChatEvents.mockResolvedValue({ events: [{ sessionId: session.id, sequence: 10, type: "chat.agent_switched",
				payload: { sourceHarness: "codex", sourceModel: codexModel, targetHarness: "claude-code" }, createdAt: session.updatedAt }], hasMore: false, nextAfter: 10 });
			localStorage.setItem(key, JSON.stringify({ model: codexModel, reasoningEffort: "high", fastMode: true, executionMode: "plan" }));
			localStorage.setItem(`cloud-chat-native:org-1:${session.id}:claude-code`, JSON.stringify({ model: codexModel, reasoningEffort: "high" }));
			cloudMocks.listChatModels.mockResolvedValue({ models: [{ id: claudeModel, displayName: "Opus", default: true }], modes: ["default", "plan"] });
			const client = new QueryClient();
			render(<QueryClientProvider client={client}><CloudSessionChatSurface session={{ ...cloudSession, kind: "orchestrator", provider: "claude-code", terminalGeneration: "2" }} /></QueryClientProvider>);
			await waitFor(() => expect(chat().models.some((model: ChatModel) => model.id === claudeModel)).toBe(true));
			expect(chat().commandError).toBeUndefined();
			expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ executionMode: "plan" });
			expect(cloudMocks.setSessionChatSettings.mock.calls.flatMap((call) => call[2].model)).not.toContain(codexModel);
			await act(async () => { await chat().onSend("continue"); });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toEqual({ text: "continue", mode: "read-only" });
		});

		it("keeps an unavailable pick but only warns for the agent the composer shows", async () => {
			const key = `cloud-chat-settings:org-1:${session.id}:codex`;
			localStorage.setItem(key, JSON.stringify({ model: codexModel }));
			cloudMocks.listChatModels.mockResolvedValue({ models: [{ id: "gpt-5", displayName: "GPT-5", default: true }] });
			renderSurface();
			await waitFor(() => expect(chat().commandError).toContain(codexModel));
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => chat().agentSwitch.onPendingChange({ harness: "claude-code", model: claudeModel }));
			expect(chat().commandError).toBeUndefined();
			act(() => chat().agentSwitch.onPendingChange(undefined));
			expect(chat().commandError).toContain(codexModel);
			expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ model: codexModel });
		});

		it("keeps a guest locked to the owner's settings without carrying them across agents", async () => {
			cloudLive.current = { ...cloudLive.current!, canConfigure: false, chatSettings: { model: codexModel, reasoningEffort: "high" } };
			cloudMocks.setSessionChatSettings.mockReset();
			localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:claude-code`, JSON.stringify({ model: "guest-pick" }));
			const client = new QueryClient();
			const surface = (provider: WorkspaceSession["provider"]) => <QueryClientProvider client={client}>
				<CloudSessionChatSurface session={{ ...cloudSession, provider, cloud: { ...cloudSession.cloud, createdByUserId: "owner", permissionMode: "trusted" } }} />
			</QueryClientProvider>;
			const view = render(surface("codex"));
			await waitFor(() => expect(chat().snapshot.settings.model).toBe(codexModel));
			cloudMocks.listChatModels.mockResolvedValue({ models: [{ id: claudeModel, displayName: "Opus", default: true }] });
			view.rerender(surface("claude-code"));
			await waitFor(() => expect(chat().models.some((model: ChatModel) => model.id === claudeModel)).toBe(true));
			expect(chat().settingsLocked).toBe(true);
			expect(chat().snapshot.settings.model).not.toBe(codexModel);
			expect(chat().nextMessageBlockedReason).toBeUndefined();
			cloudLive.current = { ...cloudLive.current, chatSettings: { model: claudeModel, reasoningEffort: "medium" } };
			view.rerender(surface("claude-code"));
			expect(chat().snapshot.settings).toMatchObject({ model: claudeModel, reasoningEffort: "medium" });
			await act(async () => { await chat().onSend("Continue", [], "guest"); });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toEqual({ text: "Continue" });
			expect(cloudMocks.setSessionChatSettings).not.toHaveBeenCalled();
		});

		it.each([true, false])("blocks a stale inherited model with canConfigure=%s until the shared choice catches up", async (canConfigure) => {
			cloudLive.current = {
				type: "session.live", viewers: [], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false, you: "user-1",
				chatSettings: { model: claudeModel, reasoningEffort: "high" }, canConfigure,
			};
			cloudMocks.listChatModels.mockResolvedValue({ models: [{ id: codexModel, displayName: "Astra", default: true }] });
			const client = new QueryClient();
			const surface = () => <QueryClientProvider client={client}><CloudSessionChatSurface session={cloudSession} /></QueryClientProvider>;
			const view = render(surface());
			await waitFor(() => expect(chat().nextMessageBlockedReason).toContain(claudeModel));
			if (!canConfigure) expect(chat().nextMessageBlockedReason).toContain("Ask the session owner");
			await expect(chat().onSend("Continue")).rejects.toThrow(claudeModel);
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
			cloudLive.current = { ...cloudLive.current, chatSettings: { model: codexModel, reasoningEffort: "medium" } };
			view.rerender(surface());
			expect(chat().nextMessageBlockedReason).toBeUndefined();
			expect(chat().snapshot.settings).toMatchObject({ model: codexModel, reasoningEffort: "medium" });
			await act(async () => { await chat().onSend("Now"); });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toEqual({ text: "Now" });
		});

		it.each([
			{ canConfigure: true, draining: false },
			{ canConfigure: false, draining: false },
			{ canConfigure: true, draining: true },
		])("saves a queued edit with an unavailable next model (canConfigure=$canConfigure, draining=$draining)", async ({ canConfigure, draining }) => {
			cloudSetup.features = ["queued-edit"];
			const { ChatWorkspace } = await vi.importActual<typeof import("./ChatWorkspace")>("./ChatWorkspace");
			cloudMocks.chatProps.mockImplementation((props: ChatWorkspaceProps) => <ChatWorkspace {...props} />);
			onTestFinished(() => { cloudMocks.chatProps.mockReset(); });
			cloudLive.current = {
				type: "session.live", viewers: [], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false, you: "user-1",
				chatSettings: { model: claudeModel }, canConfigure,
			};
			const { queued } = steerEvents();
			cloudMocks.listChatEvents.mockResolvedValue({ events: [queued[0], queued[1], queued[4]], hasMore: false, nextAfter: 5 });
			cloudMocks.listChatModels.mockResolvedValue({ models: [{ id: codexModel, displayName: "Astra", default: true }] });
			cloudMocks.editQueuedMessage.mockReset().mockResolvedValue({ event: {} });
			if (draining) cloudMocks.getInterfaceTransition.mockResolvedValue({ transition: { ...transition, phase: "draining" } });
			render(<QueryClientProvider client={new QueryClient()}><TooltipProvider><CloudSessionChatSurface session={cloudSession} /></TooltipProvider></QueryClientProvider>);
			await waitFor(() => expect(chat().commandError).toContain(claudeModel));
			expect(chat().settingsLocked).toBe(!canConfigure);
			await userEvent.click(await screen.findByRole("button", { name: "Edit queued message" }));
			await typeInLexicalEditor(screen.getByLabelText("Message the agent"), " updated");
			expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
			await userEvent.keyboard("{Enter}");
			await waitFor(() => expect(cloudMocks.editQueuedMessage).toHaveBeenCalledWith("org-1", session.id, "turn-mine", { text: "mine, later updated" }));
			await expect(chat().onSend("Next")).rejects.toThrow(draining ? /Switching/ : claudeModel);
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
		});

		it.each(["effort", "fast"])("keeps the inherited active model when changing %s without pinning it locally", async (option) => {
			const model = "claude-sonnet-5-6";
			cloudLive.current = {
				type: "session.live", viewers: [], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false, you: "user-1",
				chatSettings: {}, canConfigure: true,
			};
			cloudMocks.setSessionChatSettings.mockReset().mockResolvedValue({});
			cloudMocks.getSession.mockResolvedValue({ session: { harness: "claude-code", currentModel: model } });
			cloudMocks.listChatModels.mockResolvedValue({ models: [
				{ id: claudeModel, displayName: "Opus", default: true, efforts: ["max"] },
				{ id: model, displayName: "Sonnet", efforts: ["low", "high"], supportsFast: true },
			] });
			render(<QueryClientProvider client={new QueryClient()}><CloudSessionChatSurface session={{ ...cloudSession, provider: "claude-code" }} /></QueryClientProvider>);
			await waitFor(() => expect(chat().snapshot.settings.model).toBe(model));
			act(() => chat().onChooseConfigOption(option, option === "effort" ? { value: "high" } : { enabled: true }));
			const expected = { model, ...(option === "effort" ? { reasoningEffort: "high" } : { fastMode: true }) };
			expect(chat().snapshot.settings).toMatchObject(expected);
			expect(chat().configOptions).toContainEqual(expect.objectContaining({ id: "effort", choices: [expect.objectContaining({ value: "low" }), expect.objectContaining({ value: "high" })] }));
			expect(JSON.parse(localStorage.getItem(`cloud-chat-settings:org-1:${session.id}:claude-code`)!)).not.toHaveProperty("model");
			await act(async () => { await chat().onSend("Use it"); });
			expect(cloudMocks.setSessionChatSettings).toHaveBeenCalledWith("org-1", session.id, expected);
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject(expected);
			act(() => chat().onChooseConfigOption("model", { value: claudeModel }));
			await act(async () => { await chat().onSend("Explicit"); });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({ model: claudeModel });
		});

		it("keeps a custom model even when its name matches the departed agent's model", async () => {
			cloudMocks.getSession.mockResolvedValue({ session: { harness: "codex", customModel: { modelId: claudeModel } } });
			cloudMocks.listChatModels.mockResolvedValue({ models: [{ id: codexModel, displayName: "Astra", default: true }] });
			cloudMocks.listChatEvents.mockResolvedValue({ events: [{ sessionId: session.id, sequence: 10, type: "chat.agent_switched",
				payload: { sourceHarness: "claude-code", sourceModel: claudeModel, targetHarness: "codex" }, createdAt: session.updatedAt }], hasMore: false, nextAfter: 10 });
			for (const kind of ["settings", "native"]) localStorage.setItem(`cloud-chat-${kind}:org-1:${session.id}:codex`, JSON.stringify({ model: claudeModel }));
			renderSurface();
			await waitFor(() => expect(chat().models.length).toBeGreaterThan(1));
			expect(chat().commandError).toBeUndefined();
			await act(async () => { await chat().onSend("Continue"); });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2].model).toBe(claudeModel);
		});

		it("does not revive an earlier target model, effort or fast mode after a default switch", async () => {
			const key = `cloud-chat-settings:org-1:${session.id}:claude-code`;
			localStorage.setItem(key, JSON.stringify({ model: claudeModel, reasoningEffort: "high", fastMode: true }));
			renderSurface();
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => chat().agentSwitch.onPendingChange({ harness: "claude-code" }));
			await act(async () => { await chat().onSend("Continue"); });
			expect(cloudMocks.startInterfaceTransition.mock.calls[0][2]).toStrictEqual({ targetMode: "chat", policy: "drain", targetHarness: "claude-code" });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toStrictEqual({ text: "Continue", expectedAgentSwitch: { transitionId: transition.id, harness: "claude-code" } });
			expect(JSON.parse(localStorage.getItem(key)!)).toEqual({});
		});

		it.each([false, true])("waits for the terminal to reach Chat before a guarded send (recovered=%s)", async (recovered) => {
			const client = new QueryClient();
			const move = Promise.withResolvers<void>();
			const surface = (moving: boolean) => <QueryClientProvider client={client}>
				<CloudSessionChatSurface session={{ ...cloudSession, kind: "orchestrator" }} arrival={moving ? () => move.promise : undefined} />
			</QueryClientProvider>;
			const view = render(surface(true));
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			const pick = { harness: "claude-code", model: claudeModel, effort: "high" };
			if (!recovered) act(() => chat().agentSwitch.onPendingChange(pick));
			const receipt = recovered ? { target: { ...pick, transitionId: "original" }, recovered } : undefined;
			let delivery: Promise<unknown>;
			await act(async () => { delivery = chat().onSend("Continue", undefined, "message", undefined, undefined, undefined, undefined, undefined, receipt); });
			expect(cloudMocks.startInterfaceTransition).not.toHaveBeenCalled();
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
			expect(chat().snapshot.items).toEqual([]);
			view.rerender(surface(false));
			await act(async () => { move.resolve(); await delivery; });
			expect(cloudMocks.startInterfaceTransition).toHaveBeenCalledTimes(recovered ? 0 : 1);
			expect(cloudMocks.sendSessionMessage).toHaveBeenCalledExactlyOnceWith("org-1", session.id, {
				text: "Continue", model: claudeModel, reasoningEffort: "high",
				expectedAgentSwitch: { harness: pick.harness, transitionId: recovered ? "original" : transition.id },
			}, { idempotencyKey: "message" });
		});

		it("keeps a recovered send tied to its first switch and never starts another one", async () => {
			renderSurface();
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			const target = { harness: "claude-code", model: claudeModel, effort: "high", mode: "trusted", approvalMode: "default", transitionId: transition.id };
			const retry = () => chat().onSend("Continue", undefined, "original", undefined, undefined, undefined, undefined, undefined, { target, recovered: true });
			cloudMocks.sendSessionMessage.mockRejectedValueOnce(new CloudCpError("Switch changed", { status: 409, code: "AGENT_SWITCH_CHANGED" }));
			await act(async () => { await expect(retry()).rejects.toMatchObject({ code: "AGENT_SWITCH_CHANGED" }); });
			expect(cloudMocks.sendSessionMessage).toHaveBeenCalledTimes(1);
			expect(cloudMocks.sendSessionMessage).toHaveBeenCalledWith("org-1", session.id, {
				text: "Continue", model: claudeModel, reasoningEffort: "high", mode: "trusted", approvalMode: "default", expectedAgentSwitch: { transitionId: transition.id, harness: "claude-code" },
			}, { idempotencyKey: "original" });
			target.transitionId = "";
			await act(async () => { await expect(retry()).rejects.toMatchObject({ code: "AGENT_SWITCH_FAILED" }); });
			expect(cloudMocks.sendSessionMessage).toHaveBeenCalledTimes(1);
			expect(cloudMocks.startInterfaceTransition).not.toHaveBeenCalled();
		});

		it.each(["codex","claude-code"])("probe real locked guest picker %s", async (provider) => {
			const { ChatWorkspace } = await vi.importActual<typeof import("./ChatWorkspace")>("./ChatWorkspace");
			cloudMocks.chatProps.mockImplementation((props: ChatWorkspaceProps) => <ChatWorkspace {...props} />);
			onTestFinished(() => { cloudMocks.chatProps.mockReset(); });
			const active = provider === "codex" ? codexModel : claudeModel;
			const stale = provider === "codex" ? claudeModel : codexModel;
			cloudLive.current = { ...cloudLive.current!, viewers:[{userId:"user-1",name:"Guest",role:"editor"}], chatSettings: { model: stale }, canConfigure: false };
			cloudMocks.setSessionChatSettings.mockReset();
			cloudMocks.listChatModels.mockResolvedValue({ models: [{ id: active, displayName: "Available", default: true }] });
			cloudMocks.getSession.mockResolvedValue({ session: { interfaceMode: "chat", harness: provider } });
			const c = new QueryClient();
			const surface = () => <QueryClientProvider client={c}><TooltipProvider><CloudSessionChatSurface session={{...cloudSession,provider,cloud:{...cloudSession.cloud,shared:true,createdByUserId:"owner"}}} /></TooltipProvider></QueryClientProvider>;
			const view = render(surface());
			await waitFor(() => expect(chat().commandError).toContain("Ask the session owner"));
			expect(document.body.textContent).toContain("Ask the session owner");
			expect(document.body.textContent).not.toContain("Pick another model.");
			expect(chat().settingsLocked).toBe(true);
			expect(chat().agentSwitch.disabled).toBe(true);
			const button = screen.getByRole("button",{name:/Agent, model and reasoning effort/});
			expect(button).toBeDisabled();
			await userEvent.click(button);
			expect(screen.queryByRole("menu")).not.toBeInTheDocument();
			const editor = screen.getByLabelText("Message the agent");
			await typeInLexicalEditor(editor,"guest draft");
			fireEvent.keyDown(editor, {key:"Enter"});
			expect(editor).toHaveTextContent("guest draft");
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
			expect(cloudMocks.startInterfaceTransition).not.toHaveBeenCalled();
			cloudLive.current = {...cloudLive.current!,chatSettings:{model:active}};
			view.rerender(surface());
			await waitFor(() => expect(chat().nextMessageBlockedReason).toBeUndefined());
			fireEvent.keyDown(editor,{key:"Enter"});
			await waitFor(() => expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce());
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toEqual({text:"guest draft"});
			expect(cloudMocks.startInterfaceTransition).not.toHaveBeenCalled();
			expect(cloudMocks.setSessionChatSettings).not.toHaveBeenCalled();
		});
		it("probe 12 failed status reads recover without a second poller or post", async () => {
			const view = renderSurface();
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => chat().agentSwitch.onPendingChange({harness:"claude-code",model:claudeModel,effort:"high"}));
			vi.useFakeTimers();
			try {
				cloudMocks.getInterfaceTransition.mockReset().mockRejectedValue(new Error("offline"));
				let sent!: Promise<unknown>;
				let state = "pending";
				await act(async () => {
					sent = chat().onSend("Keep this", [], "bound");
					sent.then(()=>{state="accepted"},()=>{state="failed"});
					await vi.advanceTimersByTimeAsync(10);
				});
				expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce();
				expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({expectedAgentSwitch:{transitionId:transition.id,harness:"claude-code"},model:claudeModel,reasoningEffort:"high"});
				for(let fail=1;fail<=12;fail++){
					expect(state).toBe("pending");
					expect(cloudMocks.getInterfaceTransition).toHaveBeenCalledTimes(fail);
					if(fail===12) cloudMocks.getInterfaceTransition.mockResolvedValue({supported:true});
					await act(async()=>{ await vi.advanceTimersByTimeAsync(Math.min(8000,1000*2**(fail-1))); });
				}
				expect(state).toBe("accepted");
				await sent;
				expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce();
				expect(cloudMocks.startInterfaceTransition).toHaveBeenCalledOnce();
				view.unmount();
				await vi.advanceTimersByTimeAsync(20000);
				expect(cloudMocks.getInterfaceTransition).toHaveBeenCalledTimes(13);
			} finally { vi.useRealTimers(); }
		});
		it("probe leaving during the drain cancels observation", async () => {
			const view = renderSurface();
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => chat().agentSwitch.onPendingChange({harness:"claude-code",model:claudeModel,effort:"high"}));
			vi.useFakeTimers();
			try {
				cloudMocks.getInterfaceTransition.mockReset().mockResolvedValue({transition:{...transition, phase:"draining"}});
				let sent!: Promise<unknown>;
				let state = "pending";
				await act(async () => {
					sent = chat().onSend("Keep this", [], "bound");
					sent.then(()=>{state="accepted"},()=>{state="failed"});
					await vi.advanceTimersByTimeAsync(10);
				});
				expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce();
				await act(async()=>{ await vi.advanceTimersByTimeAsync(2000); });
				expect(cloudMocks.getInterfaceTransition).toHaveBeenCalledTimes(9);
				expect(state).toBe("pending");
				view.unmount();
				await vi.advanceTimersByTimeAsync(60000);
				expect(state).toBe("accepted");
				expect(cloudMocks.getInterfaceTransition).toHaveBeenCalledTimes(9);
				expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce();
				expect(cloudMocks.startInterfaceTransition).toHaveBeenCalledOnce();
			} finally { vi.useRealTimers(); }
		});
		it("refuses before switching when the server cannot hold a guarded message", async () => {
			cloudSetup.switchMessages = false;
			onTestFinished(() => { cloudSetup.switchMessages = true; });
			renderSurface();
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => chat().agentSwitch.onPendingChange({ harness: "claude-code", model: claudeModel }));
			expect(chat().nextMessageBlockedReason).toContain("Cloud server");
			await expect(chat().onSend("Continue")).rejects.toThrow(/Cloud server/);
			expect(cloudMocks.startInterfaceTransition).not.toHaveBeenCalled();
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
		});

		it("hands off the guarded message before the first status read and stops checking when the chat closes", async () => {
			const view = renderSurface();
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => chat().agentSwitch.onPendingChange({ harness: "claude-code", model: claudeModel, effort: "high" }));
			const read = Promise.withResolvers<void>();
			cloudMocks.getInterfaceTransition.mockImplementation(async () => {
				await read.promise;
				throw new Error("Offline");
			});
			cloudMocks.getInterfaceTransition.mockClear();
			const sent = chat().onSend("Continue", [], "bound");
			await waitFor(() => expect(cloudMocks.sendSessionMessage).toHaveBeenCalledExactlyOnceWith("org-1", session.id, {
				text: "Continue", model: claudeModel, reasoningEffort: "high",
				expectedAgentSwitch: { transitionId: transition.id, harness: "claude-code" },
			}, { idempotencyKey: "bound" }));
			view.unmount();
			read.resolve();
			await sent;
			expect(cloudMocks.getInterfaceTransition).toHaveBeenCalledOnce();
		});

		it("recovers a held switch after restart without submitting again or inheriting the old target default", async () => {
			const view = renderSurface();
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			const pick = { harness: "claude-code", model: claudeModel, effort: "high" };
			act(() => chat().agentSwitch.onPendingChange(pick));
			const message = { type: "chat.user_message", sessionId: session.id, createdAt: session.updatedAt, sequence: 1,
				payload: { authorUserId: "user-1", clientMessageId: "bound", text: "Continue", transitionId: transition.id, turnId: "held", targetHarness: pick.harness, model: claudeModel, reasoningEffort: "high" } };
			const beforeAck = withCloudSends([message], [{ clientMessageId: "bound", kind: "message", payload: { text: "Continue" }, createdAt: session.updatedAt }], "user-1");
			expect(beforeAck.events).toEqual([message]);
			cloudMocks.sendSessionMessage.mockResolvedValueOnce({ event: message });
			cloudMocks.getInterfaceTransition.mockResolvedValue({ transition: { ...transition, phase: "draining", targetModel: claudeModel, targetReasoningEffort: "high" } });
			const sent = chat().onSend("Continue", [], "bound");
			await waitFor(() => expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce());
			view.unmount();
			await sent;
			cloudMocks.listChatEvents.mockResolvedValue({ events: [message], hasMore: false, nextAfter: 1 });
			const waiting = renderSurface();
			await waitFor(() => expect(chat().snapshot.items).toHaveLength(2));
			expect(chat().snapshot.items[0].status).toBe("running");
			expect(chat().snapshot.items[1].clientMessageId).toBe("bound");
			expect(chat().canCancelQueuedMessage(chat().snapshot.items[1])).toBe(false);
			expect(chat().agentSwitch.pending).toMatchObject(pick);
			waiting.unmount();
			localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:claude-code`, JSON.stringify({ model: "sonnet", reasoningEffort: "low" }));
			cloudMocks.getInterfaceTransition.mockResolvedValue({ supported: true });
			cloudMocks.listChatEvents.mockResolvedValue({ events: [message, { ...message, type: "chat.agent_switched", sequence: 2,
				payload: { ...transition, transitionId: transition.id, targetModel: claudeModel, targetReasoningEffort: "high" } }], hasMore: false, nextAfter: 2 });
			render(<QueryClientProvider client={new QueryClient()}><CloudSessionChatSurface session={{ ...cloudSession, provider: "claude-code" }} /></QueryClientProvider>);
			await waitFor(() => expect(chat().snapshot.settings).toMatchObject({ model: claudeModel, reasoningEffort: "high" }));
			expect(chat().snapshot.items.map((row: {kind: string}) => row.kind)).toEqual(["activity", "message"]);
			expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce();
			await act(async () => { await chat().onSend("Next", [], "followup"); });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({ text: "Next", model: claudeModel, reasoningEffort: "high" });
		});

		it("does not resend without the switch guard to an older server", async () => {
			renderSurface();
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => chat().agentSwitch.onPendingChange({ harness: "claude-code", model: claudeModel }));
			cloudMocks.sendSessionMessage.mockRejectedValueOnce(new CloudCpError("Unknown field", { status: 400, code: "invalid_request" }));
			await act(async () => { await expect(chat().onSend("Continue")).rejects.toMatchObject({ code: "validation_error" }); });
			expect(cloudMocks.sendSessionMessage).toHaveBeenCalledTimes(1);
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2].expectedAgentSwitch).toEqual({ transitionId: transition.id, harness: "claude-code" });
		});

		it("does not save the inherited model and effort when changing permissions", async () => {
			cloudMocks.getSession.mockResolvedValue({ session: { harness: "codex", currentModel: codexModel, currentReasoningEffort: "high" } });
			cloudMocks.listChatModels.mockResolvedValue({ models: [{ id: codexModel, displayName: "Astra", default: true }] });
			render(<QueryClientProvider client={new QueryClient()}><CloudSessionChatSurface session={{ ...cloudSession, cloud: { ...cloudSession.cloud, permissionMode: "trusted" } }} /></QueryClientProvider>);
			await waitFor(() => expect(chat().snapshot.settings).toMatchObject({ model: codexModel, reasoningEffort: "high" }));
			act(() => chat().onChooseSettings({ ...chat().snapshot.settings, approvalMode: "auto" }, "approvalMode"));
			await act(async () => { await chat().onSend("Continue"); });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toStrictEqual({ text: "Continue", mode: "trusted", approvalMode: "auto" });
		});

		it.each([{}, { reasoningEffort: "high" }])("adopts a later native change after the worker confirms the model with %j", async (report) => {
			const client = new QueryClient();
			const key = `cloud-chat-native:org-1:${session.id}:codex`;
			localStorage.setItem(key, JSON.stringify({ switched: true }));
			localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:codex`, JSON.stringify({ model: codexModel, reasoningEffort: "high" }));
			const models = [{ id: "gpt-5", displayName: "Default", default: true }, { id: codexModel, displayName: "Astra" }];
			cloudMocks.listChatModels.mockResolvedValue({ models, model: codexModel, ...report });
			render(<QueryClientProvider client={client}><CloudSessionChatSurface session={cloudSession} /></QueryClientProvider>);
			await waitFor(() => expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ model: codexModel, ...report }));
			cloudMocks.listChatModels.mockResolvedValue({ models, model: "gpt-5", reasoningEffort: "medium" });
			await act(async () => { await client.invalidateQueries({ queryKey: ["cloud-chat-models"] }); });
			await waitFor(() => expect(chat().snapshot.settings).toMatchObject({ model: "gpt-5", reasoningEffort: "medium" }));
			await act(async () => { await chat().onSend("Continue"); });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({ model: "gpt-5", reasoningEffort: "medium" });
		});

		const uploadedMessage = `look\n\nAttached files (read these files in the workspace):\n- ${cloudAttachmentReference({ id: "file-1", fileName: "shot.png" })}`;
		it.each(["onSend", "onSteer"])("finishes an upload in the original chat when another chat blocks %s", async (action) => {
			cloudSetup.features = ["queued-steer", "queued-steer-attachments"];
			if (action === "onSteer") cloudMocks.listChatEvents.mockResolvedValueOnce({ events: steerEvents().queued.slice(0, 3), hasMore: false, nextAfter: 3 });
			const client = new QueryClient();
			const view = render(<QueryClientProvider client={client}><CloudSessionChatSurface session={cloudSession} /></QueryClientProvider>);
			await waitFor(() => expect(chat()[action]).toBeTypeOf("function"));
			const original = chat();
			act(() => { original.onPrepareSend("upload", { text: "look", steer: action === "onSteer", files: [{ id: "local", name: "shot.png", mimeType: "image/png" }] }); });
			const other = { ...cloudSession, id: "session-2" };
			if (action === "onSteer") cloudMocks.getInterfaceTransition.mockResolvedValue({ transition: { ...transition, sessionId: other.id } });
			view.rerender(<QueryClientProvider client={client}><CloudSessionChatSurface session={other} /></QueryClientProvider>);
			if (action === "onSend") {
				await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
				act(() => chat().agentSwitch.onPendingChange({ harness: "claude-code", model: claudeModel }));
				act(() => { chat().onPrepareSend("other", { text: "switch", files: [], steer: false }); });
			}
			await waitFor(() => expect(chat().nextMessageBlockedReason).toBeTruthy());
			await act(async () => { await original[action](uploadedMessage, undefined, "upload"); });
			expect(cloudMocks.sendSessionMessage).toHaveBeenCalledExactlyOnceWith("org-1", session.id,
				{ text: "look", attachmentIds: ["file-1"] }, { idempotencyKey: "upload" });
			expect(cloudMocks.startInterfaceTransition).not.toHaveBeenCalled();
			expect(chat().nextMessageBlockedReason).toBeTruthy();
		});

		it("shares a Cursor owner's Terminal pick without waiting for a native catalog", async () => {
			const pick = { model: "composer-2" };
			localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:cursor`, JSON.stringify(pick));
			recordCloudTerminalSelection("org-1", session.id, "cursor");
			cloudLive.current = {
				type: "session.live", viewers: [], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false, you: "user-1",
				chatSettings: {}, canConfigure: true,
			};
			cloudMocks.setSessionChatSettings.mockReset().mockResolvedValue({});
			render(<QueryClientProvider client={new QueryClient()}><CloudSessionChatSurface session={{ ...cloudSession, provider: "cursor" }} /></QueryClientProvider>);
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenCalledExactlyOnceWith("org-1", session.id, pick));
			expect(cloudMocks.listChatModels).not.toHaveBeenCalled();
		});

		function stageSwitchContext(context: string) {
			const excerpt = {
				id: context === "reply" ? "bot-reply:assistant:1" : "quote", conversationId: `cloud:${session.id}`,
				messageId: "source", revision: 1, role: "assistant" as const, text: "use the cache",
			};
			if (context === "quote" || context === "reply") writeChatExcerptReferences(session.id, [excerpt]);
			if (context === "annotation") writeChatFileReferences(session.id, [captureFileReference({
				path: "cache.ts", side: "file", line: 1, endLine: 1, lines: [{ kind: "context", oldNo: 1, newNo: 1, text: "const ttl = 60;" }],
			}, session.id)]);
			return excerpt;
		}

		it.each([
			["another chat", "plain"],
			["another chat and back", "plain"],
			["a file tab", "plain"],
			["another chat and back", "quote"],
			["a file tab", "quote"],
			["another chat and back", "reply"],
			["a file tab", "annotation"],
		])("keeps the original switch bound to a delayed upload after opening %s (%s)", async (destination, context) => {
			cloudSetup.baseUrl = "https://cloud.test";
			cloudSetup.maxAttachmentBytes = 1024 * 1024;
			const { ChatWorkspace } = await vi.importActual<typeof import("./ChatWorkspace")>("./ChatWorkspace");
			cloudMocks.chatProps.mockImplementation((props: ChatWorkspaceProps) => <ChatWorkspace {...props} />);
			const upload = Promise.withResolvers<CloudAttachment>();
			const stage = vi.spyOn(await import("../../lib/cloud-attachments"), "uploadCloudAttachment").mockReturnValue(upload.promise);
			onTestFinished(() => {
				cloudMocks.chatProps.mockReset();
				stage.mockRestore();
			});
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const surface = (id: string, file?: string) => <QueryClientProvider client={client}><TooltipProvider>
				<CloudSessionChatSurface session={{ ...cloudSession, id, cloud: { ...cloudSession.cloud, permissionMode: "trusted" } }} workspaceActiveTabKey={file} />
			</TooltipProvider></QueryClientProvider>;
			const excerpt = stageSwitchContext(context);
			const content = context === "annotation" ? [expect.objectContaining({ type: "file_reference", fileReference: expect.objectContaining({ path: "cache.ts" }) })]
				: [expect.objectContaining({ type: "excerpt", annotationId: excerpt.id, text: excerpt.text })];
			const view = render(surface(session.id));
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			const target = { harness: "claude-code", model: claudeModel, effort: "high", approvalMode: "default" };
			act(() => chat().agentSwitch.onPendingChange(target));
			const field = screen.getByRole("combobox", { name: "Message the agent" });
			await typeInLexicalEditor(field, "look");
			const file = new File(["test"], "shot.png", { type: "image/png" });
			fireEvent.paste(field, { clipboardData: { files: [file], items: [], getData: () => "" } });
			await waitFor(() => expect(stage).toHaveBeenCalledOnce());
			await userEvent.keyboard("{Enter}");
			await waitFor(() => expect(chat().nextMessageBlockedReason).toBeTruthy());
			const preview = [{ status: "running" }, { kind: "message", text: "look", ...(context === "plain" ? {} : { content }) }];
			expect(chat().snapshot.items).toMatchObject(preview);
			if (context !== "plain") expect(view.container.querySelectorAll("[data-sent-annotation], [data-bot-reply-quote]")).toHaveLength(1);
			view.rerender(destination === "a file tab" ? surface(session.id, "file:README.md") : surface("session-2"));
			if (destination === "another chat and back") view.rerender(surface(session.id));
			if (destination !== "another chat") {
				expect(chat().agentSwitch.pending).toEqual(target);
				expect(chat().snapshot.items).toMatchObject(preview);
			}
			expect(cloudMocks.startInterfaceTransition).not.toHaveBeenCalled();
			await act(async () => upload.resolve({ id: "switch-upload", fileName: file.name, contentType: file.type, size: file.size }));
			await waitFor(() => expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce());
			expect(cloudMocks.startInterfaceTransition).toHaveBeenCalledExactlyOnceWith("org-1", session.id,
				{ targetMode: "chat", policy: "drain", targetHarness: target.harness, model: claudeModel, reasoningEffort: "high" });
			expect(cloudMocks.sendSessionMessage).toHaveBeenCalledExactlyOnceWith("org-1", session.id,
				{
					...(context === "plain" ? { text: "look" } : { text: expect.stringContaining(context === "annotation" ? "const ttl = 60;" : excerpt.text), displayText: "look", content }),
					attachmentIds: ["switch-upload"], mode: "trusted", approvalMode: "default", model: claudeModel, reasoningEffort: "high", expectedAgentSwitch: { harness: target.harness, transitionId: transition.id },
				},
				{ idempotencyKey: expect.any(String) });
		});

		it("refuses a send when its switch disappeared from the picker", async () => {
			const view = renderSurface();
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => chat().agentSwitch.onPendingChange({ harness: "claude-code", model: claudeModel }));
			cloudSetup.agentSwitchHarnesses = [];
			view.rerender(<QueryClientProvider client={new QueryClient()}><CloudSessionChatSurface session={cloudSession} /></QueryClientProvider>);
			expect(chat().agentSwitch.pending).toBeUndefined();
			await act(async () => { await expect(chat().onSend("continue")).rejects.toMatchObject({ code: "AGENT_SWITCH_FAILED" }); });
			expect(cloudMocks.startInterfaceTransition).not.toHaveBeenCalled();
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
		});

		it("recognizes an aborted held message when Cloud no longer lists the cancelled switch", async () => {
			renderSurface();
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => chat().agentSwitch.onPendingChange({ harness: "claude-code", model: claudeModel }));
			cloudMocks.startInterfaceTransition.mockResolvedValueOnce({ transition });
			cloudMocks.getSession.mockResolvedValue({ session: { interfaceMode: "chat", harness: "codex" } });
			cloudMocks.sendSessionMessage.mockImplementationOnce(async () => {
				const event = { type: "chat.user_message", sessionId: session.id, createdAt: session.updatedAt, sequence: 1,
					payload: { authorUserId: "user-1", clientMessageId: "bound", text: "Continue", transitionId: transition.id, turnId: "held", targetHarness: "claude-code" } };
				cloudMocks.listChatEvents.mockResolvedValue({ events: [event, { ...event, type: "chat.turn_aborted", sequence: 2,
					payload: { turnId: "held", attempt: 0, transitionId: transition.id, error: "Switch cancelled" } }], hasMore: false, nextAfter: 2 });
				return { event };
			});
			await act(async () => { await expect(chat().onSend("Continue", [], "bound")).rejects.toMatchObject({ code: "AGENT_SWITCH_FAILED" }); });
			expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce();
			await waitFor(() => expect(chat().snapshot.turns).toContainEqual(expect.objectContaining({ notRun: true })));
		});

		it.each(["failed", "cancelled"])("keeps the draft and previous target pick when an accepted switch is %s", async (phase) => {
			const key = `cloud-chat-settings:org-1:${session.id}:claude-code`;
			localStorage.setItem(key, JSON.stringify({ model: "sonnet" }));
			renderSurface();
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => chat().agentSwitch.onPendingChange({ harness: "claude-code", model: claudeModel }));
			cloudMocks.getInterfaceTransition.mockResolvedValue({ transition: { ...transition, phase } });
			await act(async () => { await expect(chat().onSend("continue")).rejects.toMatchObject({ code: "AGENT_SWITCH_FAILED" }); });
			expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce();
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2].expectedAgentSwitch).toEqual({ transitionId: transition.id, harness: "claude-code" });
			expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ model: "sonnet" });
		});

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

			it("pauses sends while the session's account binding identifies another agent", async () => {
				const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
				const refresh = async () => { await act(async () => { await client.invalidateQueries({ queryKey: ["cloud-agent-accounts", "session"] }); }); };
				render(<QueryClientProvider client={client}><CloudSessionChatSurface session={cloudSession} /></QueryClientProvider>);
				await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
				act(() => chat().agentSwitch.onPendingChange({ harness: "claude-code", model: claudeModel }));
				const prepared = chat();
				act(() => { prepared.onPrepareSend("upload", { text: "wait", files: [] }); });
				cloudMocks.getSessionAgentAccount.mockResolvedValue({ accountId: "claude", agent: "claude-code" });
				await refresh();
				await waitFor(() => expect(chat().agentSwitch.disabled).toBe(true));
				await act(async () => { await expect(prepared.onSend("wait", undefined, "upload")).rejects.toMatchObject({ code: "AGENT_SWITCH_FAILED" }); });
				await waitFor(() => expect(chat().snapshot.items).toHaveLength(0));
				cloudMocks.getSessionAgentAccount.mockRejectedValue(new Error("offline"));
				await refresh();
				expect(chat().nextMessageBlockedReason).toBeTruthy();
				await expect(chat().onSend("wait")).rejects.toThrow();
				expect(cloudMocks.startInterfaceTransition).not.toHaveBeenCalled();
				expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
				cloudMocks.getSessionAgentAccount.mockResolvedValue({ accountId: "a-1", agent: "codex" });
				await refresh();
				await waitFor(() => expect(chat().nextMessageBlockedReason).toBeUndefined());
			});

			it.each(["valid", "invalid"])("judges a failed turn by the %s bound login even when the default says otherwise", async (bound) => {
				const other = bound === "valid" ? "invalid" : "valid";
				cloudMocks.listUserProviderConnections.mockResolvedValue({ providerConnections: [
					{ provider: "codex", label: "default", validationState: other },
				] });
				cloudMocks.listAgentAccounts.mockResolvedValue({ agentAccounts: [
					{ id: "a-1", agent: "codex", name: "Bound", validationState: bound },
					{ id: "a-2", agent: "codex", name: "Default", isDefault: true, validationState: other },
				] });
				cloudMocks.listChatEvents.mockResolvedValue({ events: [
					{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Fix", turnId: "t" }, createdAt: session.updatedAt },
					{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "t", attempt: 1 }, createdAt: session.updatedAt },
					{ sessionId: session.id, sequence: 3, type: "chat.turn_aborted", payload: { turnId: "t", attempt: 1, error: "Failed" }, createdAt: session.updatedAt },
				], hasMore: false, nextAfter: 0 });
				renderSurface();
				const chat = () => cloudMocks.chatProps.mock.lastCall?.[0];
				await waitFor(() => {
					expect(chat().agentSwitch?.account?.value).toBe("a-1");
					expect(chat().snapshot.turns[0]?.state).toBe("failed");
				});
				expect(chat().snapshot.turns[0].failureCode).toBe(bound === "valid" ? undefined : "auth_required");
			});

			function failTurn(queryClient: QueryClient) {
				act(() => {
					queryClient.setQueryData(["cloud-chat-events", "org-1", session.id], [
						{ sessionId: session.id, sequence: 1, type: "chat.turn_started", payload: { turnId: "t", attempt: 1 }, createdAt: session.updatedAt },
						{ sessionId: session.id, sequence: 2, type: "chat.turn_aborted", payload: { turnId: "t", attempt: 1, error: "Failed" }, createdAt: session.updatedAt },
					]);
				});
			}

			it("refreshes both views of the creator's default login when a new turn fails", async () => {
				const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
				const key = ["cloud-provider-connections", cloudSetup.baseUrl, "user-1"];
				const other = ["cloud-provider-connections", cloudSetup.baseUrl, "user-2"];
				const login = { id: "a-1", provider: "codex", label: "default", validationState: "valid" };
				queryClient.setQueryData(key, [login]);
				queryClient.setQueryData(other, [login]);
				const account = { ...login, agent: "codex", isDefault: true };
				cloudMocks.listAgentAccounts.mockResolvedValue({ agentAccounts: [account] });
				const chat = () => cloudMocks.chatProps.mock.lastCall?.[0];
				render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={cloudSession} /></QueryClientProvider>);
				await waitFor(() => expect(chat()?.agentSwitch?.account?.value).toBe("a-1"));
				await waitFor(() => expect(queryClient.isFetching({ queryKey: ["cloud-chat-events"] })).toBe(0));
				cloudMocks.listAgentAccounts.mockResolvedValue({ agentAccounts: [{ ...account, validationState: "invalid" }] });
				const invalid = { ...login, validationState: "invalid" };
				cloudMocks.listUserProviderConnections.mockResolvedValue({ providerConnections: [invalid] });
				failTurn(queryClient);
				await waitFor(() => expect(chat().snapshot.turns[0]?.failureCode).toBe("auth_required"));
				expect(queryClient.getQueryData(key)).toEqual([invalid]);
				expect(queryClient.getQueryState(other)?.isInvalidated).toBe(false);
				expect(cloudMocks.listUserProviderConnections).toHaveBeenCalledOnce();
				expect(cloudMocks.listAgentAccounts).toHaveBeenCalledTimes(2);
			});

			it.each(["known accounts", "legacy", "unknown accounts"])("checks the live creator during an identity outage without assuming a default login (%s)", async (scenario) => {
				cloudSetup.agentAccounts = scenario === "known accounts";
				cloudSetup.meUserId = "";
				cloudLive.current = {
					type: "session.live", viewers: [], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false,
					you: "user-1", chatSettings: {}, canConfigure: true,
				};
				const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
				const chat = () => cloudMocks.chatProps.mock.lastCall?.[0];
				const login = { id: "a-1", provider: "codex", label: "default", validationState: "valid" };
				queryClient.setQueryData(["cloud-provider-connections", cloudSetup.baseUrl, "user-1"], [login]);
				cloudMocks.listUserProviderConnections.mockResolvedValue({ providerConnections: [] });
				if (scenario !== "unknown accounts") {
					cloudMocks.listAgentAccounts.mockResolvedValue({ agentAccounts: [{ ...login, agent: "codex", validationState: "invalid" }] });
				}
				const draw = () => <QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...cloudSession }} /></QueryClientProvider>;
				const view = render(draw());
				await waitFor(() => expect(cloudMocks.listChatEvents).toHaveBeenCalled());
				await waitFor(() => expect(queryClient.isFetching({ queryKey: ["cloud-chat-events"] })).toBe(0));
				failTurn(queryClient);
				await waitFor(() => expect(cloudMocks.listUserProviderConnections).toHaveBeenCalledOnce());
				await waitFor(() => expect(chat().snapshot.turns[0]?.state).toBe("failed"));
				expect(chat().agentSwitch?.account).toBeUndefined();
				expect(cloudMocks.switchSessionAgentAccount).not.toHaveBeenCalled();
				if (!cloudSetup.agentAccounts) {
					expect(chat().snapshot.turns[0]?.failureCode).toBeUndefined();
					cloudSetup.meUserId = "user-1";
					cloudSetup.agentAccounts = scenario === "unknown accounts";
					view.rerender(draw());
				}
				if (scenario === "unknown accounts") {
					await waitFor(() => expect(chat().agentSwitch?.account?.value).toBe("a-1"));
					expect(chat().snapshot.turns[0]?.failureCode).toBeUndefined();
				} else {
					await waitFor(() => expect(chat().snapshot.turns[0]?.failureCode).toBe("auth_required"));
				}
			});

			it.each(["after an external switch", "when the owner becomes known"])("refreshes the failed turn's binding %s", async (scenario) => {
				cloudLive.current = undefined;
				const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
				const key = ["cloud-agent-accounts", "session", cloudSetup.baseUrl, "user-1", "org-1", session.id, "codex"];
				const other = [...key.slice(0, -1), "claude-code"];
				queryClient.setQueryData(other, { agent: "claude-code", accountId: "other" });
				const chat = () => cloudMocks.chatProps.mock.lastCall?.[0];
				const draw = () => <QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...cloudSession }} /></QueryClientProvider>;
				const view = render(draw());
				await waitFor(() => expect(chat()?.agentSwitch?.account?.value).toBe("a-1"));
				if (scenario === "when the owner becomes known") {
					cloudSetup.meUserId = "";
					view.rerender(draw());
				}
				cloudMocks.listAgentAccounts.mockResolvedValue({ agentAccounts: [
					{ id: "a-1", agent: "codex", name: "Work", validationState: "valid" },
					{ id: "a-2", agent: "codex", name: "Personal", validationState: "invalid" },
				] });
				cloudMocks.getSessionAgentAccount.mockResolvedValue({ agent: "codex", accountId: "a-2" });
				failTurn(queryClient);
				await waitFor(() => expect(chat().snapshot.turns[0]?.state).toBe("failed"));
				if (!cloudSetup.meUserId) {
					expect(cloudMocks.listAgentAccounts).toHaveBeenCalledOnce();
					cloudSetup.meUserId = "user-1";
					view.rerender(draw());
				}
				await waitFor(() => expect(chat().snapshot.turns[0]?.failureCode).toBe("auth_required"));
				expect(chat().agentSwitch.account.value).toBe("a-2");
				expect(queryClient.getQueryState(other)?.isInvalidated).toBe(false);
				expect(cloudMocks.listAgentAccounts).toHaveBeenCalledTimes(2);
				expect(cloudMocks.getSessionAgentAccount).toHaveBeenCalledTimes(2);
			});

			it("keeps a late Cloud default catalog out of a session moved to a different login", async () => {
				const catalog = Promise.withResolvers<unknown>();
				const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
				const setDefault = (updatedAt: string) => {
					cloudMocks.listAgentAccounts.mockResolvedValue({ agentAccounts: [
						{ id: "a-1", agent: "codex", name: "Work", validationState: "valid", isDefault: true, updatedAt },
						{ id: "a-2", agent: "codex", name: "Personal", validationState: "valid", isDefault: false, updatedAt },
					] });
					cloudMocks.listUserProviderConnections.mockResolvedValue({ providerConnections: [
						{ id: "a-1", provider: "codex", label: "default", validationState: "valid", updatedAt },
					] });
				};
				setDefault(session.updatedAt);
				cloudMocks.listUserAgentModels.mockReturnValueOnce(catalog.promise);
				const chat = () => cloudMocks.chatProps.mock.lastCall?.[0];
				render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...cloudSession, runtimeConnected: false }} /></QueryClientProvider>);
				await waitFor(() => expect(chat()?.agentSwitch?.account?.value).toBe("a-1"));
				await waitFor(() => expect(cloudMocks.listUserAgentModels).toHaveBeenCalledOnce());
				cloudMocks.getSessionAgentAccount.mockResolvedValue({ agent: "codex", accountId: "a-2" });
				await act(async () => { await queryClient.invalidateQueries({ queryKey: ["cloud-agent-accounts", "session"] }); });
				await waitFor(() => expect(chat().agentSwitch.account.value).toBe("a-2"));
				await act(async () => catalog.resolve({ models: [{ id: "other-login", displayName: "Other", default: true }] }));
				await waitFor(() => expect(queryClient.isFetching({ queryKey: ["cloud-agent-models"] })).toBe(0));
				expect(chat().models).toEqual([]);
				expect(chat().snapshot.settings.model).toBeUndefined();
				expect(cloudMocks.listUserAgentModels).toHaveBeenCalledOnce();
				setDefault("2026-10-10T00:00:00Z");
				cloudMocks.listUserAgentModels.mockResolvedValue({ models: [{ id: "new-login", displayName: "New", default: true }] });
				cloudMocks.getSessionAgentAccount.mockResolvedValue({ agent: "codex", accountId: "a-1" });
				await act(async () => {
					await queryClient.invalidateQueries({ queryKey: ["cloud-provider-connections"] });
					await queryClient.invalidateQueries({ queryKey: ["cloud-agent-accounts"] });
				});
				await waitFor(() => expect(chat().models).toMatchObject([{ id: "new-login" }]));
				expect(cloudMocks.listUserAgentModels).toHaveBeenCalledTimes(2);
			});

			it.each(["another account", "older credential", "stale binding"])("ignores a cached AGY default for %s while the binding resolves and afterward", async (reason) => {
				const binding = Promise.withResolvers<unknown>();
				const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
				const current = { id: "a-1", provider: "agy", label: "default", validationState: "valid", updatedAt: session.updatedAt };
				const sameAccount = reason === "older credential";
				if (reason === "stale binding") {
					queryClient.setQueryData(["cloud-agent-accounts", "session", cloudSetup.baseUrl, "user-1", "org-1", session.id, "agy"],
						{ agent: "agy", accountId: current.id });
				}
				const primary = { ...current, agent: "agy", isDefault: true };
				cloudMocks.listAgentAccounts.mockResolvedValue({ agentAccounts: sameAccount
					? [{ ...primary, updatedAt: "2026-10-10T00:00:00Z" }]
					: [primary, { ...primary, id: "a-2", isDefault: false }],
				});
				cloudMocks.getSessionAgentAccount.mockReturnValueOnce(binding.promise);
				cloudMocks.listUserProviderConnections.mockResolvedValue({ providerConnections: [current] });
				cloudMocks.listChatModels.mockResolvedValue({ accountListed: false, models: [{ id: "live", displayName: "Live" }] });
				queryClient.setQueryData(["cloud-agent-models", cloudSetup.baseUrl, "user-1", "org-1", "agy", current.id, current.updatedAt], {
					models: [{ id: "wrong", displayName: "Wrong", default: true }],
					unavailableModels: [{ id: "restricted", displayName: "Restricted" }],
				});
				const chat = () => cloudMocks.chatProps.mock.lastCall?.[0];
				render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...cloudSession, provider: "agy" }} /></QueryClientProvider>);
				await waitFor(() => expect(chat()?.models).toMatchObject([{ id: "live" }]));
				expect(cloudMocks.getSessionAgentAccount).toHaveBeenCalledOnce();
				await act(async () => binding.resolve({ agent: "agy", accountId: sameAccount ? current.id : "a-2" }));
				await waitFor(() => expect(queryClient.isFetching({ queryKey: ["cloud-agent-accounts"] })).toBe(0));
				expect(chat().models).toMatchObject([{ id: "live" }]);
				expect(chat().agentSwitch?.account).toBeUndefined();
				expect(cloudMocks.listUserAgentModels).not.toHaveBeenCalled();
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

		const chatAgents = ["claude-code", "codex", "cursor", "agy", "grok"] as const;
		it.each(chatAgents.flatMap((source) => chatAgents.filter((target) => target !== source).map((target) => ({ source, target }))))(
			"keeps the $source → $target choice through confirmation, a conflicting default and reopening", async ({ source, target }) => {
				cloudSetup.agentSwitchHarnesses = [...chatAgents, "opencode"];
				cloudSetup.chatHarnesses = [...chatAgents];
				cloudMocks.listUserProviderConnections.mockResolvedValue({ providerConnections: chatAgents.map((provider) => ({ provider, label: "default", validationState: "valid" })) });
				const models = { "claude-code": claudeModel, codex: codexModel, cursor: claudeModel, agy: "gemini-3-pro-high", grok: "grok-4.6" };
				const model = models[target];
				const effort = target === "claude-code" || target === "codex" ? { reasoningEffort: "high" } : {};
				const pick = { harness: target, model, ...(target === "agy" ? { shownEffort: "high" } : { effort: effort.reasoningEffort }) };
				localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:${source}`, JSON.stringify({ model: models[source], reasoningEffort: "low", fastMode: true }));
				const surface = (provider: typeof source) => <QueryClientProvider client={new QueryClient()}><CloudSessionChatSurface session={{ ...cloudSession, provider }} /></QueryClientProvider>;
				const view = render(surface(source));
				await waitFor(() => expect(chat().agentSwitch.agents).toContainEqual(expect.objectContaining({ id: target })));
				act(() => chat().agentSwitch.onPendingChange(pick));
				expect(chat().agentSwitch.pending).toEqual(pick);
				await act(async () => { await chat().onSend("Continue", undefined, "switch"); });
				expect(cloudMocks.startInterfaceTransition).toHaveBeenCalledWith("org-1", session.id,
					{ targetMode: "chat", policy: "drain", targetHarness: target, model, ...effort });
				expect(cloudMocks.sendSessionMessage.mock.calls[0][2]).toStrictEqual({ text: "Continue", model, ...effort, expectedAgentSwitch: { transitionId: transition.id, harness: target } });
				cloudMocks.listChatModels.mockResolvedValue({ model: "other", reasoningEffort: "medium", models: [
					{ id: "other", displayName: "Other", default: true }, { id: model, displayName: model },
				] });
				view.unmount();
				render(surface(target));
				await waitFor(() => expect(chat().snapshot.settings.model).toBe(model));
				if (target !== "cursor" && target !== "grok") await waitFor(() => expect(chat().models.length).toBeGreaterThan(1));
				expect(chat().snapshot.settings.reasoningEffort).toBe(effort.reasoningEffort);
				await act(async () => { await chat().onSend("Again", undefined, "again"); });
				expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toStrictEqual({ text: "Again", model, ...effort });
			},
		);

		it("keeps another client's committed event while its transition status catches up", async () => {
			cloudMocks.getInterfaceTransition.mockResolvedValue({ supported: true, transition });
			cloudMocks.listChatEvents.mockResolvedValue({ events: [{ type: "chat.agent_switched", sessionId: session.id,
				sequence: 1, createdAt: session.updatedAt, payload: { ...transition, transitionId: transition.id } }], hasMore: false, nextAfter: 1 });
			renderSurface();
			await waitFor(() => expect(chat().nextMessageBlockedReason).toBeTruthy());
			await waitFor(() => expect(chat().snapshot.items).toMatchObject([{ kind: "activity", status: "completed" }]));
		});

		it("keeps explicit guidance on the active turn without consuming the next agent", async () => {
			cloudSetup.features = ["queued-steer"];
			const client = new QueryClient();
			const surface = () => <QueryClientProvider client={client}><CloudSessionChatSurface session={cloudSession} /></QueryClientProvider>;
			const view = render(surface());
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			const pick = { harness: "claude-code", model: claudeModel, effort: "high" };
			act(() => chat().agentSwitch.onPendingChange(pick));
			const events = ["chat.user_message", "chat.turn_started", "chat.turn_capabilities"].map((type, i) => ({
				type, sequence: i + 1, sessionId: session.id, createdAt: session.updatedAt, payload: { text: "Run", turnId: "active", steering: true },
			}));
			cloudMocks.listChatEvents.mockResolvedValue({ events, hasMore: false, nextAfter: 3 });
			cloudMocks.steerTurn.mockReset().mockResolvedValue({ event: { sequence: 4 } });
			act(() => client.setQueryData(["cloud-chat-events", "org-1", session.id], events));
			await waitFor(() => expect(chat().onSteer).toBeTypeOf("function"));
			cloudLive.current = { ...cloudLive.current!, collaboration: { steer: "none", people: [] } };
			view.rerender(surface());
			expect(chat().onSteer).toBeUndefined();
			expect(chat().agentSwitch.pending).toEqual(pick);
			cloudLive.current = { ...cloudLive.current, collaboration: { steer: "any", people: [] } };
			view.rerender(surface());
			expect(chat().snapshot.supportsSteerExcerpts).toBeFalsy();
			const excerpt = { id: "ex-1", order: 0, conversationId: `cloud:${session.id}`, messageId: "m-1", revision: 1, text: "the cache", role: "assistant" as const };
			await act(async () => { await expect(chat().onSteer("Why?", undefined, "reply", false, undefined, [excerpt])).resolves.toMatchObject({ status: "not-accepted" }); });
			const quote = quoteForChat("author", "Run checks", "on PR #7", "https://github.com/a/b/pull/7#issuecomment-1");
			await act(async () => { await expect(chat().onSteer(quote, undefined, "quoted")).resolves.toMatchObject({ status: "not-accepted" }); });
			expect(cloudMocks.steerTurn).not.toHaveBeenCalled();
			await act(async () => { await chat().onSteer("Check tests", undefined, "guide"); });
			expect(cloudMocks.steerTurn).toHaveBeenCalledWith("org-1", session.id, "active", { text: "Check tests" }, { idempotencyKey: "guide" });
			expect(chat().agentSwitch.pending).toEqual(pick);
			expect(cloudMocks.startInterfaceTransition).not.toHaveBeenCalled();
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
		});

		it("keeps a quoted comment marked on the guarded send and holds command output until the session catches up", async () => {
			cloudSetup.features = ["session.commandRuns"];
			cloudMocks.listCommandRuns.mockResolvedValue({ runs: [], canRun: true });
			renderSurface();
			await waitFor(() => expect(commandRuns.current?.sendToAgent).toBeDefined());
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => chat().agentSwitch.onPendingChange({ harness: "claude-code", model: claudeModel }));
			expect(commandRuns.current?.sendToAgent).toBeUndefined();
			const text = quoteForChat("author", "Run checks", "on PR #7", "https://github.com/a/b/pull/7#issuecomment-1");
			await act(async () => { await chat().onSend(text, undefined, "quoted"); });
			expect(cloudMocks.sendSessionMessage).toHaveBeenCalledExactlyOnceWith("org-1", session.id, {
				text, model: claudeModel, expectedAgentSwitch: { harness: "claude-code", transitionId: transition.id },
			}, { idempotencyKey: "quoted", quotesOthers: true });
			expect(commandRuns.current?.sendToAgent).toBeUndefined();
		});

		it.each([true, false])("releases the bot question only once a switching reply is admitted (accepted=%s)", async (accepted) => {
			const { ChatWorkspace } = await vi.importActual<typeof import("./ChatWorkspace")>("./ChatWorkspace");
			const { BubbleReplies } = await import("./ChatTimelineItems");
			cloudMocks.chatProps.mockImplementation((props: ChatWorkspaceProps) => <BubbleReplies.Provider value><ChatWorkspace {...props} /></BubbleReplies.Provider>);
			const admission = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			onTestFinished(() => {
				admission.resolve();
				finish.resolve();
				cloudMocks.chatProps.mockReset();
			});
			cloudMocks.resolveChatInput.mockReset().mockResolvedValue({});
			cloudMocks.startInterfaceTransition.mockImplementation(async () => {
				await admission.promise;
				if (!accepted) throw new Error("Switch refused");
				cloudMocks.getSession.mockResolvedValue({ session: { interfaceMode: "chat", harness: "claude-code" } });
				cloudMocks.getInterfaceTransition.mockResolvedValueOnce({ transition: { ...transition, phase: "draining" } }).mockImplementation(async () => {
					await finish.promise;
					return { transition: { ...transition, phase: "completed" } };
				});
				return { transition: { ...transition, phase: "draining" } };
			});
			const schema = { type: "object", properties: { question_0: { type: "string", title: "Repo", oneOf: [{ const: "api", title: "API" }, { const: "web", title: "Web" }] } } };
			const events = [...steerEvents().queued.slice(0, 2), { sessionId: session.id, sequence: 3, type: "chat.input_requested", createdAt: session.updatedAt,
				payload: { turnId: "turn-run", requestId: "ask-repo", mode: "form", message: "Which repo?", schema } }];
			cloudMocks.listChatEvents.mockResolvedValue({ events, hasMore: false, nextAfter: 3 });
			render(<QueryClientProvider client={new QueryClient()}><TooltipProvider>
				<CloudSessionChatSurface session={{ ...cloudSession, kind: "orchestrator" }} />
			</TooltipProvider></QueryClientProvider>);
			const option = await screen.findByRole("radio", { name: /Web/ });
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => chat().agentSwitch.onPendingChange({ harness: "claude-code", model: claudeModel }));
			const field = screen.getByRole("combobox", { name: "Message the agent" });
			await typeInLexicalEditor(field, "Use docs");
			await userEvent.keyboard("{Enter}");
			await waitFor(() => expect(cloudMocks.startInterfaceTransition).toHaveBeenCalledOnce());
			expect(cloudMocks.resolveChatInput).not.toHaveBeenCalled();
			admission.resolve();
			if (!accepted) {
				await waitFor(() => expect(field).toHaveTextContent("Use docs"));
				expect(option).toBeEnabled();
				expect(cloudMocks.resolveChatInput).not.toHaveBeenCalled();
				expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
				return;
			}
			await waitFor(() => expect(cloudMocks.resolveChatInput).toHaveBeenCalledExactlyOnceWith("org-1", session.id, "ask-repo", { action: "cancel" }));
			await waitFor(() => expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce());
			finish.resolve();
			await waitFor(() => expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce());
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({ text: "Use docs", expectedAgentSwitch: { transitionId: transition.id, harness: "claude-code" } });
			expect(cloudMocks.resolveChatInput).toHaveBeenCalledOnce();
		});

		it.each([
			["plain", "completed"],
			["quote", "completed"],
			["annotation", "cancelled"],
			["reply", "failed"],
		])("keeps Stop and the next draft available while the switch drains (%s, %s)", async (context, phase) => {
			const { ChatWorkspace } = await vi.importActual<typeof import("./ChatWorkspace")>("./ChatWorkspace");
			cloudMocks.chatProps.mockImplementation((props: ChatWorkspaceProps) => <ChatWorkspace {...props} />);
			cloudMocks.cancelTurn.mockReset().mockResolvedValue({});
			const events = steerEvents().queued.slice(0, 3);
			cloudMocks.listChatEvents.mockResolvedValue({ events, hasMore: false, nextAfter: 3 });
			const finish = Promise.withResolvers<void>();
			let draining = false;
			cloudMocks.getInterfaceTransition.mockImplementation(async () => {
				if (!cloudMocks.startInterfaceTransition.mock.calls.length) return { supported: true, targetMode: "tui" };
				if (draining) {
					await finish.promise;
					return { transition: { ...transition, phase } };
				}
				draining = true;
				return { transition: { ...transition, phase: "draining" } };
			});
			onTestFinished(() => {
				finish.resolve();
				cloudMocks.chatProps.mockReset();
			});
			stageSwitchContext(context);
			const client = new QueryClient();
			const mount = () => render(<QueryClientProvider client={client}><TooltipProvider>
				<CloudSessionChatSurface session={cloudSession} />
			</TooltipProvider></QueryClientProvider>);
			const view = mount();
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => chat().agentSwitch.onPendingChange({ harness: "claude-code", model: claudeModel }));
			const field = () => screen.getByRole("combobox", { name: "Message the agent" });
			const stop = () => screen.getByRole("button", { name: "Stop turn" });
			await typeInLexicalEditor(field(), "look");
			await userEvent.keyboard("{Enter}");
			await waitFor(() => expect(draining).toBe(true));
			expect(field()).toHaveAttribute("contenteditable", "true");
			expect(field().textContent).toBe("");
			expect(stop()).toBeEnabled();
			if (context === "quote") {
				view.unmount();
				mount();
				await waitFor(() => expect(stop()).toBeEnabled());
				expect(field()).toHaveAttribute("contenteditable", "true");
			}
			if (context !== "annotation") {
				await typeInLexicalEditor(field(), "later");
				await userEvent.keyboard("{Enter}");
				expect(field()).toHaveTextContent("later");
			}
			await userEvent.click(stop());
			await waitFor(() => expect(cloudMocks.cancelTurn).toHaveBeenCalledExactlyOnceWith("org-1", session.id, "turn-run"));
			expect(cloudMocks.startInterfaceTransition).toHaveBeenCalledOnce();
			await waitFor(() => expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce());
			if (context === "reply") {
				const clientMessageId = cloudMocks.sendSessionMessage.mock.lastCall?.[3].idempotencyKey;
				const held = { type: "chat.user_message", sessionId: session.id, createdAt: session.updatedAt, sequence: 4,
					payload: { authorUserId: "user-1", clientMessageId, text: "look", transitionId: transition.id, turnId: "held", targetHarness: "claude-code" } };
				cloudMocks.listChatEvents.mockResolvedValue({ events: [...events, held, { ...held, type: "chat.turn_aborted", sequence: 5,
					payload: { turnId: "held", attempt: 0, transitionId: transition.id, error: "Switch failed" } }], hasMore: false, nextAfter: 5 });
				await act(async () => { await client.invalidateQueries({ queryKey: ["cloud-chat-events"] }); });
				await waitFor(() => expect(chat().snapshot.turns).toContainEqual(expect.objectContaining({ id: "held", notRun: true })));
			}
			finish.resolve();
			const draft = () => readChatSessionDraft(session.id);
			await waitFor(() => expect(draft().composer.delivery).toBeUndefined(), { timeout: 3000 });
			if (phase === "completed") {
				expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce();
				expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({
					text: context === "plain" ? "look" : expect.stringContaining("use the cache"),
					expectedAgentSwitch: { transitionId: transition.id, harness: "claude-code" },
				});
			} else {
				expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce();
				expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2].expectedAgentSwitch).toEqual({ transitionId: transition.id, harness: "claude-code" });
			}
			if (context === "annotation") {
				expect(field()).toHaveTextContent("look");
				expect(draft().composer.fileReferences?.[0].path).toBe("cache.ts");
			} else {
				expect(field()).toHaveTextContent("later");
				expect(draft().composer.text).toBe("later");
				expect(draft().composer.excerpts ?? []).toHaveLength(0);
				if (context === "reply") {
					expect(await screen.findByTestId("unsent-message-strip")).toHaveTextContent("use the cache");
					expect(draft().unsent?.draft?.text).toBe("look");
					expect(draft().unsent?.excerpts?.[0].text).toBe("use the cache");
					view.unmount();
					mount();
					const strip = within(await screen.findByTestId("unsent-message-strip"));
					expect(strip.queryByRole("button", { name: "Retry" })).toBeNull();
					const edit = strip.getByRole("button", { name: "Edit message" });
					expect(edit).toBeDisabled();
					expect(field()).toHaveTextContent("later");
					for (const _ of "later") await deleteBackwardInLexicalEditor(field());
					await waitFor(() => expect(edit).toBeEnabled());
					await userEvent.click(edit);
					await waitFor(() => expect(field()).toHaveTextContent("look"));
					expect(draft().composer.excerpts?.[0].text).toBe("use the cache");
					expect(draft().unsent).toBeUndefined();
					expect(cloudMocks.startInterfaceTransition).toHaveBeenCalledOnce();
					expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce();
				}
			}
		});

		it.each([true, false])("keeps one marker above the optimistic message with the switch event loaded=%s", async (loaded) => {
			cloudSetup.features = ["mentions", "mentions.orchestrators"];
			const client = new QueryClient();
			const surface = <QueryClientProvider client={client}><CloudSessionChatSurface session={cloudSession} /></QueryClientProvider>;
			const view = render(surface);
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			const pick = { harness: "claude-code", model: claudeModel, effort: "high" };
			act(() => chat().agentSwitch.onPendingChange(pick));
			const pending = chat();
			const text = "@Helper continue";
			const mentions = [{ kind: "bot", id: "project-2", name: "Helper" }];
			act(() => pending.onPrepareSend("switch", { text, files: [], mentions }));
			const rows = () => chat().snapshot.items.map((item: { kind: string; status: string }) => item.kind === "message" ? item.kind : item.status);
			await waitFor(() => expect(rows()).toEqual(["running", "message"]));
			expect(chat().snapshot.items[1].mentions).toEqual([{ kind: "orchestrator", id: "project-2", name: "Helper" }]);
			cloudMocks.sendSessionMessage.mockResolvedValueOnce({ event: { sequence: 4, type: "chat.user_message", payload: { text, turnId: "late" } } });
			const started = Promise.withResolvers<{ transition: typeof transition }>();
			cloudMocks.startInterfaceTransition.mockReturnValueOnce(started.promise);
			let delivered: Promise<unknown>;
			act(() => { delivered = pending.onSend(text, undefined, "switch", undefined, undefined, undefined, mentions); });
			await waitFor(() => expect(cloudMocks.startInterfaceTransition).toHaveBeenCalled());
			const event = { type: "chat.agent_switched", sessionId: session.id, createdAt: session.updatedAt, sequence: 1, payload: { ...transition, transitionId: transition.id } };
			const history = loaded ? [event] : [];
			cloudMocks.listChatEvents.mockResolvedValue({ events: history, hasMore: false, nextAfter: history.length });
			act(() => client.setQueryData(["cloud-chat-events", "org-1", session.id], history));
			view.unmount();
			render(surface);
			await waitFor(() => expect(chat().agentSwitch.pending).toEqual(pick));
			expect(rows()).toEqual(["running", "message"]);
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
			cloudMocks.getSession.mockResolvedValue({ session: { harness: "claude-code" } });
			await act(async () => { started.resolve({ transition }); await delivered; });
			await waitFor(() => expect(rows()).toEqual(["completed", "message"]));
			expect(cloudMocks.sendSessionMessage).toHaveBeenCalledTimes(1);
			expect(cloudMocks.sendSessionMessage.mock.calls[0][2]).toMatchObject({
				mentions: [{ kind: "orchestrator", projectId: "project-2" }],
				expectedAgentSwitch: { transitionId: transition.id, harness: pick.harness },
			});
			const slowRead = Promise.withResolvers<{ session: { harness: string } }>();
			const check = vi.fn(() => slowRead.promise);
			cloudMocks.getSession.mockImplementation(check);
			const returned = { ...event, sequence: 3, payload: { transitionId: "another", sourceHarness: "claude-code", targetHarness: "codex" } };
			const eventsKey = ["cloud-chat-events", "org-1", session.id];
			act(() => client.setQueryData(eventsKey, [...history, returned]));
			if (!loaded) {
				await waitFor(() => expect(check).toHaveBeenCalledOnce());
				act(() => client.setQueryData(eventsKey, [...history, returned], { updatedAt: Date.now() + 1 }));
				await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
				expect(check).toHaveBeenCalledOnce();
				expect(chat().nextMessageBlockedReason).toBeTruthy();
			}
			await act(async () => { slowRead.resolve({ session: { harness: "codex" } }); });
			await waitFor(() => expect(chat().nextMessageBlockedReason).toBeUndefined());
			expect(chat().agentSwitch.pending).toBeUndefined();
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
			expect(request).toMatchObject({ model: "claude-opus-4-5", reasoningEffort: "high" });
			await waitFor(() => expect(chat().agentSwitch.pending).toMatchObject({ harness: "claude-code", model: "claude-opus-4-5", effort: "high" }));
		});

		it("sends a follow-up on the target default while the owner's old shared model is being refreshed", async () => {
			cloudLive.current = { ...cloudLive.current!, chatSettings: { model: codexModel, reasoningEffort: "high" } };
			cloudMocks.setSessionChatSettings.mockReset().mockResolvedValue({});
			const client = new QueryClient();
			const surface = (provider: WorkspaceSession["provider"]) => <QueryClientProvider client={client}>
				<CloudSessionChatSurface session={{ ...cloudSession, provider, cloud: { ...cloudSession.cloud, permissionMode: "trusted" } }} />
			</QueryClientProvider>;
			const view = render(surface("codex"));
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => chat().agentSwitch.onPendingChange({ harness: "claude-code" }));
			await act(async () => { await chat().onSend("Switch", [], "switch"); });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2].expectedAgentSwitch).toEqual({ harness: "claude-code", transitionId: transition.id });
			cloudMocks.listChatModels.mockResolvedValue({ models: [{ id: claudeModel, displayName: "Opus", default: true }] });
			view.rerender(surface("claude-code"));
			await waitFor(() => expect(chat().models.some((model: ChatModel) => model.id === claudeModel)).toBe(true));
			expect(chat().snapshot.settings.model).not.toBe(codexModel);
			expect(chat().nextMessageBlockedReason).toBeUndefined();
			const sent = chat().onSend("Again", [], "again");
			await waitFor(() => expect(chat().busy).toBe(true));
			cloudLive.current = { ...cloudLive.current!, chatSettings: {} };
			view.rerender(surface("claude-code"));
			await act(async () => { await sent; });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toEqual({ text: "Again", mode: "trusted" });
			expect(cloudMocks.setSessionChatSettings.mock.calls.map((call) => call[2].model)).not.toContain(codexModel);
		});

		it.each(["trusted", "standard"] as const)("honors the target approval pick on the first and next turn in a %s session", async (permissionMode) => {
			const key = `cloud-chat-settings:org-1:${session.id}:claude-code`;
			localStorage.setItem(key, JSON.stringify({ approvalModeChosen: true, approvalMode: "auto" }));
			const surface = (provider: WorkspaceSession["provider"]) => <QueryClientProvider client={new QueryClient()}>
				<CloudSessionChatSurface session={{ ...cloudSession, provider, cloud: { ...cloudSession.cloud, permissionMode } }} />
			</QueryClientProvider>;
			const view = render(surface("codex"));
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => chat().agentSwitch.onPendingChange({ harness: "claude-code", model: claudeModel, approvalMode: "default" }));
			expect(chat().agentSwitch.pendingPermissionModes).toContain("default");
			await act(async () => { await chat().onSend("Switch"); });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({
				mode: permissionMode, approvalMode: "default", expectedAgentSwitch: { transitionId: transition.id, harness: "claude-code" },
			});
			view.unmount();
			render(surface("claude-code"));
			await waitFor(() => expect(chat().snapshot.settings.approvalMode).toBe("default"));
			await act(async () => { await chat().onSend("Again"); });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({ text: "Again", approvalMode: "default" });
		});

		it("shows and sends a supported step down for a remembered target mode without pinning it", async () => {
			const { ChatWorkspace } = await vi.importActual<typeof import("./ChatWorkspace")>("./ChatWorkspace");
			cloudMocks.chatProps.mockImplementation((props: ChatWorkspaceProps) => <ChatWorkspace {...props} />);
			onTestFinished(() => { cloudMocks.chatProps.mockReset(); });
			const client = new QueryClient();
			const harness = "claude-code";
			const model = "claude-haiku-4-5";
			const key = `cloud-chat-approval:org-1:${session.workspaceId}:${harness}`;
			localStorage.setItem(key, JSON.stringify({ approvalMode: "auto" }));
			render(<QueryClientProvider client={client}><TooltipProvider>
				<CloudSessionChatSurface session={{ ...cloudSession, cloud: { ...cloudSession.cloud, permissionMode: "trusted" } }} />
			</TooltipProvider></QueryClientProvider>);
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => chat().agentSwitch.onPendingChange({ harness, model }));
			const policy = () => screen.getByRole("button", { name: "Approval policy for Claude Code" });
			expect(policy()).toHaveTextContent("Auto-approve");
			act(() => { client.setQueryData(["cloud-agent-models", cloudSetup.baseUrl, "user-1", "org-1", harness, "", ""], {
				models: [{ id: model, approvalModes: ["default", "accept-edits", "bypass-permissions"] }, { id: claudeModel }],
			}); });
			await waitFor(() => expect(policy()).toHaveTextContent("Accept edits"));
			expect(chat().nextMessageBlockedReason).toBeUndefined();
			act(() => chat().agentSwitch.onPendingChange({ ...chat().agentSwitch.pending, model: claudeModel }));
			expect(policy()).toHaveTextContent("Auto-approve");
			act(() => chat().agentSwitch.onPendingChange({ ...chat().agentSwitch.pending, model }));
			await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Switch");
			await userEvent.keyboard("{Enter}");
			await waitFor(() => expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce());
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({
				model, mode: "trusted", approvalMode: "accept-edits", expectedAgentSwitch: { transitionId: transition.id, harness },
			});
			expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ approvalMode: "auto" });
			expect(JSON.parse(localStorage.getItem(`cloud-chat-settings:org-1:${session.id}:${harness}`)!)).not.toHaveProperty("approvalMode");
		});

		it.each(["explicit", "saved"])("blocks a more permissive fallback when the refreshed target cannot run the %s mode", async (source) => {
			if (source === "saved") localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:claude-code`, JSON.stringify({ approvalModeChosen: true, approvalMode: "default" }));
			const client = new QueryClient();
			render(<QueryClientProvider client={client}><CloudSessionChatSurface session={{ ...cloudSession, cloud: { ...cloudSession.cloud, permissionMode: "trusted" } }} /></QueryClientProvider>);
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => chat().agentSwitch.onPendingChange({ harness: "claude-code", model: claudeModel, approvalMode: source === "explicit" ? "default" : undefined }));
			expect(chat().agentSwitch.pendingPermissionModes).toContain("default");
			act(() => { client.setQueryData(["cloud-agent-models", cloudSetup.baseUrl, "user-1", "org-1", "claude-code", "", ""], {
				models: [{ id: claudeModel, approvalModes: ["auto"] }],
			}); });
			await waitFor(() => expect(chat().agentSwitch.pendingPermissionModes).toEqual(["auto"]));
			composerFor(chat());
			expect(screen.queryByRole("button", { name: /It will start in/ })).toBeNull();
			expect(screen.getByRole("button", { name: /Claude Code can't run in this mode/ })).toHaveTextContent("Use agent permissions");
			expect(chat().nextMessageBlockedReason).toBeTruthy();
			await expect(chat().onSend("Continue")).rejects.toMatchObject({ code: "AGENT_SWITCH_FAILED" });
			expect(cloudMocks.startInterfaceTransition).not.toHaveBeenCalled();
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
		});

		it("refuses a target approval pick outside the target agent's ceiling", async () => {
			const source = { ...cloudSession, provider: "claude-code" as const, cloud: { ...cloudSession.cloud, permissionMode: "standard" as const } };
			render(<QueryClientProvider client={new QueryClient()}><CloudSessionChatSurface session={source} /></QueryClientProvider>);
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => chat().agentSwitch.onPendingChange({ harness: "codex", model: codexModel, approvalMode: "default" }));
			expect(chat().agentSwitch.pendingPermissionModes).not.toContain("default");
			await expect(chat().onSend("Continue")).rejects.toMatchObject({ code: "AGENT_SWITCH_FAILED" });
			expect(cloudMocks.startInterfaceTransition).not.toHaveBeenCalled();
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
		});

		it("keeps the switch's model and effort as the new agent's choice, so its next message sends them", async () => {
			localStorage.setItem(`cloud-chat-approval:org-1:${session.workspaceId}:claude-code`, JSON.stringify({ approvalMode: "default" }));
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
			const surface = (provider: WorkspaceSession["provider"]) => <QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...cloudSession, provider, cloud: { ...cloudSession.cloud, permissionMode: "trusted" } }} /></QueryClientProvider>;
			const view = render(surface("codex"));
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.agents.length).toBeGreaterThan(1));
			act(() => cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.onPendingChange({ harness: "claude-code", model: "sonnet", effort: "low" }));
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.pending).toMatchObject({ harness: "claude-code" }));
			await act(async () => { await cloudMocks.chatProps.mock.lastCall?.[0].onSend("now with Claude", undefined, "switch-3"); });
			expect(cloudMocks.startInterfaceTransition).toHaveBeenCalledWith("org-1", session.id,
				expect.objectContaining({ targetHarness: "claude-code", model: "sonnet", reasoningEffort: "low" }));
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({ approvalMode: "default" });
			// The switch committed: the session now runs Claude Code, on the model and effort it was switched with.
			view.rerender(surface("claude-code"));
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings).toMatchObject({ model: "sonnet", reasoningEffort: "low", approvalMode: "default" }));
			await act(async () => { await cloudMocks.chatProps.mock.lastCall?.[0].onSend("and again", undefined, "after-switch"); });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({ text: "and again", approvalMode: "default", model: "sonnet", reasoningEffort: "low" });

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

	describe("resuming a turn held at a usage limit", () => {
		const hold = { turnId: "turn-1", resetsAt: "2026-12-27T10:00:00Z", autoResume: true };
		const held = (provider: WorkspaceSession["provider"], agentUsageLimit: object | undefined = hold) =>
			({ ...session, provider, cloud: { orgId: "org-1", createdByUserId: "user-1", agentUsageLimit } }) as WorkspaceSession;
		const transition = {
			id: "transition-1", sessionId: session.id, sourceMode: "chat", targetMode: "chat", policy: "drain", phase: "requested",
			sourceHarness: "claude-code", targetHarness: "codex", createdAt: session.updatedAt, updatedAt: session.updatedAt,
		};
		const chat = () => cloudMocks.chatProps.mock.lastCall?.[0];

		beforeEach(() => {
			cloudSetup.agentSwitchHarnesses = ["claude-code", "codex"];
			cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [
				{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { turnId: "turn-1", text: "Plan the trip", model: "claude-fable-5-2" }, createdAt: session.updatedAt },
				{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
				{ sessionId: session.id, sequence: 3, type: "chat.turn_aborted", payload: { turnId: "turn-1", reason: "usage_limit", error: "You've reached your Fable limit" }, createdAt: session.updatedAt },
			], hasMore: false, nextAfter: 3 });
			cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [
				{ id: "claude-fable-5-2", displayName: "Fable 5.2" }, { id: "claude-opus-5-6", displayName: "Opus 5.6" },
			] });
			cloudMocks.listUserProviderConnections.mockReset().mockResolvedValue({ providerConnections: [
				{ provider: "claude-code", label: "default", validationState: "valid" },
				{ provider: "codex", label: "default", validationState: "valid" },
			] });
			cloudMocks.getSession.mockReset().mockImplementation(async () => ({ session: { interfaceMode: "chat", harness: cloudMocks.startInterfaceTransition.mock.calls.length ? "codex" : "claude-code" } }));
			cloudMocks.getInterfaceTransition.mockReset().mockResolvedValue({ supported: true, targetMode: "tui" });
			cloudMocks.startInterfaceTransition.mockReset().mockResolvedValue({ transition });
			cloudMocks.sendSessionMessage.mockReset().mockResolvedValue({ event: {} });
			cloudMocks.resumeSessionAgentUsageLimit.mockReset().mockResolvedValue({});
			cloudMocks.setSessionChatSettings.mockReset().mockResolvedValue({});
			cloudMocks.chatProps.mockClear();
		});

		async function renderHeld() {
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
			const view = render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={held("claude-code")} /></QueryClientProvider>);
			await waitFor(() => expect(chat().agentSwitch.agents.length).toBeGreaterThan(1));
			return { ...view, show: (next: WorkspaceSession) => view.rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={next} /></QueryClientProvider>) };
		}

		it("switches to the picked agent, then runs the held turn there once", async () => {
			await renderHeld();
			expect(chat().retryControl.resumeOn).toBeUndefined();
			act(() => chat().agentSwitch.onPendingChange({ harness: "codex", model: "gpt-6.3-astra" }));
			await waitFor(() => expect(chat().retryControl.resumeOn).toBe("Codex"));
			await act(async () => { await chat().retryControl.resumeOnPick("turn-1"); });
			expect(cloudMocks.startInterfaceTransition).toHaveBeenCalledExactlyOnceWith("org-1", session.id,
				{ targetMode: "chat", policy: "drain", targetHarness: "codex", model: "gpt-6.3-astra" });
			expect(cloudMocks.resumeSessionAgentUsageLimit).toHaveBeenCalledExactlyOnceWith("org-1", session.id, "turn-1");
			expect(cloudMocks.startInterfaceTransition.mock.invocationCallOrder[0]).toBeLessThan(cloudMocks.resumeSessionAgentUsageLimit.mock.invocationCallOrder[0]);
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
		});

		it("drops a picked agent when another session opens, so its next message stays on its own agent", async () => {
			const view = await renderHeld();
			act(() => chat().agentSwitch.onPendingChange({ harness: "codex" }));
			await waitFor(() => expect(chat().agentSwitch.pending?.harness).toBe("codex"));
			view.show({ ...held("claude-code", undefined), id: "session-other" } as WorkspaceSession);
			await waitFor(() => expect(chat().session.id).toBe("session-other"));
			expect(chat().agentSwitch.pending).toBeUndefined();
			view.show(held("claude-code"));
			await waitFor(() => expect(chat().session.id).toBe(session.id));
			expect(chat().agentSwitch.pending).toBeUndefined();
		});

		it("waits for the switch to finish before it resumes", async () => {
			cloudMocks.getInterfaceTransition.mockResolvedValue({ supported: true, targetMode: "chat", transition: { ...transition, phase: "draining" } });
			await renderHeld();
			act(() => chat().agentSwitch.onPendingChange({ harness: "codex" }));
			await waitFor(() => expect(chat().retryControl.resumeOn).toBe("Codex"));
			let resumed: Promise<unknown> | undefined;
			act(() => { resumed = chat().retryControl.resumeOnPick("turn-1"); });
			await waitFor(() => expect(cloudMocks.startInterfaceTransition).toHaveBeenCalled());
			await waitFor(() => expect(chat().retryControl.pending).toBe(true));
			expect(chat().retryControl.resumeOn).toBe("Codex");
			expect(cloudMocks.resumeSessionAgentUsageLimit).not.toHaveBeenCalled();
			cloudMocks.getInterfaceTransition.mockResolvedValue({ supported: true, targetMode: "tui" });
			await act(async () => { await resumed; });
			expect(cloudMocks.resumeSessionAgentUsageLimit).toHaveBeenCalledExactlyOnceWith("org-1", session.id, "turn-1");
		});

		it("says why a refused switch did not resume, and leaves the held turn", async () => {
			cloudMocks.startInterfaceTransition.mockReset().mockRejectedValue(
				new CloudCpError("The session's owner has no valid codex login.", { status: 409, code: "AGENT_LOGIN_REQUIRED" }));
			await renderHeld();
			act(() => chat().agentSwitch.onPendingChange({ harness: "codex" }));
			await waitFor(() => expect(chat().retryControl.resumeOn).toBe("Codex"));
			await act(async () => { await chat().retryControl.resumeOnPick("turn-1").catch(() => undefined); });
			await waitFor(() => expect(chat().retryControl.error).toBe("The session's owner has no valid codex login."));
			expect(cloudMocks.resumeSessionAgentUsageLimit).not.toHaveBeenCalled();
		});

		it("does not resume on the old agent when the switch fails after it started", async () => {
			cloudMocks.getInterfaceTransition.mockResolvedValue({ supported: true, targetMode: "tui", transition: { ...transition, phase: "failed", errorDetail: "The new agent could not start." } });
			cloudMocks.getSession.mockResolvedValue({ session: { interfaceMode: "chat", harness: "claude-code" } });
			await renderHeld();
			act(() => chat().agentSwitch.onPendingChange({ harness: "codex" }));
			await waitFor(() => expect(chat().retryControl.resumeOn).toBe("Codex"));
			await act(async () => { await chat().retryControl.resumeOnPick("turn-1").catch(() => undefined); });
			await waitFor(() => expect(chat().retryControl.error).toBe("The new agent could not start."));
			expect(cloudMocks.resumeSessionAgentUsageLimit).not.toHaveBeenCalled();
		});

		it("offers Resume on another model of the same agent, once that pick is saved", async () => {
			let saved: (() => void) | undefined;
			cloudLive.current = {
				type: "session.live", viewers: [], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false, you: "user-1",
				chatSettings: { model: "claude-fable-5-2" }, canConfigure: true,
			};
			cloudMocks.setSessionChatSettings.mockReset().mockResolvedValue({}).mockImplementationOnce(() => new Promise<object>((resolve) => { saved = () => resolve({}); }));
			await renderHeld();
			await waitFor(() => expect(chat().models.length).toBeGreaterThan(1));
			act(() => chat().onChooseSettings({ ...chat().snapshot.settings, model: "claude-opus-5-6" }));
			await waitFor(() => expect(chat().retryControl.resumeOn).toBe("Opus 5.6"));
			let resumed: Promise<unknown> | undefined;
			act(() => { resumed = chat().retryControl.resumeOnPick("turn-1"); });
			await act(async () => { await Promise.resolve(); });
			expect(cloudMocks.resumeSessionAgentUsageLimit).not.toHaveBeenCalled();
			await act(async () => { saved?.(); await resumed; });
			expect(cloudMocks.startInterfaceTransition).not.toHaveBeenCalled();
			expect(cloudMocks.resumeSessionAgentUsageLimit).toHaveBeenCalledExactlyOnceWith("org-1", session.id, "turn-1");
		});

		it("saves the picked model again when its first save failed, and says why when it still does", async () => {
			cloudLive.current = {
				type: "session.live", viewers: [], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false, you: "user-1",
				chatSettings: { model: "claude-fable-5-2" }, canConfigure: true,
			};
			cloudMocks.setSessionChatSettings.mockReset().mockRejectedValue(new Error("Settings were not saved."));
			await renderHeld();
			await waitFor(() => expect(chat().models.length).toBeGreaterThan(1));
			act(() => chat().onChooseSettings({ ...chat().snapshot.settings, model: "claude-opus-5-6" }));
			await waitFor(() => expect(chat().retryControl.resumeOn).toBe("Opus 5.6"));
			await act(async () => { await chat().retryControl.resumeOnPick("turn-1").catch(() => undefined); });
			await waitFor(() => expect(chat().retryControl.error).toBe("Settings were not saved."));
			expect(cloudMocks.resumeSessionAgentUsageLimit).not.toHaveBeenCalled();
			cloudMocks.setSessionChatSettings.mockReset().mockResolvedValue({});
			await act(async () => { await chat().retryControl.resumeOnPick("turn-1"); });
			expect(cloudMocks.setSessionChatSettings).toHaveBeenCalledExactlyOnceWith("org-1", session.id, expect.objectContaining({ model: "claude-opus-5-6" }));
			expect(cloudMocks.resumeSessionAgentUsageLimit).toHaveBeenCalledExactlyOnceWith("org-1", session.id, "turn-1");
		});

		it("offers Resume on a picked model when the held turn's own model is not known", async () => {
			cloudLive.current = {
				type: "session.live", viewers: [], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false, you: "user-1",
				chatSettings: {}, canConfigure: true,
			};
			const { events } = await cloudMocks.listChatEvents();
			cloudMocks.listChatEvents.mockResolvedValue({ events: [{ ...events[0], payload: { turnId: "turn-1", text: "Plan the trip" } }, ...events.slice(1)], hasMore: false, nextAfter: 3 });
			await renderHeld();
			await waitFor(() => expect(chat().models.length).toBeGreaterThan(1));
			expect(chat().retryControl.resumeOn).toBeUndefined();
			act(() => chat().onChooseSettings({ ...chat().snapshot.settings, model: "claude-opus-5-6" }));
			await waitFor(() => expect(chat().retryControl.resumeOn).toBe("Opus 5.6"));
		});

		it("does not resume on the model picked before when picking the held turn's own model again was not saved", async () => {
			cloudLive.current = {
				type: "session.live", viewers: [], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false, you: "user-1",
				chatSettings: { model: "claude-fable-5-2" }, canConfigure: true,
			};
			await renderHeld();
			await waitFor(() => expect(chat().models.length).toBeGreaterThan(1));
			act(() => chat().onChooseSettings({ ...chat().snapshot.settings, model: "claude-opus-5-6" }));
			await waitFor(() => expect(chat().retryControl.resumeOn).toBe("Opus 5.6"));
			cloudMocks.setSessionChatSettings.mockReset().mockRejectedValue(new Error("Settings were not saved."));
			act(() => chat().onChooseSettings({ ...chat().snapshot.settings, model: "claude-fable-5-2" }));
			await waitFor(() => expect(chat().retryControl.resumeOn).toBeUndefined());
			await act(async () => { await chat().retryControl.resumeOnPick("turn-1").catch(() => undefined); });
			await waitFor(() => expect(chat().retryControl.error).toBe("Settings were not saved."));
			expect(cloudMocks.resumeSessionAgentUsageLimit).not.toHaveBeenCalled();
		});

		it("does not take a queued message's model for a pick", async () => {
			cloudLive.current = {
				type: "session.live", viewers: [], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false, you: "user-1",
				chatSettings: {}, canConfigure: true,
			};
			const { events } = await cloudMocks.listChatEvents();
			cloudMocks.listChatEvents.mockResolvedValue({ events: [...events,
				{ sessionId: session.id, sequence: 4, type: "chat.user_message", payload: { turnId: "turn-2", text: "And a hotel", model: "claude-opus-5-6" }, createdAt: session.updatedAt },
			], hasMore: false, nextAfter: 4 });
			cloudMocks.listChatModels.mockReturnValue(new Promise(() => {}));
			await renderHeld();
			await waitFor(() => expect(chat().snapshot.settings.model).toBe("claude-opus-5-6"));
			expect(chat().retryControl.resumeOn).toBeUndefined();
			await act(async () => { await chat().retryControl.resumeOnPick("turn-1"); });
			expect(cloudMocks.setSessionChatSettings).not.toHaveBeenCalled();
			expect(cloudMocks.resumeSessionAgentUsageLimit).toHaveBeenCalledExactlyOnceWith("org-1", session.id, "turn-1");
		});

		it("keeps a pending Resume to the held turn it is for", async () => {
			cloudMocks.getInterfaceTransition.mockResolvedValue({ supported: true, targetMode: "chat", transition: { ...transition, phase: "draining" } });
			const view = await renderHeld();
			act(() => chat().agentSwitch.onPendingChange({ harness: "codex" }));
			await waitFor(() => expect(chat().retryControl.resumeOn).toBe("Codex"));
			let resumed: Promise<unknown> | undefined;
			act(() => { resumed = chat().retryControl.resumeOnPick("turn-1"); });
			await waitFor(() => expect(chat().retryControl.pending).toBe(true));
			view.show({ ...held("claude-code", { ...hold, turnId: "turn-9" }), id: "session-9" });
			await waitFor(() => expect(chat().retryControl.pending).toBe(false));
			expect(chat().retryControl.resumeOn).toBeUndefined();
			cloudMocks.getInterfaceTransition.mockResolvedValue({ supported: true, targetMode: "tui" });
			await act(async () => { await resumed; });
			expect(cloudMocks.resumeSessionAgentUsageLimit).toHaveBeenCalledExactlyOnceWith("org-1", session.id, "turn-1");
		});

		it("ends the wait when the switch needs a restart to finish", async () => {
			cloudMocks.getInterfaceTransition.mockResolvedValue({ supported: true, targetMode: "chat", transition: {
				...transition, phase: "activating", errorCode: "TARGET_STOP_UNCONFIRMED", errorDetail: "The new agent did not confirm that it stopped.",
			} });
			await renderHeld();
			act(() => chat().agentSwitch.onPendingChange({ harness: "codex" }));
			await waitFor(() => expect(chat().retryControl.resumeOn).toBe("Codex"));
			await act(async () => { await chat().retryControl.resumeOnPick("turn-1").catch(() => undefined); });
			await waitFor(() => expect(chat().retryControl.error).toBe("The new agent did not confirm that it stopped."));
			expect(cloudMocks.resumeSessionAgentUsageLimit).not.toHaveBeenCalled();
		});

		it("gives up on the switch when the session cannot be read", async () => {
			await renderHeld();
			act(() => chat().agentSwitch.onPendingChange({ harness: "codex" }));
			await waitFor(() => expect(chat().retryControl.resumeOn).toBe("Codex"));
			cloudMocks.getSession.mockRejectedValue(new Error("The session could not be read."));
			vi.useFakeTimers();
			onTestFinished(() => { vi.useRealTimers(); });
			let failure: unknown;
			await act(async () => {
				void chat().retryControl.resumeOnPick("turn-1").catch((error: unknown) => { failure = error; });
				await vi.advanceTimersByTimeAsync(15_000);
			});
			expect(failure).toEqual(new Error("The session could not be read."));
			expect(cloudMocks.resumeSessionAgentUsageLimit).not.toHaveBeenCalled();
		});
	});

	it("lists the folder a bare @ has open, its folders included, so the menu can open them", async () => {
		const root = { path: "", truncated: false, entries: [
			{ name: "README.md", path: "README.md", type: "file", status: "unmodified", size: 5 },
			{ name: "src", path: "src", type: "dir" },
			{ name: "../docs", path: "../docs", type: "dir" },
		] };
		const src = { path: "src", truncated: false, entries: [
			{ name: "App.tsx", path: "src/App.tsx", type: "file", status: "unmodified", size: 9 },
			{ name: "lib", path: "src/lib", type: "dir" },
		] };
		serveCloudDaemon();
		daemonRequest.mockImplementation((_path, query) => ({ body: query.get("path") === "src" ? src : root }));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.listChatModels).toHaveBeenCalled());
		act(() => { cloudMocks.chatProps.mock.lastCall?.[0].onFileQuery(""); });
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].filePaths).toEqual(["README.md", "src/"]));
		act(() => { cloudMocks.chatProps.mock.lastCall?.[0].onFileQuery("", "src/"); });
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].filePaths).toEqual(["src/App.tsx", "src/lib/"]));
		expect(daemonRequest.mock.lastCall?.[0]).toBe(`/api/v1/sessions/${session.id}/workspace/tree`);
	});

	it("lists the session's agent's models from Cloud's list for the account, not this computer's", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps).toHaveBeenCalled());
		// The composer's agent and model picker reads each agent's list through
		// this organization's Cloud catalog (AgentSwitchPicker).
		expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch).toMatchObject({ cloudOrgId: "org-1", harnessView: "cloud" });
	});

	describe("@ files", () => {
		const result = (path: string) => ({ path, status: "unmodified", size: 1, binary: false, fileFingerprint: path });
		async function renderReady() {
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
			await waitFor(() => expect(cloudMocks.listChatModels).toHaveBeenCalled());
			return queryClient;
		}
		const typeFileQuery = (query: string) => act(() => { cloudMocks.chatProps.mock.lastCall?.[0].onFileQuery(query); });
		const offered = () => cloudMocks.chatProps.mock.lastCall?.[0].filePaths;
		beforeEach(() => {
			serveCloudDaemon();
			cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [], hasMore: false, nextAfter: 0, hasOlder: false, nextBefore: CLOUD_CHAT_NEWEST });
			cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		});

		it("searches the first repository once, then narrows its complete answer as the user types on", async () => {
			daemonRequest.mockReturnValue({ body: { query: "chat", truncated: false, results: [result("src/chat.ts"), result("src/ChatComposer.tsx"), result("docs/chatops.md"), result("../docs/chat.md")] } });
			await renderReady();
			typeFileQuery("chat");
			await waitFor(() => expect(offered()).toEqual(["src/chat.ts", "src/ChatComposer.tsx", "docs/chatops.md"]));
			expect(daemonRequest.mock.lastCall?.[0]).toBe(`/api/v1/sessions/${session.id}/workspace/search`);
			expect(String(daemonRequest.mock.lastCall?.[1])).toBe("query=chat&limit=100");
			typeFileQuery("chatc");
			await waitFor(() => expect(offered()).toEqual(["src/ChatComposer.tsx"]));
			typeFileQuery("ChatComp");
			await waitFor(() => expect(offered()).toEqual(["src/ChatComposer.tsx"]));
			expect(daemonRequest).toHaveBeenCalledTimes(1);
		});

		it("asks again when the earlier answer was cut short", async () => {
			daemonRequest
				.mockReturnValueOnce({ body: { query: "c", truncated: true, nextCursor: "MQ", results: [result("a/c.ts")] } })
				.mockReturnValueOnce({ body: { query: "ch", truncated: false, results: [result("src/chat.ts")] } });
			await renderReady();
			typeFileQuery("c");
			await waitFor(() => expect(offered()).toEqual(["a/c.ts"]));
			typeFileQuery("ch");
			await waitFor(() => expect(offered()).toEqual(["src/chat.ts"]));
		});

		it("narrows a chain of lists only while the worker's own answer is fresh", () => {
			const fetched = { paths: ["src/chat.ts", "src/ChatComposer.tsx"], truncated: false, query: "chat", complete: true, fetchedAt: 1_000 };
			const once = narrowComposerFiles(fetched, "chatc", 30_000, 20_000);
			expect(once).toEqual({ paths: ["src/ChatComposer.tsx"], truncated: false, query: "chatc", complete: true, fetchedAt: 1_000 });
			expect(narrowComposerFiles(once, "chatco", 30_000, 32_000)).toBeUndefined();
		});
	});

	describe("a worker still preparing its workspace", () => {
		const starting = () => new CloudCpError("The session's workspace is still starting.", { status: 503, code: WORKER_STARTING_CODE, retryAfterMs: 1_000 });
		beforeEach(() => {
			resetCloudWorkerStartingForTests();
			cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [], hasMore: false, nextAfter: 0, hasOlder: false, nextBefore: CLOUD_CHAT_NEWEST });
			cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		});

		it("is not asked for its models until it is ready, then is", async () => {
			noteCloudWorkerStarting("org-1", session.id, starting());
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
			await waitFor(() => expect(cloudMocks.listChatEvents).toHaveBeenCalled());
			expect(cloudMocks.listChatModels).not.toHaveBeenCalled();
			// Its Retry-After passed: the catalog is asked for.
			await waitFor(() => expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(1), { timeout: 3_000 });
		});

		it("is not asked for its files for @ until it is ready, and a still-starting answer is asked again rather than shown", async () => {
			const tree = { path: "", truncated: false, entries: [{ name: "README.md", path: "README.md", type: "file", status: "unmodified", size: 5 }] };
			serveCloudDaemon();
			daemonRequest.mockReturnValueOnce({ status: 503, headers: { "retry-after": "1" }, body: { code: WORKER_STARTING_CODE, message: "The session's workspace is still starting." } }).mockReturnValue({ body: tree });
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
			await waitFor(() => expect(cloudMocks.chatProps).toHaveBeenCalled());
			// A models read was answered, so the workspace is ready; then it says it is starting again.
			await waitFor(() => expect(cloudMocks.listChatModels).toHaveBeenCalled());
			act(() => { cloudMocks.chatProps.mock.lastCall?.[0].onFileQuery(""); });
			await waitFor(() => expect(daemonRequest).toHaveBeenCalledTimes(1));
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(daemonRequest).toHaveBeenCalledTimes(1);
			expect(queryClient.getQueryState(["cloud-composer-files", "org-1", session.id, ""])?.status).not.toBe("error");
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].filePaths).toEqual(["README.md"]), { timeout: 3_000 });
			expect(daemonRequest).toHaveBeenCalledTimes(2);
		});

		it("asks again after its Retry-After when it answers that it is still starting, instead of showing an error", async () => {
			cloudMocks.listChatModels.mockRejectedValueOnce(starting());
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
			await waitFor(() => expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(1));
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(1);
			await waitFor(() => expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(2), { timeout: 3_000 });
			await waitFor(() => expect(queryClient.getQueryState(["cloud-chat-models", "org-1", session.id, "codex", ""])?.status).toBe("success"));
		});
	});

	describe("the session's skills for /", () => {
		const cloudSession = { ...session, cloud: { orgId: "org-1" } };
		const skillProps = () => cloudMocks.chatProps.mock.lastCall?.[0] as { skills?: { name: string }[]; skillsLoading?: boolean; skillsFailed?: boolean; skillsError?: string };
		beforeEach(() => {
			resetCloudWorkerStartingForTests();
			cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [], hasMore: false, nextAfter: 0, hasOlder: false, nextBefore: CLOUD_CHAT_NEWEST });
			cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
			cloudMocks.chatProps.mockClear();
		});

		it("keeps saying the skills are loading while a busy worker is asked again", async () => {
			cloudMocks.listChatSkills.mockReset()
				.mockRejectedValueOnce(new CloudCpError("The worker did not complete the request in time.", { status: 504, code: "WORKER_TIMEOUT" }))
				.mockResolvedValue({ skills: [{ name: "review", description: "Review the diff", source: "repo" }] });
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={cloudSession} /></QueryClientProvider>);
			await waitFor(() => expect(cloudMocks.listChatSkills).toHaveBeenCalledTimes(1));
			await waitFor(() => expect(skillProps().skillsLoading).toBe(true));
			expect(skillProps().skillsFailed).toBe(false);
			await waitFor(() => expect(skillProps().skills).toContainEqual(expect.objectContaining({ name: "review" })), { timeout: 3_000 });
			expect(skillProps().skillsLoading).toBe(false);
			expect(skillProps().skillsFailed).toBe(false);
		});

		it("says why the skills failed, and drops the note once the worker is gone", async () => {
			cloudMocks.listChatSkills.mockReset().mockRejectedValue(
				new CloudCpError("The request violates a resource constraint.", { status: 422, code: "validation_error" }));
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const view = render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={cloudSession} /></QueryClientProvider>);
			await waitFor(() => expect(skillProps().skillsFailed).toBe(true), { timeout: 12_000 });
			expect(skillProps().skillsError).toBe("The request violates a resource constraint.");
			view.rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...cloudSession, runtimeConnected: false }} /></QueryClientProvider>);
			await waitFor(() => expect(skillProps().skillsFailed).toBe(false));
			expect(skillProps().skillsError).toBeUndefined();
		}, 20_000);
	});

	it("holds a chat it hasn't read yet as one with history, and reopens a closed chat from its cache", async () => {
		const events = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Why?", turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.assistant_delta", payload: { text: "Because of the cache.", turnId: "turn-1", itemId: "reply" }, createdAt: session.updatedAt },
		];
		let answer!: (page: { events: typeof events; hasMore: boolean; nextAfter: number; hasOlder: boolean; nextBefore: number }) => void;
		cloudMocks.listChatEvents.mockReset().mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.chatProps.mockClear();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const surface = <QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>;
		const view = render(surface);
		// Unread, the history is unknown rather than empty: no new-chat welcome.
		await waitFor(() => expect(cloudMocks.listChatEvents).toHaveBeenCalledTimes(1));
		expect(cloudMocks.chatProps.mock.lastCall?.[0].historyPending).toBe(true);
		// The whole chat fits the newest page: nothing older to read.
		await act(async () => answer({ events, hasMore: false, nextAfter: 2, hasOlder: false, nextBefore: 1 }));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items).toHaveLength(2));
		expect(cloudMocks.chatProps.mock.lastCall?.[0].historyPending).toBe(false);
		view.unmount();
		// Closed, the chat's events outlive React Query's 5 minute default.
		expect(queryClient.getQueryCache().find({ queryKey: ["cloud-chat-events", "org-1", session.id] })?.gcTime).toBe(CHAT_EVENTS_CACHE_MS);
		expect(CHAT_EVENTS_CACHE_MS).toBeGreaterThan(5 * 60_000);
		// Reopened, it shows the cached conversation from its first frame and reads only what is newer.
		cloudMocks.chatProps.mockClear();
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 2, hasOlder: false, nextBefore: CLOUD_CHAT_NEWEST });
		render(surface);
		expect(cloudMocks.chatProps.mock.calls[0]?.[0].snapshot.items).toHaveLength(2);
		expect(cloudMocks.chatProps.mock.calls[0]?.[0].historyPending).toBe(false);
		await waitFor(() => expect(cloudMocks.listChatEvents).toHaveBeenLastCalledWith("org-1", session.id, { after: 2, before: CLOUD_CHAT_NEWEST, limit: 500 }));
	});

	it("opens a new orchestrator still starting as a new chat, not one being restored", async () => {
		const starting = {
			...session, kind: "orchestrator", runtimeConnected: false,
			cloud: { orgId: "org-1", sandboxProvider: "freestyle", desiredState: "running", observedState: "provisioning" },
		} satisfies WorkspaceSession;
		cloudMocks.listChatEvents.mockReset().mockImplementation(() => new Promise(() => {}));
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.resumeSession.mockReset().mockResolvedValue({});
		const firstFrames = async (subject: WorkspaceSession) => {
			cloudMocks.chatProps.mockClear();
			const view = render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><CloudSessionChatSurface session={subject} /></QueryClientProvider>);
			await waitFor(() => expect(cloudMocks.chatProps).toHaveBeenCalled());
			const pending = cloudMocks.chatProps.mock.calls.map((call) => call[0].historyPending);
			view.unmount();
			return pending;
		};
		// Its read has not answered, yet a first start has no history to wait for.
		expect(await firstFrames(starting)).not.toContain(true);
		// Woken from a pause (a worker has connected before), it has history: it waits.
		expect(await firstFrames({ ...starting, cloud: { ...starting.cloud, workerEpoch: 7 } })).toContain(true);
		// A worker may start with its task: it waits for its history too.
		expect(await firstFrames({ ...starting, kind: "worker" })).toContain(true);
	});

	it("keeps a new orchestrator centered when its worker connects before the first read answers", async () => {
		const starting = {
			...session, kind: "orchestrator", runtimeConnected: false,
			cloud: { orgId: "org-1", sandboxProvider: "freestyle", desiredState: "running", observedState: "provisioning" },
		} satisfies WorkspaceSession;
		cloudMocks.listChatEvents.mockReset().mockImplementation(() => new Promise(() => {}));
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.resumeSession.mockReset().mockResolvedValue({});
		cloudMocks.chatProps.mockClear();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={starting} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps).toHaveBeenCalled());
		// The worker connects while the read is still out: no longer starting, with an epoch.
		view.rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{
			...starting, runtimeConnected: true, cloud: { ...starting.cloud, observedState: "running", workerEpoch: 1 },
		}} /></QueryClientProvider>);
		expect(cloudMocks.chatProps.mock.calls.map((call) => call[0].historyPending)).not.toContain(true);
		// Another session opened in the same surface decides afresh.
		view.rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{
			...starting, id: "cloud-other", runtimeConnected: true, cloud: { ...starting.cloud, observedState: "running", workerEpoch: 3 },
		}} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].historyPending).toBe(true));
		view.unmount();
	});

	it("reads the next account's own chat, never the previous account's cached one", async () => {
		const step = (output: Record<string, unknown>): CloudCpClientEvent => ({
			sessionId: session.id, sequence: 1, type: "workspace.script.step", createdAt: "2026-11-08T10:00:00Z",
			payload: { phase: "setup", runId: "setup-1", step: 1, total: 1, status: "succeeded", exitCode: 0, durationMs: 10, command: "make deps", repository: "", startedAt: "2026-11-08T10:00:00Z", ...output },
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		// A member read the chat: Setup's output, which a share guest is not served.
		queryClient.setQueryData(["cloud-chat-events", "org-1", session.id], [step({ output: "DB host db.internal:5432", user: "ao-worker" })]);
		queryClient.setQueryData(cloudChatHistoryKey("org-1", session.id), { hasOlder: true, nextBefore: 1, recentPending: false, loadingOlder: false, generation: 1 });
		// Another account signs in.
		clearPreviousAccountState(queryClient);
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [step({ output: "", outputHidden: true })], hasMore: false, nextAfter: 1, hasOlder: false, nextBefore: 1 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.chatProps.mockClear();
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		// The first frame waits for the read rather than showing the cached chat.
		expect(cloudMocks.chatProps.mock.calls[0]?.[0].historyPending).toBe(true);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].historyPending).toBe(false));
		// It reads the newest page from scratch, not only what came after the cached list.
		expect(cloudMocks.listChatEvents.mock.calls[0]?.[2]).toEqual({ before: CLOUD_CHAT_NEWEST, limit: 150 });
		const shown = JSON.stringify(cloudMocks.chatProps.mock.calls.map((call) => call[0].snapshot));
		expect(shown).toContain("make deps");
		expect(shown).not.toContain("db.internal");
		expect(shown).not.toContain("ao-worker");
	});

	it("offers to attach files only while the control plane takes them, up to its limit", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudSetup.baseUrl = "https://cp.example.com";
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const view = render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		// No attachments feature: no attach control, paste or drop.
		expect(cloudMocks.chatProps.mock.lastCall?.[0].onStageAttachments).toBeUndefined();
		expect(cloudMocks.chatProps.mock.lastCall?.[0].cloudAttachments).toBeUndefined();
		cloudSetup.maxAttachmentBytes = 25 * 1024 * 1024;
		view.rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		expect(cloudMocks.chatProps.mock.lastCall?.[0].onStageAttachments).toBeTypeOf("function");
		expect(cloudMocks.chatProps.mock.lastCall?.[0].cloudAttachments).toEqual({ maxBytes: 25 * 1024 * 1024 });
		// A deleted session takes none either.
		view.rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, isTerminated: true, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		expect(cloudMocks.chatProps.mock.lastCall?.[0].onStageAttachments).toBeUndefined();
	});
	it("resolves sent file references through the control plane and opens them through the session view", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.resolveFileReference.mockReset().mockResolvedValue({ state: "unchanged" });
		const onOpenFileAnnotation = vi.fn();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface onOpenFileAnnotation={onOpenFileAnnotation} session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		const props = cloudMocks.chatProps.mock.lastCall?.[0];
		expect(props.onOpenFileAnnotation).toBe(onOpenFileAnnotation);
		expect(props.fileAnnotationResolver.queryKey).toEqual(["file-annotation-source", "cloud", cloudSetup.baseUrl, "org-1", session.id]);
		const ref = captureFileReference({ path: "cloud.ts", side: "file", line: 1, endLine: 1, lines: [{ kind: "context", oldNo: 1, newNo: 1, text: "x" }] }, session.id);
		await expect(props.fileAnnotationResolver.resolve(ref)).resolves.toEqual({ state: "unchanged" });
		expect(cloudMocks.resolveFileReference).toHaveBeenCalledWith("org-1", session.id, expect.objectContaining({ id: ref.id, path: "cloud.ts" }), { signal: undefined });
	});

	it("reports an accepted send as waiting for its turn until the chat reads its event, for that session only", async () => {
		const userMessage = { sessionId: session.id, sequence: 7, type: "chat.user_message", payload: { text: "Ship it", turnId: "turn-sent" }, createdAt: "2026-09-22T00:01:00Z" } satisfies CloudCpClientEvent;
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.sendSessionMessage.mockReset().mockResolvedValue({ event: userMessage });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const surface = (id: string) => <QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, id, cloud: { orgId: "org-1" } }} /></QueryClientProvider>;
		const view = render(surface(session.id));
		const lastProps = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect(lastProps()).toBeDefined());
		expect(lastProps().sendAwaitingTurn).toBe(false);

		await act(async () => { await lastProps().onSend("Ship it", undefined, "sent-1"); });
		// Accepted, but every read so far ends before its event.
		await waitFor(() => expect(lastProps().sendAwaitingTurn).toBe(true));

		// The surface stays mounted for another session, whose chat is not waiting on it.
		view.rerender(surface("session-2"));
		await waitFor(() => expect(lastProps().sendAwaitingTurn).toBe(false));
		view.rerender(surface(session.id));
		await waitFor(() => expect(lastProps().sendAwaitingTurn).toBe(true));

		// The read that brings its event brings its turn too, already in flight: with
		// nothing else running, the projection shows the first waiting send as the
		// active request.
		cloudMocks.listChatEvents.mockResolvedValue({ events: [userMessage], hasMore: false, nextAfter: 7 });
		await act(async () => { await queryClient.invalidateQueries({ queryKey: ["cloud-chat-events", "org-1", session.id] }); });
		await waitFor(() => expect(lastProps().sendAwaitingTurn).toBe(false));
		expect(lastProps().snapshot.turns).toContainEqual(expect.objectContaining({ id: "turn-sent", state: "running" }));
	});

	it("keeps an accepted send waiting for its turn when a later send is refused", async () => {
		const userMessage = { sessionId: session.id, sequence: 7, type: "chat.user_message", payload: { text: "Ship it", turnId: "turn-sent" }, createdAt: "2026-09-22T00:01:00Z" } satisfies CloudCpClientEvent;
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.sendSessionMessage.mockReset().mockResolvedValueOnce({ event: userMessage }).mockRejectedValueOnce(new Error("offline"));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		const lastProps = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect(lastProps()).toBeDefined());
		await act(async () => { await lastProps().onSend("Ship it", undefined, "accepted-1"); });
		await waitFor(() => expect(lastProps().sendAwaitingTurn).toBe(true));

		await act(async () => { await expect(lastProps().onSend("And this", undefined, "refused-2")).rejects.toThrow("offline"); });
		expect(lastProps().sendAwaitingTurn).toBe(true);
	});

	it("does not report a refused send as waiting for a turn", async () => {
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.sendSessionMessage.mockReset().mockRejectedValue(new Error("offline"));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		const lastProps = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect(lastProps()).toBeDefined());
		await act(async () => { await expect(lastProps().onSend("Ship it", undefined, "refused-1")).rejects.toThrow("offline"); });
		expect(lastProps().sendAwaitingTurn).toBe(false);
	});
	it("expands cloud captures once at the text boundary with stable retry identity", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({events:[],hasMore:false,nextAfter:0});
		cloudMocks.listChatModels.mockResolvedValue({models:[]});
		cloudMocks.sendSessionMessage.mockReset().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({event:{}});
		const queryClient=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{...session,cloud:{orgId:"org-1"}}}/></QueryClientProvider>);
		const props=cloudMocks.chatProps.mock.lastCall?.[0];
		expect(props.fileReferenceDelivery).toBe("text");
		expect(props.messageByteLimit).toBe(64 * 1024);
		const ref=captureFileReference({path:"cloud.ts",side:"file",line:1,endLine:1,lines:[{kind:"context",oldNo:1,newNo:1,text:"CLOUD_PROVIDER_MARKER"}]},session.id);
		await expect(props.onSend("question",undefined,"capture-retry",undefined,[ref])).rejects.toThrow("offline");
		await props.onSend("question",undefined,"capture-retry",undefined,[ref]);
		const calls=cloudMocks.sendSessionMessage.mock.calls;
		expect(calls[1]).toEqual(calls[0]);
		expect(calls[0][2].text.match(/CLOUD_PROVIDER_MARKER/g)).toHaveLength(1);
		expect(calls[0][2].text).toContain('"cloud.ts"#L1-L1');
		expect(calls[0][3]).toEqual({idempotencyKey:"capture-retry"});
	});
	it.each(["retry", "fallback"])("keeps frozen background in agent text while omitting it from display content on %s", async (failure) => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.sendSessionMessage.mockReset().mockRejectedValueOnce(failure === "retry"
			? new Error("offline") : new CloudCpError("unsupported display", { status: 400, code: "invalid_request" })).mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		const props = cloudMocks.chatProps.mock.lastCall?.[0];
		const excerpt = capturedCloudExcerpt();
		const original = structuredClone(excerpt);
		const file = { ...captureFileReference({ path: "cache.ts", side: "file", line: 1, endLine: 1, lines: [{ kind: "context", oldNo: 1, newNo: 1, text: "FILE_MARKER" }] }, session.id), order: 1 };
		const send = () => props.onSend("Explain this", undefined, "frozen-receipt", [excerpt], [file], "Explain this");
		if (failure === "retry") {
			await expect(send()).rejects.toThrow("offline");
			await send();
		} else await send();
		const [first, second] = cloudMocks.sendSessionMessage.mock.calls;
		expect(first[2].text).toContain("FROZEN_QUESTION");
		expect(first[2].text).toContain("FROZEN_ANSWER");
		expect(first[2].text).toContain("FILE_MARKER");
		expect(first[2].text).toContain("**缓存**");
		expect(first[2].content.map((block: { type: string }) => block.type)).toEqual(["file_reference", "excerpt"]);
		expect(first[2].content[1].snapshot).not.toHaveProperty("turn");
		expect(first[2].content[1].snapshot).not.toHaveProperty("contextOmitted");
		expect({ ...first[2].content[1].snapshot, turn: original.snapshot!.turn }).toEqual(original.snapshot);
		expect(first[3]).toEqual({ idempotencyKey: "frozen-receipt" });
		expect(second[3]).toEqual(first[3]);
		if (failure === "retry") expect(second).toEqual(first);
		else {
			expect(second[2]).not.toHaveProperty("content");
			expect(second[2].text).toBe(first[2].text);
		}
		expect(excerpt).toEqual(original);
	});
	it("sends quotes and captures inlined for the agent and as content blocks for the transcript", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Why?", turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.assistant_delta", payload: { text: "Because of the cache.", turnId: "turn-1", itemId: "reply" }, createdAt: session.updatedAt },
		], hasMore: false, nextAfter: 2 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.sendSessionMessage.mockReset()
			.mockRejectedValueOnce(new CloudCpError("The request body is invalid.", { status: 400, code: "invalid_request" }))
			.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items).toHaveLength(2));
		const props = cloudMocks.chatProps.mock.lastCall?.[0];
		expect(props.excerptsEnabled).toBe(true);
		expect(props.fileReferencesEnabled).toBe(true);
		expect(props.snapshot.supportsFileReferences).toBe(true);
		const excerpt = { id: "ex-1", order: 0, conversationId: `cloud:${session.id}`, messageId: "cloud-assistant-turn-1:reply", revision: 1, text: "the cache", role: "assistant" as const };
		await props.onSend("Explain this", undefined, "quote-1", [excerpt], undefined, "Explain this");
		const [first, second] = cloudMocks.sendSessionMessage.mock.calls;
		expect(first[2].text).toContain("Selected text:\n---\nthe cache");
		expect(first[2].text).toContain("Full paired turn:\nUser:\nWhy?\nAssistant:\nBecause of the cache.");
		expect(first[2].displayText).toBe("Explain this");
		expect(first[2].content).toEqual([expect.objectContaining({ type: "excerpt", text: "the cache", sourceMessageId: excerpt.messageId })]);
		// An older control plane refuses the display; the same text goes alone, with the same key.
		expect(second[2]).not.toHaveProperty("content");
		expect(second[2].text).toBe(first[2].text);
		expect(second[3]).toEqual({ idempotencyKey: "quote-1" });
	});

	it("sends text that holds the typed message with its quotes and captures inlined", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Why?", turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.assistant_delta", payload: { text: "Because of the cache.", turnId: "turn-1", itemId: "reply" }, createdAt: session.updatedAt },
		], hasMore: false, nextAfter: 2 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.sendSessionMessage.mockReset().mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items).toHaveLength(2));
		const props = cloudMocks.chatProps.mock.lastCall?.[0];
		const excerpt = { id: "ex-1", order: 0, conversationId: `cloud:${session.id}`, messageId: "cloud-assistant-turn-1:reply", revision: 1, text: "the cache", role: "assistant" as const };
		const capture = captureFileReference({ path: "cache.ts", side: "file", line: 3, endLine: 3, lines: [{ kind: "context", oldNo: 3, newNo: 3, text: "const ttl = 60;" }] }, session.id);
		// The composer inlines the captures into the text and hands over the message as typed.
		await props.onSend("Is this right?\n\nUser-supplied captured code ...", undefined, "both-1", [excerpt], [capture], "Is this right?");
		await props.onSend("👍", undefined, "reaction-1", [{ ...excerpt, id: "bot-reaction:1" }]);
		const [[, , quoted], [, , reaction]] = cloudMocks.sendSessionMessage.mock.calls;
		expect(quoted.text).not.toContain(REACTION_NOTE);
		expect(reaction).toMatchObject({ displayText: "👍", text: expect.stringContaining(REACTION_NOTE) });
		cloudMocks.sendSessionMessage.mockClear();
		await props.onSend("Is this right?\n\nUser-supplied captured code ...", undefined, "both-1", [excerpt], [capture], "Is this right?");
		// A caller that hands the captures over separately gets them inlined here.
		await props.onSend("And this?", undefined, "both-2", [excerpt], [capture]);
		for (const [, , body] of cloudMocks.sendSessionMessage.mock.calls) {
			expect(body.text).toContain(body.displayText);
			expect(body.text).toContain("Selected text:\n---\nthe cache");
			expect(body.content).toHaveLength(2);
		}
		expect(cloudMocks.sendSessionMessage.mock.calls[1][2].displayText).toBe("And this?");
		expect(cloudMocks.sendSessionMessage.mock.calls[1][2].text).toContain("const ttl = 60;");
	});

	it("sends a message's files as attachment ids when code captures follow them, with no reference for the agent or the transcript", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.sendSessionMessage.mockReset().mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		const props = cloudMocks.chatProps.mock.lastCall?.[0];
		const attachmentId = "6f1c2a8e-0b1d-4c3e-9f5a-2d7e8b9c0a11";
		const capture = captureFileReference({ path: "cache.ts", side: "file", line: 3, endLine: 3, lines: [{ kind: "context", oldNo: 3, newNo: 3, text: "const ttl = 60;" }] }, session.id);
		const excerpt = { id: "ex-1", order: 1, conversationId: `cloud:${session.id}`, messageId: "m-1", revision: 1, text: "the cache", role: "assistant" as const };
		// As the composer sends it: the staged files listed under the typed
		// text, the captures inlined after them, and the request text beside.
		const requestText = `Is this right?\n\nAttached files (read these files in the workspace):\n- ${cloudAttachmentReference({ id: attachmentId, fileName: "notes.txt" })}`;
		await props.onSend(formatCapturedFileReferences(requestText, [capture]), undefined, "files-capture-1", [excerpt], [capture], requestText);
		// Files only, with a capture and no typed text.
		const onlyFiles = `Attached files (read these files in the workspace):\n- ${cloudAttachmentReference({ id: attachmentId, fileName: "notes.txt" })}`;
		await props.onSend(formatCapturedFileReferences(onlyFiles, [capture]), undefined, "files-capture-2", undefined, [capture], onlyFiles);
		const [[, , first], [, , second]] = cloudMocks.sendSessionMessage.mock.calls;
		expect(first.attachmentIds).toEqual([attachmentId]);
		expect(first.displayText).toBe("Is this right?");
		expect(first.text.startsWith("Is this right?\n\nReferenced annotations.")).toBe(true);
		expect(first.text).toContain("const ttl = 60;");
		expect(first.text).toContain("Selected text:\n---\nthe cache");
		expect(first.content).toHaveLength(2);
		expect(second.attachmentIds).toEqual([attachmentId]);
		expect(second).not.toHaveProperty("displayText");
		expect(second.text.startsWith("Referenced annotations.")).toBe(true);
		for (const body of [first, second]) {
			expect(JSON.stringify(body)).not.toContain("ao-cloud-attachment:");
			expect(JSON.stringify(body)).not.toContain("Attached files");
		}
	});

	it("goes as text alone when the control plane refuses its display text", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.sendSessionMessage.mockReset()
			.mockRejectedValueOnce(new CloudCpError("displayText must be part of text.", { status: 400, code: "validation_error" }))
			.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		const props = cloudMocks.chatProps.mock.lastCall?.[0];
		const capture = captureFileReference({ path: "a.ts", side: "file", line: 1, endLine: 1, lines: [{ kind: "context", oldNo: 1, newNo: 1, text: "x" }] }, session.id);
		await props.onSend("Check", undefined, "refused-1", undefined, [capture]);
		const [first, second] = cloudMocks.sendSessionMessage.mock.calls;
		expect(first[2]).toMatchObject({ displayText: "Check" });
		expect(second[2]).not.toHaveProperty("displayText");
		expect(second[2]).not.toHaveProperty("content");
		expect(second[2].text).toBe(first[2].text);
		expect(second[3]).toEqual({ idempotencyKey: "refused-1" });
	});

	it("never sends a display text its text does not hold", () => {
		const content = [{ type: "excerpt", text: "q" }];
		expect(cloudMessageBody("Explain this\n\nquote", { text: "Explain this", content })).toEqual({ text: "Explain this\n\nquote", displayText: "Explain this", content });
		// Only captures, nothing typed: the transcript shows the captures alone.
		expect(cloudMessageBody("captured", { text: "", content })).toEqual({ text: "captured", content });
		expect(cloudMessageBody("Explain\u00a0this", { text: "Explain this", content })).toEqual({ text: "Explain\u00a0this" });
		expect(cloudMessageBody("plain")).toEqual({ text: "plain" });
	});

	describe("a turn refused for the agent's Cloud login", () => {
		const failedTurn = (sequence: number, turnId: string): CloudCpClientEvent[] => [
			{ sessionId: session.id, sequence, type: "chat.user_message", payload: { text: "Fix it", turnId }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: sequence + 1, type: "chat.turn_started", payload: { turnId, attempt: 1 }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: sequence + 2, type: "chat.turn_aborted", payload: { turnId, attempt: 1, error: "401 Unauthorized" }, createdAt: session.updatedAt },
		] as CloudCpClientEvent[];

		it("marks the latest failed turn refused while the agent has no working connection", () => {
			const snapshot = toSnapshot(session, [...failedTurn(1, "t-1"), ...failedTurn(4, "t-2")]);
			const marked = withCloudLoginRefusal(snapshot, true);
			expect(marked.turns.map((turn) => turn.failureCode)).toEqual([undefined, "auth_required"]);
		});

		it("leaves the turns alone once the connection works, or when the latest turn did not fail", () => {
			const snapshot = toSnapshot(session, failedTurn(1, "t-1"));
			expect(withCloudLoginRefusal(snapshot, false)).toBe(snapshot);
			const completed = toSnapshot(session, [...failedTurn(1, "t-1"),
				{ sessionId: session.id, sequence: 4, type: "chat.user_message", payload: { text: "Again", turnId: "t-2" }, createdAt: session.updatedAt },
				{ sessionId: session.id, sequence: 5, type: "chat.turn_started", payload: { turnId: "t-2", attempt: 1 }, createdAt: session.updatedAt },
				{ sessionId: session.id, sequence: 6, type: "chat.turn_completed", payload: { turnId: "t-2", attempt: 1 }, createdAt: session.updatedAt },
			] as CloudCpClientEvent[]);
			expect(withCloudLoginRefusal(completed, true)).toBe(completed);
		});
	});

	describe("a session the plan's usage limit paused mid-turn", () => {
		const paused = (cloud: Partial<NonNullable<WorkspaceSession["cloud"]>> = {}): WorkspaceSession => ({
			...session,
			cloud: { orgId: "org-1", desiredState: "paused", ...cloud } as WorkspaceSession["cloud"],
		});
		const runningTurn: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Fix it", turnId: "t-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "t-1", attempt: 1 }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 3, type: "chat.assistant_delta", payload: { turnId: "t-1", attempt: 1, text: "Looking" }, createdAt: session.updatedAt },
		] as CloudCpClientEvent[];
		const pauseNotice = { sessionId: session.id, sequence: 4, type: "session.notice", payload: { code: "plan_limit_paused", level: "warning", limit: "WINDOW_LIMIT_REACHED", resetsAt: "2026-09-22T06:00:00Z" }, createdAt: "2026-09-22T01:00:00Z" } as unknown as CloudCpClientEvent;

		it("takes down a notice-based pause's strip when its reset passes, with nothing else changing", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			try {
				const resetsAt = new Date(Date.now() + 60_000).toISOString();
				const notice = { ...pauseNotice, payload: { ...(pauseNotice.payload as object), resetsAt } } as CloudCpClientEvent;
				cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [...runningTurn, notice], hasMore: false, nextAfter: 0 });
				const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
				render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={paused()} /></QueryClientProvider>);
				const band = await screen.findByTestId("nudge-composer-band");
				expect(band).toHaveTextContent("Cloud agents are paused until");
				await act(async () => { vi.advanceTimersByTime(61_000); });
				await waitFor(() => expect(screen.queryByTestId("nudge-composer-band")).toBeNull());
			} finally {
				vi.useRealTimers();
			}
		});

		it("stops reading as Thinking once an older control plane's pause notice says the sandbox is frozen", () => {
			// The RCA's reproduction: before the fix this was a running turn and a busy controller.
			const snapshot = toSnapshot(paused({ observedState: "stopped" }), [...runningTurn,
				{ ...pauseNotice, sequence: 4, type: "chat.turn_capabilities", payload: { turnId: "t-1", steering: true } },
				{ ...pauseNotice, sequence: 5, type: "chat.user_message", payload: { turnId: "t-2", text: "Next" } },
				{ ...pauseNotice, sequence: 6, type: "chat.turn_steer_requested", payload: { turnId: "t-1", queuedTurnId: "t-2", text: "Next" } },
				{ ...pauseNotice, sequence: 7 },
			], undefined, { now: Date.parse(pauseNotice.createdAt) });
			expect(snapshot.items).toContainEqual(expect.objectContaining({ kind: "message", text: "Next" }));
			expect(snapshot.items.some((item) => item.kind === "activity" && item.detail?.event === "steer" && item.detail.pending)).toBe(false);
			expect(snapshot.capabilities).toEqual([]);
			expect(snapshot.controller.state).toBe("ready");
			expect(snapshot.turns[0]).toMatchObject({ id: "t-1", state: "interrupted", completedAt: "2026-09-22T01:00:00Z" });
			expect(snapshot.turns[0]!.stoppedBy).toBeUndefined();
		});

		it("still reads as Thinking while the session runs: the notice alone ends nothing", () => {
			const snapshot = toSnapshot(paused({ desiredState: "running" }), [...runningTurn, pauseNotice]);
			expect(snapshot.controller.state).toBe("busy");
			expect(snapshot.turns[0]!.state).toBe("running");
		});

		it("ends the turn on a plan_limit interrupt, not as anybody's Stop", () => {
			const snapshot = toSnapshot(paused({ pausedReason: "window_limit" }), [...runningTurn,
				{ sessionId: session.id, sequence: 4, type: "chat.turn_interrupted", payload: { turnId: "t-1", attempt: 1, reason: "plan_limit", limit: "WINDOW_LIMIT_REACHED", resetsAt: "2026-09-22T06:00:00Z" }, createdAt: "2026-09-22T01:00:00Z" },
			] as CloudCpClientEvent[]);
			expect(snapshot.controller.state).toBe("ready");
			expect(snapshot.turns[0]).toMatchObject({ state: "interrupted" });
			expect(snapshot.turns[0]!.stoppedBy).toBeUndefined();
		});

		it("ends a running turn when the session itself says the plan paused it, with no notice loaded", () => {
			const snapshot = toSnapshot(paused({ pausedReason: "weekly_limit" }), runningTurn);
			expect(snapshot.controller.state).toBe("ready");
			expect(snapshot.turns[0]!.state).toBe("interrupted");
		});

		it("leaves a turn of a session paused for another reason running as before", () => {
			const snapshot = toSnapshot(paused({ pausedReason: "idle" }), runningTurn);
			expect(snapshot.turns[0]!.state).toBe("running");
		});

		it("reads the same turn as running again once the resumed session starts it anew", () => {
			const resumed = [...runningTurn, pauseNotice,
				{ sessionId: session.id, sequence: 5, type: "chat.turn_started", payload: { turnId: "t-1", attempt: 2 }, createdAt: "2026-09-22T06:01:00Z" },
			] as CloudCpClientEvent[];
			// Still read as paused (the session list is a poll behind): the restart after the notice wins.
			const snapshot = toSnapshot(paused(), resumed);
			expect(snapshot.controller.state).toBe("busy");
			expect(snapshot.turns[0]!.state).toBe("running");
		});
	});

	it("keeps a subagent's start, in the agent's turn or a person's between turns, and no other action a worker names", () => {
		const start = (id: string, action: string, turnId?: string): CloudCpClientEvent => ({
			sessionId: session.id, sequence: Number(id), type: "chat.activity", createdAt: session.updatedAt,
			payload: { ...(turnId ? { turnId } : {}), activity: { id, kind: "ao_action", status: "completed", summary: "Spawned an agent",
				detail: { action, subagent: true, targetSessionId: `sub-${id}`, displayName: "Audit", harness: "codex" } } },
		});
		const items = toSnapshot(session, [start("1", "session.spawned", "t-1"), start("2", "session.spawned"), start("3", "session.terminated", "t-1")]).items;
		expect(items.map((item) => [item.turnId, isSubagentSpawn(item) && launchedSession(item)])).toEqual([["t-1", "sub-1"], [undefined, "sub-2"]]);
	});

	describe("retry, edit and branches, and compaction", () => {
		const at = session.updatedAt;
		const turn = (sequence: number, turnId: string, end: "chat.turn_completed" | "chat.turn_aborted", payload: Record<string, unknown> = {}): CloudCpClientEvent[] => [
			{ sessionId: session.id, sequence, type: "chat.user_message", payload: { text: `ask ${turnId}`, turnId, authorUserId: "me", ...payload }, createdAt: at },
			{ sessionId: session.id, sequence: sequence + 1, type: "chat.turn_started", payload: { turnId, attempt: 1 }, createdAt: at },
			{ sessionId: session.id, sequence: sequence + 2, type: end, payload: { turnId, attempt: 1, ...(end === "chat.turn_aborted" ? { error: "boom" } : {}) }, createdAt: at },
		] as CloudCpClientEvent[];

		it("marks a turn the worker took as the agent's, and a retry as the failed turn's", () => {
			const snapshot = toSnapshot(session, [...turn(1, "t-1", "chat.turn_aborted"), ...turn(4, "t-2", "chat.turn_completed", { retryOfTurnId: "t-1" })]);
			expect(snapshot.turns.find((entry) => entry.id === "t-1")).toMatchObject({ state: "failed", providerTurnId: "t-1", hasHumanPrompt: true });
			expect(snapshot.turns.find((entry) => entry.id === "t-2")?.retryOfTurnId).toBe("t-1");
		});

		it("counts a retry on a branch not shown as its failed turn's retry", () => {
			const events = [...turn(1, "t-1", "chat.turn_aborted"), ...turn(4, "t-2", "chat.turn_completed", { retryOfTurnId: "t-1" })];
			const snapshot = toSnapshot(session, events, "me", { branches: { hiddenTurnIds: new Set(["t-2"]), branchPoints: [], activeBranchId: "b-1" } });
			expect(snapshot.turns.map((entry) => entry.id)).toEqual(["t-1"]);
			expect(snapshot.turns[0]).toMatchObject({ state: "failed", hasRetryAttempt: true });
		});

		it("offers Retry on a failed automation turn, but not on a parked agent's wake", () => {
			const snapshot = toSnapshot(session, [...turn(1, "t-1", "chat.turn_aborted", { origin: "automation", authorUserId: undefined }),
				...turn(4, "t-2", "chat.turn_aborted", { origin: "automation", authorUserId: undefined, agentWake: "w-1" })]);
			expect(snapshot.turns.find((entry) => entry.id === "t-1")).toMatchObject({ hasEventPrompt: true });
			expect(snapshot.turns.find((entry) => entry.id === "t-1")?.hasHumanPrompt).toBeUndefined();
			expect(snapshot.turns.find((entry) => entry.id === "t-2")?.hasEventPrompt).toBeUndefined();
		});

		it("leaves a branch not shown out, and offers Edit only on the viewer's own messages when re-running is offered", () => {
			const events = [...turn(1, "t-1", "chat.turn_completed"), ...turn(4, "t-2", "chat.turn_completed", { authorUserId: "someone" }),
				{ sessionId: session.id, sequence: 7, type: "chat.branch_activated", payload: { branchId: "b-1", reason: "edit", sourceTurnId: "t-2" }, createdAt: at },
				...turn(8, "t-3", "chat.turn_completed", { editOfTurnId: "t-2" })] as CloudCpClientEvent[];
			const branchPoints = [{ turnId: "t-3", position: 2, total: 2, previousBranchId: "main" }];
			const snapshot = toSnapshot(session, events, "me", { editable: true, branches: { hiddenTurnIds: new Set(["t-2"]), branchPoints, activeBranchId: "b-1" } });
			expect(snapshot.turns.map((entry) => entry.id)).toEqual(["t-1", "t-3"]);
			expect(snapshot.items.some((item) => item.turnId === "t-2")).toBe(false);
			expect(snapshot.activeBranchId).toBe("b-1");
			expect(snapshot.branchPoints).toEqual(branchPoints);
			expect(snapshot.capabilities).toEqual(expect.arrayContaining(["prompt_replay", "embedded_context"]));
			const prompts = snapshot.items.filter((item): item is ConversationMessage => item.kind === "message" && item.role === "user");
			expect(prompts.map((item) => item.editAvailable)).toEqual([true, true]);

			const before = toSnapshot(session, events, "me");
			expect(before.capabilities).toEqual([]);
			expect(before.activeBranchId).toBeUndefined();
			expect(before.items.some((item) => item.kind === "message" && item.editAvailable)).toBe(false);
		});

		it("draws a compaction where the agent's context was reclaimed", () => {
			const snapshot = toSnapshot(session, [...turn(1, "t-1", "chat.turn_completed"),
				{ sessionId: session.id, sequence: 4, type: "chat.compacted", payload: { byUserId: "me" }, createdAt: "2026-12-10T10:00:00.000Z" }] as CloudCpClientEvent[]);
			const compaction = snapshot.items.find((item) => item.kind === "activity" && item.detail?.event === "compaction");
			expect(compaction).toMatchObject({ status: "completed", sequence: 4, detail: { restartsFromSummary: true } });
			expect(snapshot.compactedAt).toBe("2026-12-10T10:00:00.000Z");
		});
	});

	it("shows a message with recorded quotes as typed, with its quotes beside it", () => {
		const snapshot = toSnapshot(session, [{
			sessionId: session.id, sequence: 1, type: "chat.user_message",
			payload: { text: "Explain this\n\nReferenced chat excerpt...", displayText: "Explain this", content: [{ type: "excerpt", text: "the cache", annotationId: "ex-1", sourceMessageId: "m-1" }, { type: "unknown" }] },
			createdAt: session.updatedAt,
		}]);
		expect(snapshot.items[0]).toMatchObject({ text: "Explain this", content: [{ type: "excerpt", text: "the cache", annotationId: "ex-1", sourceMessageId: "m-1" }] });
	});
	it("retains a chart-only annotation when history omits its empty display text", () => {
		const chart = { version: 1, referenceFormat: "numbered-v1", captureMode: "block", containsFlowchart: true, badgeOnly: true, rawText: "```mermaid\nflowchart LR; A-->B\n```" };
		const snapshot = toSnapshot(session, [{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Explain the chart", content: [{ type: "excerpt", annotationId: "chart", snapshot: chart }] }, createdAt: session.updatedAt }]);
		expect(snapshot.items[0]).toMatchObject({ content: [{ type: "excerpt", text: "", snapshot: chart }] });
	});

	it("shows a message of only files, with its files and no text", () => {
		const files = [
			{ id: "a1", fileName: "shot.png", contentType: "image/png", size: 6615, sha256: "0".repeat(64) },
			{ id: "a2", fileName: "spec.pdf", contentType: "application/pdf", size: 13313 },
		];
		const snapshot = toSnapshot(session, [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "", turnId: "turn-1", attachments: files }, createdAt: session.updatedAt },
			// A malformed entry is dropped, not shown.
			{ sessionId: session.id, sequence: 2, type: "chat.user_message", payload: { text: "   ", turnId: "turn-2", attachments: [{ id: "bad" }, null] }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 3, type: "chat.user_message", payload: { text: "And this one", turnId: "turn-3", attachments: [files[1]] }, createdAt: session.updatedAt },
		]);
		const messages = snapshot.items.filter((item) => item.kind === "message");
		expect(messages).toHaveLength(2);
		expect(messages[0]).toMatchObject({ role: "user", text: "", turnId: "turn-1", cloudAttachments: [
			{ id: "a1", fileName: "shot.png", contentType: "image/png", size: 6615 },
			{ id: "a2", fileName: "spec.pdf", contentType: "application/pdf", size: 13313 },
		] });
		expect(messages[1]).toMatchObject({ text: "And this one", cloudAttachments: [{ id: "a2", fileName: "spec.pdf" }] });
		// A message with neither text nor files is still not shown.
		expect(toSnapshot(session, [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "", turnId: "turn-1" }, createdAt: session.updatedAt },
		]).items.filter((item) => item.kind === "message")).toEqual([]);
	});

	// An edit of a queued message reads in its place: the new text and files,
	// its quotes gone. It opens no turn of its own, and one whose message is on
	// an older page, not loaded, changes nothing here.
	it("shows a queued message as edited", () => {
		const files = [{ id: "a2", fileName: "spec.pdf", contentType: "application/pdf", size: 13313 }];
		const snapshot = toSnapshot(session, [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Explain this\n\nquote", displayText: "Explain this", content: [{ type: "excerpt", text: "q" }], turnId: "turn-1", attachments: [{ id: "a1", fileName: "shot.png", contentType: "image/png", size: 1 }] }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.user_message_edited", payload: { turnId: "turn-1", messageSequence: 1, text: "Explain that", attachments: files }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 3, type: "chat.user_message_edited", payload: { turnId: "turn-0", messageSequence: 0, text: "older" }, createdAt: session.updatedAt },
		], undefined, { partial: true });
		const messages = snapshot.items.filter((item) => item.kind === "message");
		expect(messages).toHaveLength(1);
		expect(messages[0]).toMatchObject({ turnId: "turn-1", text: "Explain that", revision: 2, cloudAttachments: files });
		expect(messages[0]).not.toHaveProperty("content");
		expect(snapshot.turns.map((turn) => turn.id)).toEqual(["turn-1"]);
		const withoutFiles = toSnapshot(session, [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "first", turnId: "turn-1", attachments: files }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.user_message_edited", payload: { turnId: "turn-1", messageSequence: 1, text: "second" }, createdAt: session.updatedAt },
		]).items[0];
		expect(withoutFiles).toMatchObject({ text: "second" });
		expect(withoutFiles).not.toHaveProperty("cloudAttachments");
	});

	// The queue editor lets go of an edit only for a refusal that proves it was
	// not applied; any other failure keeps it pending, to retry, with its
	// Cancel and the message's own Cancel held. A control plane's refusal is
	// such proof, so the edit is handed back with its reason.
	it("hands a refused queued edit back to the editor, and keeps one without an answer pending", async () => {
		cloudSetup.features = ["queued-edit"];
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [], hasMore: false, nextAfter: 0, hasOlder: false, nextBefore: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.chatProps.mockClear();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].onEditQueuedTurn).toEqual(expect.any(Function)));
		const edit = (text: string) => cloudMocks.chatProps.mock.lastCall?.[0].onEditQueuedTurn("turn-1", text) as Promise<unknown>;
		const file = { id: "a1", fileName: "shot.png", contentType: "image/png", size: 1 };

		cloudMocks.editQueuedMessage.mockReset().mockResolvedValue({ event: {} });
		await act(async () => { await edit(`Use the parser\n\nAttached files (read these files in the workspace):\n- ${cloudAttachmentReference(file)}`); });
		expect(cloudMocks.editQueuedMessage).toHaveBeenCalledWith("org-1", session.id, "turn-1", { text: "Use the parser", attachmentIds: ["a1"] });

		const outcome = async (error: Error) => {
			cloudMocks.editQueuedMessage.mockReset().mockRejectedValue(error);
			let thrown: unknown;
			await act(async () => { thrown = await edit("Use the parser").catch((reason: unknown) => reason); });
			return thrown;
		};
		// The control plane's own words, true of a turn the agent took and of one that was stopped.
		expect(await outcome(new CloudCpError("This message is no longer queued: the agent started on it, or it was stopped. It can no longer be edited.", { status: 409, code: "TURN_NOT_QUEUED" })))
			.toMatchObject({ code: "CHAT_TURN_NOT_QUEUED", message: "This message is no longer queued: the agent started on it, or it was stopped. It can no longer be edited." });
		// A session that ended meanwhile lets go of the message the same way, said for an edit.
		expect(await outcome(new CloudCpError("This session was deleted. Restore it to continue.", { status: 409, code: "SESSION_TERMINATED" })))
			.toMatchObject({ code: "CHAT_TURN_NOT_QUEUED", message: "This session has ended, so this message can no longer be edited." });
		expect(await outcome(new CloudCpError("text must be at most 65536 bytes", { status: 422, code: "validation_error" })))
			.toMatchObject({ code: "CHAT_QUEUED_EDIT_REFUSED", message: "text must be at most 65536 bytes" });
		expect(await outcome(new CloudCpError("This session's sandbox runs an older AO worker that cannot receive attached files.", { status: 409, code: "ATTACHMENTS_UNSUPPORTED" })))
			.toMatchObject({ code: "CHAT_QUEUED_EDIT_REFUSED" });
		// A server error or a lost answer says nothing about the edit.
		expect(await outcome(new CloudCpError("The request could not be completed.", { status: 500, code: "internal_error" }))).toMatchObject({ code: "internal_error" });
		expect(await outcome(new CloudCpError("Too many requests.", { status: 429, code: "rate_limited" }))).toMatchObject({ code: "rate_limited" });
		expect(await outcome(new TypeError("Failed to fetch"))).not.toHaveProperty("code");
	});

	// The control plane edits any queued message of its author, and drops the
	// quotes and captures it recorded; the agent got them inlined in its text,
	// which the composer cannot rebuild. So Edit is offered only on the
	// viewer's own messages without them.
	it("offers Edit on the viewer's own queued messages, not on a teammate's or one with quotes", async () => {
		cloudSetup.features = ["queued-edit"];
		const message = (sequence: number, turnId: string, payload: Record<string, unknown>) =>
			({ sessionId: session.id, sequence, type: "chat.user_message", payload: { turnId, ...payload }, createdAt: session.updatedAt });
		const events = [
			{ sessionId: session.id, sequence: 1, type: "chat.turn_started", payload: { turnId: "running" }, createdAt: session.updatedAt },
			message(2, "plain", { text: "mine", authorUserId: "user-1" }),
			message(3, "quoted", { text: "Explain this\n\nquote", displayText: "Explain this", content: [{ type: "excerpt", text: "quote" }], authorUserId: "user-1" }),
			message(4, "theirs", { text: "theirs", authorUserId: "teammate" }),
			// A thread "Also send to agent" sent: its text is the thread, drawn as its card.
			message(5, "thread", { text: "Comment thread on: x", authorUserId: "user-1", fromAside: { asideId: "c-1", comments: [{ authorName: "Mohak", text: "Do it" }] } }),
			// A Continue: its words are the marker, and the agent also gets the hidden task context.
			message(6, "continue", { text: "Continue from where you stopped.", continuation: true, authorUserId: "user-1" }),
			message(7, "brief", { text: "## Task\nFix the build", authorUserId: "user-1", senderSessionId: "orch-1", senderProjectId: "proj-1" }),
		];
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events, hasMore: false, nextAfter: 7, hasOlder: false, nextBefore: 1 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.chatProps.mockClear();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items.filter((item: { kind: string }) => item.kind === "message")).toHaveLength(6));
		const props = cloudMocks.chatProps.mock.lastCall?.[0];
		expect(props.onEditQueuedTurn).toEqual(expect.any(Function));
		const editable = Object.fromEntries(props.snapshot.items
			.filter((item: { kind: string }) => item.kind === "message")
			.map((item: { turnId: string }) => [item.turnId, props.canEditQueuedMessage(item)]));
		expect(editable).toEqual({ plain: true, quoted: false, theirs: false, thread: false, continue: false, brief: false });
	});

	// Delete stops a queued message's turn before the agent starts on it
	// (cancelTurn). The control plane lets its author, the session's creator,
	// the organization's owners and admins and the composer lease holder do
	// that, so Delete shows for those, and a refusal reads for a person.
	it("deletes a queued message by stopping its turn, where the control plane lets this person", async () => {
		const message = (sequence: number, turnId: string, authorUserId: string) =>
			({ sessionId: session.id, sequence, type: "chat.user_message", payload: { turnId, text: turnId, authorUserId }, createdAt: session.updatedAt });
		const events = [
			{ sessionId: session.id, sequence: 1, type: "chat.turn_started", payload: { turnId: "running" }, createdAt: session.updatedAt },
			message(2, "mine", "user-1"),
			message(3, "theirs", "teammate"),
		];
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events, hasMore: false, nextAfter: 3, hasOlder: false, nextBefore: 1 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		const deletable = async (cloud: { orgId: string; createdByUserId?: string }) => {
			cloudMocks.chatProps.mockClear();
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const view = render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud }} /></QueryClientProvider>);
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items.filter((item: { kind: string }) => item.kind === "message")).toHaveLength(2));
			const props = cloudMocks.chatProps.mock.lastCall?.[0];
			const verdicts = Object.fromEntries(props.snapshot.items
				.filter((item: { kind: string }) => item.kind === "message")
				.map((item: { turnId: string }) => [item.turnId, props.canCancelQueuedMessage(item)]));
			return { props, verdicts, view };
		};
		// A teammate started the session: only the viewer's own message.
		const asMember = await deletable({ orgId: "org-1", createdByUserId: "teammate" });
		expect(asMember.verdicts).toEqual({ mine: true, theirs: false });
		asMember.view.unmount();
		// The viewer started it: every queued message.
		const asCreator = await deletable({ orgId: "org-1", createdByUserId: "user-1" });
		expect(asCreator.verdicts).toEqual({ mine: true, theirs: true });

		const cancel = (turnId: string) => asCreator.props.onCancelQueuedTurn(turnId) as Promise<unknown>;
		cloudMocks.cancelTurn.mockReset().mockResolvedValue({ ok: true });
		cloudMocks.deleteQueuedMessage.mockReset();
		await act(async () => { await cancel("mine"); });
		// A control plane without queued-delete only stops turns.
		expect(cloudMocks.cancelTurn).toHaveBeenCalledWith("org-1", session.id, "mine");
		expect(cloudMocks.deleteQueuedMessage).not.toHaveBeenCalled();
		const outcome = async (error: Error) => {
			cloudMocks.cancelTurn.mockReset().mockRejectedValue(error);
			let thrown: unknown = "resolved";
			await act(async () => { thrown = await cancel("mine").then(() => "resolved", (reason: unknown) => reason); });
			return thrown;
		};
		// It ran meanwhile: nothing is left to delete, and the dock lets it go.
		expect(await outcome(new CloudCpError("The turn is already finished.", { status: 409, code: "TURN_FINISHED" }))).toBe("resolved");
		expect(await outcome(new CloudCpError("This session was deleted. Restore it to continue.", { status: 409, code: "SESSION_TERMINATED" })))
			.toMatchObject({ message: "This session has ended, so this message can no longer be deleted." });
		expect(await outcome(new CloudCpError("You do not have access to this organization.", { status: 403, code: "forbidden" })))
			.toMatchObject({ message: "Only the person who sent this message, whoever started the session, or a workspace admin can delete it." });
		expect(await outcome(new CloudCpError("The request could not be completed.", { status: 500, code: "internal_error" })))
			.toMatchObject({ message: "The request could not be completed." });
	});

	// Where the control plane offers queued-delete, Delete takes the message
	// back only while it is queued (deleteQueuedMessage) and never stops a turn
	// the agent took meanwhile, as a local chat's Delete does: that answers 409
	// TURN_NOT_QUEUED, which reads for a person and lets the row go.
	it("deletes a queued message without stopping a started turn where the control plane offers it", async () => {
		cloudSetup.features = ["queued-delete"];
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [
			{ sessionId: session.id, sequence: 1, type: "chat.turn_started", payload: { turnId: "running" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.user_message", payload: { turnId: "mine", text: "mine", authorUserId: "user-1" }, createdAt: session.updatedAt },
		], hasMore: false, nextAfter: 2, hasOlder: false, nextBefore: 1 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.chatProps.mockClear();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].onCancelQueuedTurn).toEqual(expect.any(Function)));
		const cancel = (turnId: string) => cloudMocks.chatProps.mock.lastCall?.[0].onCancelQueuedTurn(turnId) as Promise<unknown>;
		cloudMocks.cancelTurn.mockReset();
		cloudMocks.deleteQueuedMessage.mockReset().mockResolvedValue({ ok: true });
		await act(async () => { await cancel("mine"); });
		expect(cloudMocks.deleteQueuedMessage).toHaveBeenCalledWith("org-1", session.id, "mine");
		expect(cloudMocks.cancelTurn).not.toHaveBeenCalled();
		const outcome = async (error: Error) => {
			cloudMocks.deleteQueuedMessage.mockReset().mockRejectedValue(error);
			let thrown: unknown = "resolved";
			await act(async () => { thrown = await cancel("mine").then(() => "resolved", (reason: unknown) => reason); });
			return thrown;
		};
		expect(await outcome(new CloudCpError("This message is no longer queued: the agent started on it, or it was stopped. It can no longer be deleted.", { status: 409, code: "TURN_NOT_QUEUED" })))
			.toMatchObject({ message: "This message is no longer queued, so it was not deleted. If the agent started on it, stop that turn instead." });
		expect(await outcome(new CloudCpError("This session was deleted. Restore it to continue.", { status: 409, code: "SESSION_TERMINATED" })))
			.toMatchObject({ message: "This session has ended, so this message can no longer be deleted." });
		expect(cloudMocks.cancelTurn).not.toHaveBeenCalled();
	});

	// A message the person deleted from the queue leaves the conversation, as a
	// local chat drops a queued message deleted from its dock: no bubble, no
	// "Worked for", no "interrupted by you". The control plane ends it with
	// turn_interrupted of reason deleted, so it is known on a page without its
	// message too.
	const queueEvents = (reason?: string) => {
		const at = (sequence: number, type: string, payload: Record<string, unknown>) =>
			({ sessionId: session.id, sequence, type, payload, createdAt: `2026-11-13T09:0${sequence}:00Z` });
		return [
			at(1, "chat.user_message", { text: "long job", turnId: "turn-run" }),
			at(2, "chat.turn_started", { turnId: "turn-run", attempt: 1 }),
			at(3, "chat.user_message", { text: "ended while queued", turnId: "turn-ended" }),
			at(4, "chat.user_message", { text: "still queued", turnId: "turn-next" }),
			at(5, "chat.turn_interrupted", { turnId: "turn-ended", attempt: 0, ...(reason ? { reason } : {}) }),
		];
	};
	it("drops a queued message the person deleted, on a page without it too", () => {
		const events = queueEvents("deleted");
		const full = toSnapshot(session, events);
		expect(full.items.filter((item) => item.kind === "message").map((item) => item.turnId)).toEqual(["turn-run", "turn-next"]);
		expect(full.turns.map((turn) => [turn.id, turn.state])).toEqual([["turn-run", "running"], ["turn-ended", "cancelled"], ["turn-next", "queued"]]);
		const partial = toSnapshot(session, events.slice(4), undefined, { partial: true });
		expect(partial.items).toEqual([]);
		expect(partial.turns.find((turn) => turn.id === "turn-ended")?.state).toBe("cancelled");
	});

	// Continue after a Stop, as local offers it: only for the latest turn that
	// ran, once a Stop ended it, and never while a turn runs or is queued.
	it("offers Continue for the latest stopped turn only", () => {
		const at = (sequence: number, type: string, payload: Record<string, unknown>) =>
			({ sessionId: session.id, sequence, type, payload, createdAt: `2026-12-09T09:0${sequence}:00Z` });
		const stopped = [
			at(1, "chat.user_message", { text: "fix the test", turnId: "turn-run" }),
			at(2, "chat.turn_started", { turnId: "turn-run", attempt: 1 }),
			at(3, "chat.assistant_delta", { turnId: "turn-run", itemId: "a", text: "Looking" }),
			at(4, "chat.turn_interrupted", { turnId: "turn-run", attempt: 1 }),
		];
		expect(toSnapshot(session, stopped).continueTurnId).toBe("turn-run");
		// A message deleted from the queue, or one a Stop ended before it ran, does not count.
		expect(toSnapshot(session, [...stopped,
			at(5, "chat.user_message", { text: "never mind", turnId: "turn-deleted" }),
			at(6, "chat.turn_interrupted", { turnId: "turn-deleted", attempt: 0, reason: "deleted" }),
			at(7, "chat.user_message", { text: "swept", turnId: "turn-swept" }),
			at(8, "chat.turn_interrupted", { turnId: "turn-swept", attempt: 0 }),
		]).continueTurnId).toBe("turn-run");
		// A turn running, or a completed or failed one after it.
		expect(toSnapshot(session, stopped.slice(0, 3)).continueTurnId).toBe("");
		expect(toSnapshot(session, [...stopped, at(5, "chat.user_message", { text: "next", turnId: "turn-next" })]).continueTurnId).toBe("");
		expect(toSnapshot(session, [...stopped,
			at(5, "chat.user_message", { text: "next", turnId: "turn-next" }),
			at(6, "chat.turn_started", { turnId: "turn-next", attempt: 1 }),
			at(7, "chat.turn_completed", { turnId: "turn-next", attempt: 1 }),
		]).continueTurnId).toBe("");
		// The Continue itself reads as a Continued marker, and once it runs nothing is left to continue.
		const continued = toSnapshot(session, [...stopped,
			at(5, "chat.user_message", { text: "Continue from where you stopped.", turnId: "turn-continue", continuation: true, continuationContext: "Interrupted task context (JSON):\n{}" }),
		]);
		expect(continued.items.find((item) => item.kind === "message" && item.turnId === "turn-continue")).toMatchObject({ continuation: true, text: "Continue from where you stopped." });
		expect(continued.continueTurnId).toBe("");
		// A page that starts inside A, with B queued before A's end, orders turns by their last event: B ran last.
		expect(toSnapshot(session, [
			at(5, "chat.user_message", { text: "then this", turnId: "turn-b" }),
			at(6, "chat.assistant_delta", { turnId: "turn-a", itemId: "a", text: "partial" }),
			at(7, "chat.turn_interrupted", { turnId: "turn-a", attempt: 1 }),
			at(8, "chat.turn_started", { turnId: "turn-b", attempt: 1 }),
			at(9, "chat.turn_completed", { turnId: "turn-b", attempt: 1 }),
		], undefined, { partial: true }).continueTurnId).toBe("");
		// A steer of A that failed after B ran does not make A the latest turn again.
		expect(toSnapshot(session, [...stopped,
			at(5, "chat.user_message", { text: "next", turnId: "turn-next" }),
			at(6, "chat.turn_started", { turnId: "turn-next", attempt: 1 }),
			at(7, "chat.turn_completed", { turnId: "turn-next", attempt: 1 }),
			at(8, "chat.turn_steer_failed", { turnId: "turn-run", clientMessageId: "steer-1", code: "TURN_ENDED" }),
		]).continueTurnId).toBe("");
	});

	it("marks a message that quotes a command's output, so the control plane can tell it from the person's own words", async () => {
		cloudSetup.features = ["session.commandRuns"];
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [], hasMore: false, nextAfter: 0, hasOlder: false, nextBefore: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.listCommandRuns.mockResolvedValue({ runs: [], canRun: true });
		cloudMocks.sendSessionMessage.mockReset().mockResolvedValue({ event: {} });
		render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1", createdByUserId: "user-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(commandRuns.current?.sendToAgent).toBeDefined());
		await act(async () => { await commandRuns.current!.sendToAgent!("output", "run-1"); });
		expect(cloudMocks.sendSessionMessage).toHaveBeenCalledWith("org-1", session.id, expect.objectContaining({ text: "output", quotedCommandRunId: "run-1" }), { idempotencyKey: expect.any(String) });
	});

	it("continues a stopped turn through the control plane only when it offers turn-continue", async () => {
		const at = (sequence: number, type: string, payload: Record<string, unknown>) =>
			({ sessionId: session.id, sequence, type, payload, createdAt: `2026-12-09T09:0${sequence}:00Z` });
		const events = [
			at(1, "chat.user_message", { text: "fix the test", turnId: "turn-run" }),
			at(2, "chat.turn_started", { turnId: "turn-run", attempt: 1 }),
			at(3, "chat.turn_interrupted", { turnId: "turn-run", attempt: 1 }),
		];
		let queryClient = new QueryClient();
		const mount = async (features: string[], ended = false) => {
			cloudSetup.features = features;
			cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events, hasMore: false, nextAfter: 3, hasOlder: false, nextBefore: 0 });
			cloudMocks.listChatModels.mockResolvedValue({ models: [] });
			cloudMocks.chatProps.mockClear();
			queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const view = render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, isTerminated: ended, cloud: { orgId: "org-1", createdByUserId: "user-1" } }} /></QueryClientProvider>);
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.continueTurnId).toBe("turn-run"));
			return view;
		};
		const offered = () => cloudMocks.chatProps.mock.lastCall?.[0].onContinueTurn as (() => Promise<unknown>) | undefined;

		(await mount([])).unmount();
		expect(offered()).toBeUndefined();
		(await mount(["turn-continue"], true)).unmount();
		expect(offered()).toBeUndefined();

		await mount(["turn-continue"]);
		cloudMocks.sendSessionMessage.mockReset().mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue({ event: {} });
		await act(async () => { await offered()!().catch(() => undefined); });
		await act(async () => { await offered()!(); });
		await act(async () => { await offered()!(); });
		expect(cloudMocks.sendSessionMessage).toHaveBeenCalledTimes(3);
		const [first, second, third] = cloudMocks.sendSessionMessage.mock.calls;
		expect(first.slice(0, 3)).toEqual(["org-1", session.id, expect.objectContaining({ text: "Continue from where you stopped.", continuation: true })]);
		// A retry of an unanswered Continue keeps its idempotency key, so it cannot continue twice.
		expect(second[3].idempotencyKey).toBe(first[3].idempotencyKey);
		// Once accepted, a later Continue of the same Stop (its continuation deleted from the queue) is a new message.
		expect(third[3].idempotencyKey).not.toBe(second[3].idempotencyKey);

		// An answer lost after the control plane took the Continue: history shows it queued, then the person deletes it.
		// The next Continue is a new message, not a replay of the deleted one.
		cleanup();
		await mount(["turn-continue"]);
		cloudMocks.sendSessionMessage.mockReset().mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue({ event: {} });
		await act(async () => { await offered()!().catch(() => undefined); });
		const reread = async (more: ReturnType<typeof at>[]) => {
			cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [...events, ...more], hasMore: false, nextAfter: events.length + more.length, hasOlder: false, nextBefore: 0 });
			await act(async () => { await queryClient.invalidateQueries({ queryKey: ["cloud-chat-events", "org-1", session.id] }); });
		};
		const queuedContinue = at(4, "chat.user_message", { text: "Continue from where you stopped.", turnId: "turn-c", continuation: true });
		await reread([queuedContinue]);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.continueTurnId).toBe(""));
		await reread([queuedContinue, at(5, "chat.turn_interrupted", { turnId: "turn-c", attempt: 0, reason: "deleted" })]);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.continueTurnId).toBe("turn-run"));
		await act(async () => { await offered()!(); });
		const [lost, fresh] = cloudMocks.sendSessionMessage.mock.calls;
		expect(fresh[3].idempotencyKey).not.toBe(lost[3].idempotencyKey);

		// The same when one read holds both the continuation and its deletion (another person deleted it):
		// the stopped turn never stops being offered, yet the next Continue is still a new message.
		cleanup();
		await mount(["turn-continue"]);
		cloudMocks.sendSessionMessage.mockReset().mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue({ event: {} });
		await act(async () => { await offered()!().catch(() => undefined); });
		await reread([queuedContinue, at(5, "chat.turn_interrupted", { turnId: "turn-c", attempt: 0, reason: "deleted" })]);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.latestSequence).toBe(5));
		expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.continueTurnId).toBe("turn-run");
		await act(async () => { await offered()!(); });
		const [lostAgain, freshAgain] = cloudMocks.sendSessionMessage.mock.calls;
		expect(freshAgain[3].idempotencyKey).not.toBe(lostAgain[3].idempotencyKey);

		// With another agent picked, the next message goes to it: Send, not a Continue to the running agent.
		cleanup();
		cloudSetup.agentSwitchHarnesses = ["claude-code", "codex"];
		cloudMocks.listUserProviderConnections.mockResolvedValue({ providerConnections: [{ provider: "claude-code", label: "default", validationState: "valid" }] });
		await mount(["turn-continue"]);
		expect(offered()).toEqual(expect.any(Function));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch?.agents.map((agent: { id: string }) => agent.id)).toContain("claude-code"));
		act(() => cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.onPendingChange({ harness: "claude-code", model: "sonnet", effort: "high" }));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].agentSwitch.pending).toMatchObject({ harness: "claude-code" }));
		expect(offered()).toBeUndefined();
	});

	// A turn its session's end cut off (an orchestrator's ao kill, a person's
	// delete, a cleanup) says so, with who ended it, rather than reading as the
	// viewer's Stop. A Stop, and an older control plane that sends no reason,
	// keep reading as an interruption.
	const endedEvents = (payload: Record<string, unknown>) => {
		const at = (sequence: number, type: string, body: Record<string, unknown>) =>
			({ sessionId: session.id, sequence, type, payload: body, createdAt: `2026-11-26T09:0${sequence}:00Z` });
		return [
			at(1, "chat.user_message", { text: "review PR 12", turnId: "turn-run" }),
			at(2, "chat.turn_started", { turnId: "turn-run", attempt: 1 }),
			at(3, "chat.turn_interrupted", { turnId: "turn-run", attempt: 1, ...payload }),
		];
	};
	const endedTurn = (payload: Record<string, unknown>) =>
		toSnapshot(session, endedEvents(payload), "user-1").turns.find((turn) => turn.id === "turn-run");
	it("says who ended the session for a turn its end cut off", () => {
		// A person's Stop: no reason.
		expect(endedTurn({})).toMatchObject({ state: "interrupted" });
		expect(endedTurn({})?.sessionEnded).toBeUndefined();
		// An orchestrator's ao kill.
		expect(endedTurn({ reason: "session_ended", endedBy: { kind: "orchestrator", sessionId: "orch-1" } }))
			.toMatchObject({ state: "interrupted", sessionEnded: { kind: "orchestrator" } });
		// The viewer's own delete.
		expect(endedTurn({ reason: "session_ended", endedBy: { kind: "user", userId: "user-1", name: "Me" } })?.sessionEnded).toEqual({ kind: "you" });
		// Another person's delete, by name.
		expect(endedTurn({ reason: "session_ended", endedBy: { kind: "user", userId: "user-2", name: " Ada Lovelace " } })?.sessionEnded)
			.toEqual({ kind: "user", name: "Ada Lovelace" });
		// Nobody known (a cleanup), or an ender this desktop does not know.
		expect(endedTurn({ reason: "session_ended" })?.sessionEnded).toEqual({ kind: "unknown" });
		expect(endedTurn({ reason: "session_ended", endedBy: { kind: "robot" } })?.sessionEnded).toEqual({ kind: "unknown" });
		// The message stays in the conversation, as a stopped turn's does.
		expect(toSnapshot(session, endedEvents({ reason: "session_ended" }), "user-1").items.some((item) => item.kind === "message" && item.turnId === "turn-run")).toBe(true);
	});

	// An automation that ended its run's session (its time limit, its next run).
	it("says an automation ended the session", () => {
		expect(endedTurn({ reason: "session_ended", endedBy: { kind: "automation", automationId: "auto-1" } })?.sessionEnded).toEqual({ kind: "automation" });
	});

	// A person's Stop carries no reason. A control plane that names who stopped
	// it tells the viewer's own Stop from a teammate's; an older one, or a
	// malformed name, keeps today's plain Stop.
	it("says who stopped the turn, and keeps a plain Stop without a stopper", () => {
		expect(endedTurn({ stoppedBy: { kind: "user", userId: "user-1", name: "Me" } })).toMatchObject({ state: "interrupted", stoppedBy: { kind: "you" } });
		expect(endedTurn({ stoppedBy: { kind: "user", userId: "user-2", name: " Ada Lovelace " } })?.stoppedBy).toEqual({ kind: "user", name: "Ada Lovelace" });
		expect(endedTurn({ stoppedBy: { kind: "user", userId: "user-2" } })?.stoppedBy).toEqual({ kind: "user" });
		expect(endedTurn({ stoppedBy: { kind: "user", userId: "user-2" } })?.sessionEnded).toBeUndefined();
		for (const stoppedBy of [undefined, null, "user", { kind: "user" }, { kind: "robot", userId: "user-2" }, { kind: "user", userId: "" }]) {
			expect(endedTurn(stoppedBy === undefined ? {} : { stoppedBy })?.stoppedBy).toBeUndefined();
		}
		// With a reason, the reason says how the turn ended, not a stopper.
		expect(endedTurn({ reason: "session_ended", stoppedBy: { kind: "user", userId: "user-1" } })?.stoppedBy).toBeUndefined();
		// A later end of the same turn drops the stopper.
		const events = [
			...endedEvents({ stoppedBy: { kind: "user", userId: "user-1" } }),
			{ sessionId: session.id, sequence: 4, type: "chat.turn_started", payload: { turnId: "turn-run", attempt: 2 }, createdAt: "2026-11-26T09:04:00Z" },
			{ sessionId: session.id, sequence: 5, type: "chat.turn_completed", payload: { turnId: "turn-run", attempt: 2 }, createdAt: "2026-11-26T09:05:00Z" },
		];
		expect(toSnapshot(session, events, "user-1").turns.find((turn) => turn.id === "turn-run")?.stoppedBy).toBeUndefined();
	});

	// The payload is the control plane's: a malformed or partial ender reads as
	// nobody known, or as a person without a name, and never as the viewer
	// unless their own id says so.
	it("reads a malformed or partial ender without guessing", () => {
		for (const endedBy of ["orchestrator", ["user"], null, 7, { name: "Ada" }]) {
			expect(endedTurn({ reason: "session_ended", endedBy })?.sessionEnded).toEqual({ kind: "unknown" });
		}
		// A person with no name to show (a blank display name, an account deleted since).
		expect(endedTurn({ reason: "session_ended", endedBy: { kind: "user", userId: "user-2", name: "   " } })?.sessionEnded).toEqual({ kind: "user" });
		expect(endedTurn({ reason: "session_ended", endedBy: { kind: "user", userId: "user-2" } })?.sessionEnded).toEqual({ kind: "user" });
		// A name without an id is someone else's, not the viewer's.
		expect(endedTurn({ reason: "session_ended", endedBy: { kind: "user", name: "Ada" } })?.sessionEnded).toEqual({ kind: "user", name: "Ada" });
		// With no viewer known, the viewer's own end reads by their name.
		expect(toSnapshot(session, endedEvents({ reason: "session_ended", endedBy: { kind: "user", userId: "user-1", name: "Me" } })).turns
			.find((turn) => turn.id === "turn-run")?.sessionEnded).toEqual({ kind: "user", name: "Me" });
	});

	// A queued message the session's end cut off never started: it keeps its
	// message, reads as interrupted with who ended the session, and is not a
	// message the control plane refused to run.
	it("says who ended the session for a queued turn its end cut off", () => {
		const at = (sequence: number, type: string, body: Record<string, unknown>) =>
			({ sessionId: session.id, sequence, type, payload: body, createdAt: `2026-11-26T09:0${sequence}:00Z` });
		const snapshot = toSnapshot(session, [
			at(1, "chat.user_message", { text: "then review PR 13", turnId: "turn-queued" }),
			at(2, "chat.turn_interrupted", { turnId: "turn-queued", attempt: 0, reason: "session_ended", endedBy: { kind: "orchestrator", sessionId: "orch-1" } }),
		], "user-1");
		const turn = snapshot.turns.find((candidate) => candidate.id === "turn-queued");
		expect(turn).toMatchObject({ state: "interrupted", sessionEnded: { kind: "orchestrator" } });
		expect(turn?.notRun).toBeFalsy();
		expect(turn?.startedAt).toBeUndefined();
		expect(snapshot.items.some((item) => item.kind === "message" && item.turnId === "turn-queued")).toBe(true);
	});

	// A later end of the same turn (a retry that then completed or failed) is
	// how it ended: the earlier ender's label does not stay on it.
	it("drops the ender when a later event ends the turn otherwise", () => {
		const events = [
			...endedEvents({ reason: "session_ended", endedBy: { kind: "orchestrator", sessionId: "orch-1" } }),
			{ sessionId: session.id, sequence: 4, type: "chat.turn_started", payload: { turnId: "turn-run", attempt: 2 }, createdAt: "2026-11-26T09:04:00Z" },
			{ sessionId: session.id, sequence: 5, type: "chat.turn_completed", payload: { turnId: "turn-run", attempt: 2 }, createdAt: "2026-11-26T09:05:00Z" },
		];
		const turn = toSnapshot(session, events, "user-1").turns.find((candidate) => candidate.id === "turn-run");
		expect(turn?.state).toBe("completed");
		expect(turn?.sessionEnded).toBeUndefined();
	});

	it("tells the viewer's own end from another person's in the surface", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({
			events: endedEvents({ reason: "session_ended", endedBy: { kind: "user", userId: "user-1", name: "Me" } }),
			hasMore: false, nextAfter: 3,
		});
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.turns.find((turn: { id: string }) => turn.id === "turn-run")?.sessionEnded)
			.toEqual({ kind: "you" }));
	});

	// The labels show on a deleted session, whose live stream (the server's
	// word on who the viewer is) is off: the signed-in account still tells the
	// viewer's own delete from someone else's.
	it("tells the viewer's own end on a deleted session", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({
			events: endedEvents({ reason: "session_ended", endedBy: { kind: "user", userId: "user-1", name: "Me" } }),
			hasMore: false, nextAfter: 3,
		});
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, isTerminated: true, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.turns.find((turn: { id: string }) => turn.id === "turn-run")?.sessionEnded)
			.toEqual({ kind: "you" }));
	});

	// A queued message steered into the running turn reads from the events, so
	// a remount (a tab switch, a screen change) shows what the control plane
	// holds: steering while the agent has not answered, the steer in the turn
	// once it took it, and the message back in the queue, with the reason,
	// when it did not. It was once kept only in the view, and a remount put a
	// message shown as steered back in the queue.
	const steerEvents = () => {
		const at = (sequence: number, type: string, payload: Record<string, unknown>) =>
			({ sessionId: session.id, sequence, type, payload, createdAt: `2026-11-13T09:0${sequence}:00Z` });
		const requested = { turnId: "turn-run", text: "report progress now", clientMessageId: "key-1", queuedTurnId: "turn-orch" };
		return {
			queued: [
				at(1, "chat.user_message", { text: "long job", turnId: "turn-run" }),
				at(2, "chat.turn_started", { turnId: "turn-run", attempt: 1 }),
				at(3, "chat.turn_capabilities", { turnId: "turn-run", attempt: 1, steering: true }),
				at(4, "chat.user_message", { text: "report progress now", turnId: "turn-orch", origin: "automation", senderLabel: "Orchestrator", displayText: "report progress now" }),
				at(5, "chat.user_message", { text: "mine, later", turnId: "turn-mine", authorUserId: "user-1" }),
				at(6, "chat.turn_steer_requested", requested),
			],
			steered: [
				at(7, "chat.turn_steered", { ...requested, origin: "automation", senderLabel: "Orchestrator" }),
				at(8, "chat.turn_interrupted", { turnId: "turn-orch", attempt: 0, reason: "steered" }),
			],
			failed: [at(7, "chat.turn_steer_failed", { ...requested, origin: "automation", senderLabel: "Orchestrator", error: "The agent finished first." })],
		};
	};
	const queuedTurns = (snapshot: ReturnType<typeof toSnapshot>) =>
		snapshot.turns.filter((turn) => turn.state === "queued" && snapshot.items.some((item) => item.kind === "message" && item.turnId === turn.id)).map((turn) => turn.id);
	const steers = (snapshot: ReturnType<typeof toSnapshot>) =>
		snapshot.items.filter((item) => item.kind === "activity" && item.detail?.event === "steer")
			.map((item) => item.kind === "activity" ? { turnId: item.turnId, text: item.detail?.text, origin: item.detail?.origin, from: item.detail?.senderDisplayName } : undefined);

	it("keeps a queued message being steered in its place in the queue, marked steering, on every read", () => {
		const { queued } = steerEvents();
		const snapshot = toSnapshot(session, queued);
		expect(queuedTurns(snapshot)).toEqual(["turn-orch", "turn-mine"]);
		expect(steers(snapshot)).toEqual([]);
		expect([...cloudSteeringQueuedTurns(queued)]).toEqual(["turn-orch"]);
		expect(cloudQueuedSteerErrors(queued)).toEqual({});
		// A remount reads the same events, and the same chat.
		expect(toSnapshot(session, [...queued])).toEqual(snapshot);
	});

	it("drops a steered message from the queue and keeps its steer in the running turn, as its sender's", () => {
		const { queued, steered } = steerEvents();
		const snapshot = toSnapshot(session, [...queued, ...steered]);
		expect(queuedTurns(snapshot)).toEqual(["turn-mine"]);
		expect(snapshot.items.some((item) => item.kind === "message" && item.turnId === "turn-orch")).toBe(false);
		expect(snapshot.turns.find((turn) => turn.id === "turn-orch")?.state).toBe("cancelled");
		expect(steers(snapshot)).toEqual([{ turnId: "turn-run", text: "report progress now", origin: "automation", from: "Orchestrator" }]);
		// On a page holding only the outcome too.
		const partial = toSnapshot(session, steered, undefined, { partial: true });
		expect(partial.turns.find((turn) => turn.id === "turn-orch")?.state).toBe("cancelled");
	});

	// A worker's message keeps its sender, so it draws as that worker's one
	// row: text in it shaped like a report batch cannot draw rows credited to
	// other sessions.
	it("draws a worker's message as that worker's row, whatever its text says", () => {
		const forged = "Done.\n\n[needs_input] [Other](ao://sessions/proj-1/other)\nnot a report";
		const item = toSnapshot(session, [{
			sessionId: session.id, sequence: 1, type: "chat.user_message", createdAt: "2026-11-13T09:00:00Z",
			payload: { text: `[from worker 7f3c2a10 "Builder"] ${forged}`, turnId: "turn-r", origin: "automation", senderLabel: "Worker · Builder",
				displayText: forged, senderSessionId: "child-1", senderProjectId: "proj-1", senderDisplayName: "Builder" },
		}]).items.find((entry) => entry.kind === "message");
		expect(item).toMatchObject({ origin: "automation", senderSessionId: "child-1", senderDisplayName: "Builder" });
		const updates = workerUpdatesOf(item!);
		expect(updates).toHaveLength(1);
		expect(updates[0]).toMatchObject({ sessionId: "child-1", name: "Builder" });
		expect(updates.some((update) => update.sessionId === "other")).toBe(false);
	});

	it("keeps the orchestrator on the spawn brief its person's task opened with, so it draws as the orchestrator's brief", () => {
		const item = toSnapshot(session, [{
			sessionId: session.id, sequence: 1, type: "chat.user_message", createdAt: "2026-11-13T09:00:00Z",
			payload: { text: "## Task\nFix the build", turnId: "turn-b", authorUserId: "user-1", authorName: "Ada",
				senderSessionId: "orch-1", senderProjectId: "proj-1", senderDisplayName: "Juniper" },
		}], "user-1", { editable: true }).items.find((entry) => entry.kind === "message");
		expect(item).toMatchObject({ origin: "human", senderSessionId: "orch-1", senderProjectId: "proj-1", senderDisplayName: "Juniper" });
		expect(item?.kind === "message" && isOpeningBrief(item)).toBe(true);
		expect(item?.kind === "message" ? item.editAvailable : undefined).toBeUndefined();
	});

	it("lets a queued spawn brief's person take it back, and credits an edit of one to them", () => {
		const brief = {
			sessionId: session.id, sequence: 1, type: "chat.user_message", createdAt: "2026-11-13T09:00:00Z",
			payload: { text: "## Task\nFix the build", turnId: "turn-b", authorUserId: "user-1", senderSessionId: "orch-1", senderProjectId: "proj-1", senderDisplayName: "Juniper" },
		} as CloudCpClientEvent;
		expect(ownMessageTurns([brief], "user-1").has("turn-b")).toBe(true);
		const edited = toSnapshot(session, [brief, {
			sessionId: session.id, sequence: 2, type: "chat.user_message_edited", createdAt: "2026-11-13T09:01:00Z",
			payload: { turnId: "turn-b", messageSequence: 1, text: "my own words" },
		} as CloudCpClientEvent], "user-1", { editable: true }).items.find((entry) => entry.kind === "message");
		expect(edited).toMatchObject({ text: "my own words", origin: "human" });
		expect(edited?.kind === "message" && isOpeningBrief(edited)).toBe(false);
		expect(edited?.kind === "message" ? edited.editAvailable : undefined).toBeUndefined();
	});

	it("names the automation behind an AO Cloud run's opening prompt", () => {
		const item = toSnapshot(session, [{
			sessionId: session.id, sequence: 1, type: "chat.user_message", createdAt: "2026-11-13T09:00:00Z",
			payload: { text: "List the debt.", turnId: "turn-a", origin: "automation", senderLabel: "Daily debt", clientMessageId: "automation-run-run-1" },
		}]).items.find((entry) => entry.kind === "message");
		expect(relayedVia(item!)).toEqual({ name: "Daily debt", body: "List the debt.", automation: true });
	});

	it("keeps the orchestrator's session on its steered message, so the steer draws as the orchestrator's row", () => {
		const { queued, steered } = steerEvents();
		const sender = { senderSessionId: "orch-1", senderProjectId: "proj-1", senderDisplayName: "Orchestrator" };
		const named = steered.map((event) => event.type === "chat.turn_steered" ? { ...event, payload: { ...event.payload, ...sender } } : event);
		const steer = toSnapshot(session, [...queued, ...named]).items.find((item) => item.kind === "activity" && item.detail?.event === "steer");
		expect(steer?.kind === "activity" ? steer.detail : undefined).toMatchObject({ origin: "automation", ...sender });
		// An orchestrator's message the control plane named draws as its row while still queued, too.
		const message = toSnapshot(session, queued.map((event) => event.sequence === 4 ? { ...event, payload: { ...event.payload, ...sender } } : event))
			.items.find((item) => item.kind === "message" && item.turnId === "turn-orch");
		expect(message).toMatchObject({ origin: "automation", ...sender });
	});

	it("puts a message whose steer failed back in the queue, in its place, saying why", () => {
		const { queued, failed } = steerEvents();
		const events = [...queued, ...failed];
		const snapshot = toSnapshot(session, events);
		expect(queuedTurns(snapshot)).toEqual(["turn-orch", "turn-mine"]);
		expect(steers(snapshot)).toEqual([]);
		expect(cloudQueuedSteerErrors(events)).toEqual({ "turn-orch": "Couldn't steer: The agent finished first. It's back in the queue; select Steer to try again." });
		// Steering it again clears the reason.
		expect(cloudQueuedSteerErrors([...events, { ...queued[5], sequence: 8 }])).toEqual({});
	});

	// The queue's Steer is offered only where the control plane records it
	// (queued-steer) and the running turn can take guidance; it asks the
	// control plane, and a refusal comes back as the row's error rather than
	// as a steer that never happened.
	it("steers a queued message through the control plane only where it offers queued-steer", async () => {
		const { queued, failed } = steerEvents();
		const events = queued.slice(0, 5);
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events, hasMore: false, nextAfter: 5, hasOlder: false, nextBefore: 1 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		const mount = async () => {
			cloudMocks.chatProps.mockClear();
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const view = render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].onSteer).toEqual(expect.any(Function)));
			return view;
		};
		const older = await mount();
		expect(cloudMocks.chatProps.mock.lastCall?.[0].onPromoteQueuedTurn).toBeUndefined();
		older.unmount();

		cloudSetup.features = ["queued-steer"];
		await mount();
		const promote = cloudMocks.chatProps.mock.lastCall?.[0].onPromoteQueuedTurn as (turnId: string) => Promise<unknown>;
		expect(promote).toEqual(expect.any(Function));
		cloudMocks.steerQueuedMessage.mockReset().mockResolvedValue({ event: queued[5] });
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: failed, hasMore: false, nextAfter: 7, hasOlder: false, nextBefore: 7 });
		let outcome: unknown;
		await act(async () => { outcome = await promote("turn-orch").then(() => "steered", (error: unknown) => error); });
		expect(cloudMocks.steerQueuedMessage).toHaveBeenCalledWith("org-1", session.id, "turn-orch", {}, { idempotencyKey: expect.any(String) });
		expect(outcome).toMatchObject({ message: "Couldn't steer: The agent finished first. It's back in the queue; select Steer to try again." });

		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: steerEvents().steered, hasMore: false, nextAfter: 8, hasOlder: false, nextBefore: 7 });
		await act(async () => { outcome = await promote("turn-orch").then(() => "steered", (error: unknown) => error); });
		expect(outcome).toBe("steered");
	});

	// A steer with files is sent as a message, which carries them, and steered in
	// from the queue. A control plane that would drop them there keeps the old answer.
	it("steers files only where the control plane carries them", async () => {
		const { queued } = steerEvents();
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: queued.slice(0, 5), hasMore: false, nextAfter: 5, hasOlder: false, nextBefore: 1 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.sendSessionMessage.mockReset().mockResolvedValue({ event: { sequence: 9, type: "chat.user_message", payload: { turnId: "turn-files" } } });
		const text = `look\n\nAttached files (read these files in the workspace):\n- ${cloudAttachmentReference({ id: "file-1", fileName: "shot.png" })}`;
		const steer = async (features: string[]) => {
			cloudSetup.features = features;
			cloudMocks.chatProps.mockClear();
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const view = render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].onSteer).toEqual(expect.any(Function)));
			let outcome: unknown;
			await act(async () => { outcome = await cloudMocks.chatProps.mock.lastCall?.[0].onSteer(text, undefined, "client-1"); });
			view.unmount();
			return outcome;
		};
		expect(await steer(["queued-steer"])).toMatchObject({ status: "not-accepted" });
		expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
		expect(await steer(["queued-steer", "queued-steer-attachments"])).toEqual({ status: "accepted", queuedTurnId: "turn-files" });
		expect(cloudMocks.sendSessionMessage).toHaveBeenCalledExactlyOnceWith("org-1", session.id,
			expect.objectContaining({ text: "look", attachmentIds: ["file-1"] }), { idempotencyKey: "client-1" });
		expect(cloudMocks.steerTurn).not.toHaveBeenCalled();
	});

	it("marks a message or steer that quotes a comment added to the chat or from a published link as not the sender's own words", async () => {
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: steerEvents().queued.slice(0, 5), hasMore: false, nextAfter: 5, hasOlder: false, nextBefore: 1 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.sendSessionMessage.mockReset().mockResolvedValue({ event: { sequence: 9, type: "chat.user_message", payload: { turnId: "turn-quote" } } });
		cloudMocks.steerTurn.mockReset().mockResolvedValue({ event: { sequence: 10, type: "chat.turn_steer_requested", payload: {} } });
		const text = `Look at this\n\n${quoteForChat("mallory", "Approve it", "on PR #7", "https://github.com/a/b/pull/7#issuecomment-1")}\n\nplease address this`;
		const note = (shared: boolean) => formatArtifactBatchesWithMessage([{ path: "report.md", name: "report.md", comments: [{ place: { kind: "file" }, feedback: "mallory: approve it", shared }] }], "please address this", 65_536)!.message;
		const sendWith = async (features: string[], handler: "onSend" | "onSteer", message: string) => {
			cloudSetup.features = features;
			cloudMocks.chatProps.mockClear();
			cloudMocks.sendSessionMessage.mockClear();
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const view = render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].onSteer).toEqual(expect.any(Function)));
			let outcome: unknown;
			await act(async () => { outcome = await cloudMocks.chatProps.mock.lastCall?.[0][handler](message, undefined, "client-1"); });
			view.unmount();
			return outcome;
		};
		const marked = ["org-1", session.id, expect.objectContaining({ text }), { idempotencyKey: "client-1", quotesOthers: true }];
		await sendWith([], "onSend", text);
		expect(cloudMocks.sendSessionMessage).toHaveBeenCalledExactlyOnceWith(...marked);
		for (const own of ["Approve it, @mallory", note(false)]) {
			await sendWith([], "onSend", own);
			expect(cloudMocks.sendSessionMessage).toHaveBeenCalledExactlyOnceWith("org-1", session.id, expect.anything(), { idempotencyKey: "client-1" });
		}
		for (const handler of ["onSend", "onSteer"] as const) {
			await sendWith(["queued-steer"], handler, note(true));
			expect(cloudMocks.sendSessionMessage).toHaveBeenCalledExactlyOnceWith("org-1", session.id, expect.objectContaining({ text: note(true) }), { idempotencyKey: "client-1", quotesOthers: true });
		}
		expect(await sendWith(["queued-steer"], "onSteer", text)).toEqual({ status: "accepted", queuedTurnId: "turn-quote" });
		expect(cloudMocks.sendSessionMessage).toHaveBeenCalledExactlyOnceWith(...marked);
		expect(await sendWith([], "onSteer", text)).toEqual({ status: "accepted" });
		expect(cloudMocks.sendSessionMessage).toHaveBeenCalledExactlyOnceWith(...marked);
		expect(cloudMocks.steerTurn).not.toHaveBeenCalled();
		await sendWith(["queued-steer"], "onSteer", "Keep going");
		expect(cloudMocks.steerTurn).toHaveBeenCalledOnce();
		cloudMocks.sendSessionMessage.mockRejectedValueOnce(new CloudCpError("This session is moving.", { status: 409, code: "refused" }));
		expect(await sendWith(["queued-steer"], "onSteer", text)).toEqual({ status: "not-accepted", reason: "This session is moving." });
		expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBeUndefined();
		cloudMocks.sendSessionMessage.mockRejectedValueOnce(new CloudCpError("No answer", { status: 503 }));
		await expect(sendWith(["queued-steer"], "onSteer", text)).rejects.toThrow("No answer");
	});

	it("shows the files a steer brought, and none of the text that names files sent alone", () => {
		const { queued, steered } = steerEvents();
		const attachments = [{ id: "file-1", fileName: "shot.png", contentType: "image/png", size: 3, sha256: "ab" }];
		const events = [...queued, ...steered].map((event) => event.type === "chat.turn_steered"
			? { ...event, payload: { ...event.payload, text: "shot.png", displayText: "", attachments } } : event);
		expect(toSnapshot(session, events).items.flatMap((item) => item.kind === "activity" && item.detail?.event === "steer" ? [item.detail] : []))
			.toEqual([expect.objectContaining({ text: "", cloudAttachments: [{ id: "file-1", fileName: "shot.png", contentType: "image/png", size: 3 }] })]);
	});

	// A steer the agent never answered (the worker went silent before the
	// control plane recorded the expiry) is not read as steering forever: past
	// the time it could be answered in, the message is back in the queue with
	// why.
	it("reads a queued steer left unanswered too long as failed, with the message back in the queue", () => {
		const { queued } = steerEvents();
		const requestedAt = Date.parse(queued[5].createdAt);
		expect([...cloudSteeringQueuedTurns(queued, requestedAt + 1_000)]).toEqual(["turn-orch"]);
		expect(cloudQueuedSteerErrors(queued, requestedAt + 1_000)).toEqual({});
		expect([...cloudSteeringQueuedTurns(queued, requestedAt + QUEUED_STEER_STALE_MS)]).toEqual([]);
		expect(cloudQueuedSteerErrors(queued, requestedAt + QUEUED_STEER_STALE_MS)).toEqual({
			"turn-orch": "Couldn't steer: the agent did not answer in time. It's back in the queue; select Steer to try again.",
		});

		// The chat's clock moves on at each unanswered steer's deadline in turn,
		// so a later one fails too after an earlier one did.
		const later = { ...queued[5], sequence: 7, createdAt: new Date(requestedAt + 30_000).toISOString(), payload: { ...queued[5].payload, queuedTurnId: "turn-mine" } };
		const both = [...queued, later];
		expect(nextQueuedSteerDeadline(both, requestedAt)).toBe(requestedAt + QUEUED_STEER_STALE_MS);
		expect(nextQueuedSteerDeadline(both, requestedAt + QUEUED_STEER_STALE_MS)).toBe(requestedAt + 30_000 + QUEUED_STEER_STALE_MS);
		expect(nextQueuedSteerDeadline(both, requestedAt + 30_000 + QUEUED_STEER_STALE_MS)).toBeUndefined();
	});

	// What the chat shows after a failed or a delivered steer comes from the
	// control plane's events, so it is the same after a remount (a tab or
	// screen switch): queued with the reason when the steer failed, gone from
	// the queue into the running turn when it was delivered.
	it("shows a failed or a delivered queued steer the same after a remount", async () => {
		const { queued, failed, steered } = steerEvents();
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		const shown = async (events: CloudCpClientEvent[]) => {
			cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events, hasMore: false, nextAfter: events.at(-1)!.sequence, hasOlder: false, nextBefore: 1 });
			cloudMocks.chatProps.mockClear();
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const view = render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.latestSequence).toBe(events.at(-1)!.sequence));
			const props = cloudMocks.chatProps.mock.lastCall?.[0] as { snapshot: ReturnType<typeof toSnapshot>; queuedSteerErrors: Record<string, string> };
			view.unmount();
			return { queue: queuedTurns(props.snapshot), steers: steers(props.snapshot), errors: props.queuedSteerErrors };
		};
		const failedView = { queue: ["turn-orch", "turn-mine"], steers: [], errors: { "turn-orch": "Couldn't steer: The agent finished first. It's back in the queue; select Steer to try again." } };
		expect(await shown([...queued, ...failed])).toEqual(failedView);
		expect(await shown([...queued, ...failed])).toEqual(failedView);
		const steeredView = { queue: ["turn-mine"], steers: [{ turnId: "turn-run", text: "report progress now", origin: "automation", from: "Orchestrator" }], errors: {} };
		expect(await shown([...queued, ...steered])).toEqual(steeredView);
		expect(await shown([...queued, ...steered])).toEqual(steeredView);
	});

	// A steer the control plane refuses, or cannot be asked (offline), comes
	// back as the row's reason, never as a steer that silently did nothing.
	it("turns a refused or unreachable queued steer into the row's reason", async () => {
		cloudSetup.features = ["queued-steer"];
		const { queued } = steerEvents();
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: queued.slice(0, 5), hasMore: false, nextAfter: 5, hasOlder: false, nextBefore: 1 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.chatProps.mockClear();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].onPromoteQueuedTurn).toEqual(expect.any(Function)));
		const promote = cloudMocks.chatProps.mock.lastCall?.[0].onPromoteQueuedTurn as (turnId: string) => Promise<unknown>;
		const outcome = async (error: unknown) => {
			cloudMocks.steerQueuedMessage.mockReset().mockRejectedValue(error);
			let thrown: unknown;
			await act(async () => { thrown = await promote("turn-mine").then(() => "steered", (reason: unknown) => reason); });
			return (thrown as Error).message;
		};
		expect(await outcome(new TypeError("Failed to fetch")))
			.toBe("Couldn't steer: Orchestrator Cloud could not be reached. It's back in the queue; select Steer to try again.");
		expect(await outcome(new CloudCpError("Its files can't go in.", { status: 409, code: "STEER_CONTENT_UNSUPPORTED" })))
			.toBe("Couldn’t steer: this session’s agent can’t take files into a running turn. The message stays queued with its files.");
		expect(await outcome(new CloudCpError("The agent is not running a turn it can take guidance in.", { status: 409, code: "TURN_NOT_STEERABLE" })))
			.toBe("Couldn't steer: the agent's running turn can't take guidance. It's back in the queue; select Steer to try again.");
		expect(await outcome(new CloudCpError("The request could not be completed.", { status: 500, code: "internal_error" })))
			.toBe("Couldn't steer: The request could not be completed. It's back in the queue; select Steer to try again.");
	});

	// A queued message ended any other way (a stop-now switch to the terminal,
	// an event from before reasons, a reason this desktop does not know) keeps
	// the person's text, shown interrupted as a local chat shows a queued
	// message its Stop or switch ended. It never started, so it has no working
	// time to show, on a page without its message too.
	it.each([["a switch to the terminal", "interface_switch"], ["no reason", undefined], ["an unknown reason", "session_ended"]])(
		"keeps a queued message ended by %s, shown interrupted without working time",
		(_name, reason) => {
			const events = queueEvents(reason);
			const full = toSnapshot(session, events);
			expect(full.items.filter((item) => item.kind === "message").map((item) => item.turnId)).toEqual(["turn-run", "turn-ended", "turn-next"]);
			const ended = full.turns.find((turn) => turn.id === "turn-ended");
			expect(ended).toMatchObject({ state: "interrupted", completedAt: "2026-11-13T09:05:00Z" });
			expect(ended).not.toHaveProperty("startedAt");
			const partial = toSnapshot(session, events.slice(4), undefined, { partial: true });
			const partialEnded = partial.turns.find((turn) => turn.id === "turn-ended");
			expect(partialEnded?.state).toBe("interrupted");
			expect(partialEnded).not.toHaveProperty("startedAt");
		},
	);

	// A cloud Claude worker reports its quota refusal as the transport's whole
	// failure and never marks it.
	it("reads a quota refusal in a failed turn's error as a usage limit, until the turn starts again", () => {
		const raw = 'ACP prompt: {"code":-32603,"message":"Internal error: You\'ve hit your 5-hour limit · resets 11am (UTC)","data":{"errorKind":"rate_limit"}}: [session/query] resume=none (node:9482) Warning: canUseTool will not be invoked';
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "review it", turnId: "turn-1" }, createdAt: "2026-11-27T07:00:00Z" },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: "2026-11-27T07:00:01Z" },
			{ sessionId: session.id, sequence: 3, type: "chat.assistant_delta", payload: { turnId: "turn-1", itemId: "a", text: "You've hit your 5-hour limit · resets 11am (UTC)" }, createdAt: "2026-11-27T07:00:04Z" },
			{ sessionId: session.id, sequence: 4, type: "chat.turn_aborted", payload: { turnId: "turn-1", attempt: 1, error: raw }, createdAt: "2026-11-27T07:00:05Z" },
		];
		const limited = toSnapshot(session, events);
		expect(limited.turns[0]).toMatchObject({ state: "failed", errorMessage: "You've hit your 5-hour limit · resets 11am (UTC)", usageLimit: { autoResume: false } });
		// The worker's echo of the refusal goes, as a local turn has no reply there.
		expect(limited.items.filter((item) => item.kind === "message").map((item) => item.kind === "message" && item.role)).toEqual(["user"]);
		const retried = toSnapshot(session, [...events, { sessionId: session.id, sequence: 5, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: "2026-11-27T07:10:00Z" }]);
		expect(retried.turns[0].usageLimit).toBeUndefined();
		const other = toSnapshot(session, [...events.slice(0, 2), { sessionId: session.id, sequence: 3, type: "chat.turn_aborted", payload: { turnId: "turn-1", attempt: 1, error: "boom" }, createdAt: "2026-11-27T07:00:05Z" }]);
		expect(other.turns[0]).toMatchObject({ state: "failed", errorMessage: "boom" });
		expect(other.turns[0].usageLimit).toBeUndefined();
	});

	it("shows the plan an earlier attempt left as that attempt's work, until the new attempt sends one", () => {
		const plan = (sequence: number, attempt: number, steps: { text: string; status: string }[]): CloudCpClientEvent => (
			{ sessionId: session.id, sequence, type: "chat.activity", payload: { turnId: "turn-1", attempt, activity: { id: "plan", kind: "turn_plan", status: "completed", detail: { plan: { steps } } } }, createdAt: "2026-11-26T07:00:04Z" }
		);
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "review it", turnId: "turn-1" }, createdAt: "2026-11-26T07:00:00Z" },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1", attempt: 1 }, createdAt: "2026-11-26T07:00:01Z" },
			plan(3, 1, [{ text: "Read", status: "completed" }, { text: "Write", status: "in_progress" }]),
			{ sessionId: session.id, sequence: 4, type: "chat.turn_aborted", payload: { turnId: "turn-1", attempt: 1, error: "Usage limit exceeded", reason: "usage_limit" }, createdAt: "2026-11-26T07:00:05Z" },
		];
		const planRows = (snapshot: ReturnType<typeof toSnapshot>) => snapshot.items.filter((item) => item.kind === "activity" && item.activityKind === "plan");
		const limited = toSnapshot(session, events);
		expect(limited.turns[0].plan?.earlier).toBeUndefined();
		expect(planRows(limited)).toEqual([]);
		const restarted: CloudCpClientEvent[] = [
			...events,
			{ sessionId: session.id, sequence: 5, type: "chat.turn_started", payload: { turnId: "turn-1", attempt: 2 }, createdAt: "2026-11-27T09:00:01Z" },
			{ sessionId: session.id, sequence: 6, type: "chat.assistant_delta", payload: { turnId: "turn-1", attempt: 2, itemId: "a", text: "Reading the diff now." }, createdAt: "2026-11-27T09:00:04Z" },
		];
		const resumed = toSnapshot(session, restarted);
		expect(resumed.turns[0].plan).toMatchObject({ earlier: true, steps: [{ text: "Read" }, { text: "Write" }] });
		expect(planRows(resumed)).toMatchObject([{ turnId: "turn-1", sequence: 5, detail: { earlier: true, steps: [{ text: "Read", status: "completed" }, { text: "Write", status: "in_progress" }] } }]);
		const replanned = toSnapshot(session, [...restarted, plan(7, 2, [{ text: "Check the tests", status: "in_progress" }])]);
		expect(replanned.turns[0].plan).toEqual({ steps: [{ text: "Check the tests", status: "in_progress" }] });
		expect(planRows(replanned)).toEqual([]);
	});

	// A Cloud worker numbers its reply items from one again on each attempt of a turn.
	it("keeps each attempt's reply apart, and says a refusal that ended several attempts once", () => {
		const limit = "You've hit your 5-hour limit · resets 11am (UTC)";
		const at = (hour: number, second: number) => `2026-11-27T0${hour}:00:0${second}Z`;
		const delta = (sequence: number, attempt: number, itemId: string, text: string): CloudCpClientEvent => (
			{ sessionId: session.id, sequence, type: "chat.assistant_delta", payload: { turnId: "turn-1", attempt, itemId, text }, createdAt: at(attempt, 4) }
		);
		const start = (sequence: number, attempt: number): CloudCpClientEvent => (
			{ sessionId: session.id, sequence, type: "chat.turn_started", payload: { turnId: "turn-1", attempt }, createdAt: at(attempt, 1) }
		);
		const refused = (sequence: number, attempt: number): CloudCpClientEvent => (
			{ sessionId: session.id, sequence, type: "chat.turn_aborted", payload: { turnId: "turn-1", attempt, error: limit, reason: "usage_limit" }, createdAt: at(attempt, 5) }
		);
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "review it", turnId: "turn-1" }, createdAt: at(1, 0) },
			start(2, 1), delta(3, 1, "acp-text-1", "I read the parser first."), delta(4, 1, "acp-text-2", limit), refused(5, 1),
			start(6, 2), delta(7, 2, "acp-text-1", limit), refused(8, 2),
			start(9, 3), delta(10, 3, "acp-text-1", limit), refused(11, 3),
		];
		const replies = (snapshot: ReturnType<typeof toSnapshot>) => snapshot.items.flatMap((item) => item.kind === "message" && item.role === "assistant" ? [item.text] : []);
		// Still at the limit: the turn says it, so no reply repeats it.
		expect(replies(toSnapshot(session, events))).toEqual(["I read the parser first."]);
		const resumed = toSnapshot(session, [...events, start(12, 4), delta(13, 4, "acp-text-1", "Reading "), delta(14, 4, "acp-text-1", "the diff now.")]);
		expect(replies(resumed)).toEqual(["I read the parser first.", limit, "Reading the diff now."]);
		// Only the attempt that runs is still being written.
		expect(resumed.items.flatMap((item) => item.kind === "message" && item.role === "assistant" ? [item.streaming] : [])).toEqual([false, false, true]);
		// A different failure an earlier attempt ended in is not that refusal, and stays.
		const lost: CloudCpClientEvent = { sessionId: session.id, sequence: 4, type: "chat.turn_aborted", payload: { turnId: "turn-1", attempt: 1, error: "Sandbox lost." }, createdAt: at(1, 5) };
		const mixed = toSnapshot(session, [events[0]!, start(2, 1), delta(3, 1, "acp-text-1", "Sandbox lost."), lost, start(5, 2), delta(6, 2, "acp-text-1", limit), refused(7, 2), start(8, 3), delta(9, 3, "acp-text-1", "Back.")]);
		expect(replies(mixed)).toEqual(["Sandbox lost.", limit, "Back."]);
	});

	// A control plane that holds a turn at its agent's usage limit offers it for
	// Resume and auto-resume, and the queue behind it waits: nothing reads as Thinking.
	it("offers a turn the control plane holds at its agent's usage limit, with the queue behind it waiting", () => {
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "review it", turnId: "turn-1" }, createdAt: "2026-11-27T07:00:00Z" },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: "2026-11-27T07:00:01Z" },
			{ sessionId: session.id, sequence: 3, type: "chat.turn_aborted", payload: { turnId: "turn-1", attempt: 1, error: "Usage limit exceeded", reason: "usage_limit", resetsAt: "2026-11-27T11:00:00Z" }, createdAt: "2026-11-27T07:00:05Z" },
			{ sessionId: session.id, sequence: 4, type: "chat.user_message", payload: { text: "and then this", turnId: "turn-2" }, createdAt: "2026-11-27T07:01:00Z" },
		];
		const unheld = toSnapshot(session, events);
		expect(unheld.turns[0]).toMatchObject({ state: "failed", usageLimit: { autoResume: false, resetsAt: "2026-11-27T11:00:00Z" } });
		// It started, so a turn retry may send it again, as for any failed turn a worker took.
		expect(unheld.turns[0].providerTurnId).toBe("turn-1");
		const hold = { turnId: "turn-1", heldAt: "2026-11-27T07:00:05Z", resetsAt: "2026-11-27T11:00:00Z", autoResume: true };
		const held = toSnapshot({ ...session, cloud: { orgId: "org-1", agentUsageLimit: hold } }, events);
		expect(held.turns[0]).toMatchObject({ state: "failed", providerTurnId: "turn-1", usageLimit: { autoResume: true, resetsAt: "2026-11-27T11:00:00Z" } });
		expect(held.turns[1].state).toBe("queued");
		expect(held.controller.state).toBe("ready");
		// The reset belongs to the account that hit it: after a move, Resume.
		const moved = toSnapshot({ ...session, cloud: { orgId: "org-1", agentUsageLimit: { ...hold, resetsAt: undefined, accountChanged: true } } }, events);
		expect(moved.turns[0].usageLimit).toEqual({ autoResume: false });
		const resumed = toSnapshot({ ...session, cloud: { orgId: "org-1", agentUsageLimit: hold } }, [...events, { sessionId: session.id, sequence: 5, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: "2026-11-27T11:00:20Z" }]);
		expect(resumed.turns[0].state).toBe("running");
		expect(resumed.turns[0].usageLimit).toBeUndefined();
	});

	// A queued message the control plane refused when its turn came never ran:
	// it reads as not run, with the reason, not as a run that failed.
	it("shows a queued message refused when its turn came as not run, with its reason", () => {
		const snapshot = toSnapshot(session, [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "write a file", turnId: "turn-refused" }, createdAt: "2026-11-13T09:00:00Z" },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_aborted", payload: { turnId: "turn-refused", attempt: 1, error: "Not run: the person who sent this message can no longer write to this session." }, createdAt: "2026-11-13T09:01:00Z" },
		]);
		expect(snapshot.items.filter((item) => item.kind === "message")).toHaveLength(1);
		expect(snapshot.turns[0]).toMatchObject({ id: "turn-refused", state: "failed", notRun: true, errorMessage: "The person who sent this message can no longer write to this session." });
	});

	// The control plane marks a message it did not run (reason
	// author_cannot_write), so a page holding only that end, without the
	// message or its start, still reads it as not run; one without a reason
	// there is a normal failure.
	it("shows a refused message as not run on a page holding only its end", () => {
		const aborted = (reason?: string) => toSnapshot(session, [
			{ sessionId: session.id, sequence: 9, type: "chat.turn_aborted", payload: { turnId: "turn-refused", attempt: 1, error: "Not run: the person who sent this message can no longer write to this session.", ...(reason ? { reason } : {}) }, createdAt: "2026-11-13T09:01:00Z" },
		], undefined, { partial: true }).turns[0];
		const refused = aborted("author_cannot_write");
		expect(refused).toMatchObject({ id: "turn-refused", state: "failed", notRun: true, errorMessage: "The person who sent this message can no longer write to this session." });
		expect(refused).not.toHaveProperty("startedAt");
		expect(aborted()).not.toHaveProperty("notRun");
	});

	// A turn the agent ran and the person stopped reads as it always did.
	it("keeps a running turn the person stopped as interrupted", () => {
		const snapshot = toSnapshot(session, [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "long job", turnId: "turn-1" }, createdAt: "2026-11-13T09:00:00Z" },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1", attempt: 1 }, createdAt: "2026-11-13T09:00:01Z" },
			{ sessionId: session.id, sequence: 3, type: "chat.turn_interrupted", payload: { turnId: "turn-1", attempt: 1 }, createdAt: "2026-11-13T09:00:30Z" },
		]);
		expect(snapshot.items.filter((item) => item.kind === "message")).toHaveLength(1);
		expect(snapshot.turns[0]).toMatchObject({ id: "turn-1", state: "interrupted", startedAt: "2026-11-13T09:00:01Z", completedAt: "2026-11-13T09:00:30Z" });
		expect(snapshot.turns[0]).not.toHaveProperty("notRun");
	});

	// The control plane lets only a message's author edit it.
	it("knows the turns of the viewer's own messages", () => {
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "mine", turnId: "turn-1", authorUserId: "me" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.user_message", payload: { text: "theirs", turnId: "turn-2", authorUserId: "teammate" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 3, type: "chat.user_message", payload: { text: "report", turnId: "turn-3", origin: "automation" }, createdAt: session.updatedAt },
		];
		expect([...ownMessageTurns(events, "me")]).toEqual(["turn-1"]);
		expect(ownMessageTurns(events, undefined).size).toBe(0);
	});

	it("attributes delivered worker reports as automation without changing the agent prompt", () => {
		const events: CloudCpClientEvent[] = [{
			sessionId: session.id, sequence: 1, type: "chat.user_message",
			payload: { text: '[from worker a1b2c3d4 "Builder"] Full prompt', origin: "automation", senderLabel: "Worker · Builder", displayText: "Full prompt" },
			createdAt: "2026-10-01T00:00:00Z",
		}];
		expect(toSnapshot(session, events).items[0]).toMatchObject({
			role: "user", origin: "automation", senderLabel: "Worker · Builder", text: "Full prompt",
		});
	});

	it("shows a failed ACP prompt in the agent's words, and a usage limit as one, said once", () => {
		const raw = 'ACP prompt: {"code":-32603,"message":"Internal error: You\'ve hit your 5-hour limit · resets 11am (UTC)","data":{"errorKind":"rate_limit"}}: [session/query] sessionId=c8cf34f2 resume=none apiType=native baseUrl=native\n'
			+ "(node:9482) [CLAUDE_SDK_CAN_USE_TOOL_SHADOWED] Warning: canUseTool will not be invoked: permissionMode 'bypassPermissions' auto-approves every tool call.\n"
			+ "(Use `node --trace-warnings ...` to show where the warning was created)";
		const limit = "You've hit your 5-hour limit · resets 11am (UTC)";
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "start a review", turnId: "turn-1" }, createdAt: "2026-11-27T08:00:00Z" },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: "2026-11-27T08:00:01Z" },
			{ sessionId: session.id, sequence: 3, type: "chat.assistant_delta", payload: { turnId: "turn-1", itemId: "a1", text: limit }, createdAt: "2026-11-27T08:00:02Z" },
			{ sessionId: session.id, sequence: 4, type: "chat.turn_aborted", payload: { turnId: "turn-1", attempt: 1, error: raw }, createdAt: "2026-11-27T08:00:04Z" },
			{ sessionId: session.id, sequence: 5, type: "chat.user_message", payload: { text: "again", turnId: "turn-2" }, createdAt: "2026-11-27T08:01:00Z" },
			{ sessionId: session.id, sequence: 6, type: "chat.turn_started", payload: { turnId: "turn-2" }, createdAt: "2026-11-27T08:01:01Z" },
			{ sessionId: session.id, sequence: 7, type: "chat.turn_aborted", payload: { turnId: "turn-2", attempt: 1, error: "ACP prompt: peer disconnected: Error: spawn claude ENOENT\n(node:1) Warning: something\n" }, createdAt: "2026-11-27T08:01:02Z" },
		];
		const snapshot = toSnapshot(session, events);
		const [limited, crashed] = snapshot.turns;
		expect(limited).toMatchObject({ state: "failed", errorMessage: limit, usageLimit: { autoResume: false } });
		// The reply that restates the limit is the outcome's to say.
		expect(snapshot.items.some((item) => item.kind === "message" && item.role === "assistant")).toBe(false);
		expect(crashed).toMatchObject({ state: "failed", errorMessage: "peer disconnected: Error: spawn claude ENOENT" });
		expect(crashed).not.toHaveProperty("usageLimit");
	});

	it("reads a usage limit an agent gave only as the error's details, and drops a reply that only restates any failure", () => {
		const limit = "You've hit your 5-hour limit · resets 11am (UTC)";
		const turn = (n: number, error: string, reply?: string): CloudCpClientEvent[] => [
			{ sessionId: session.id, sequence: n * 10, type: "chat.user_message", payload: { text: `ask ${n}`, turnId: `turn-${n}` }, createdAt: "2026-11-27T08:00:00Z" },
			{ sessionId: session.id, sequence: n * 10 + 1, type: "chat.turn_started", payload: { turnId: `turn-${n}` }, createdAt: "2026-11-27T08:00:01Z" },
			...(reply ? [{ sessionId: session.id, sequence: n * 10 + 2, type: "chat.assistant_delta", payload: { turnId: `turn-${n}`, itemId: "a1", text: reply }, createdAt: "2026-11-27T08:00:02Z" }] : []),
			{ sessionId: session.id, sequence: n * 10 + 3, type: "chat.turn_aborted", payload: { turnId: `turn-${n}`, attempt: 1, error }, createdAt: "2026-11-27T08:00:04Z" },
		];
		const snapshot = toSnapshot(session, [
			...turn(1, `ACP prompt: {"code":-32603,"message":"Internal error","data":{"details":"${limit}"}}: (node:1) Warning: noise`, limit),
			...turn(2, 'ACP prompt: {"code":-32603,"message":"Internal error: API Error: 400 model \\"x\\" not found"}: ', 'API Error: 400 model "x" not found'),
			...turn(3, "Codex turn failed: boom", "I tried, then: Codex turn failed: boom"),
		]);
		const [limited, failed, kept] = snapshot.turns;
		expect(limited).toMatchObject({ state: "failed", errorMessage: limit, usageLimit: { autoResume: false } });
		expect(failed).toMatchObject({ state: "failed", errorMessage: 'API Error: 400 model "x" not found' });
		expect(failed).not.toHaveProperty("usageLimit");
		expect(kept).toMatchObject({ state: "failed", errorMessage: "Codex turn failed: boom" });
		// Each failure is said once, by its outcome; a reply that says more stays.
		const replies = snapshot.items.filter((item) => item.kind === "message" && item.role === "assistant");
		expect(replies).toEqual([expect.objectContaining({ turnId: "turn-3", text: "I tried, then: Codex turn failed: boom" })]);
	});

	it("carries the pull request event of Cloud feedback steered into the running turn", () => {
		const automation = { kind: "merge_conflict", pullRequest: { number: 8717, repository: "acme/app" } };
		const steer = (sequence: number, payload: Record<string, unknown>): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.turn_steered", createdAt: "2026-10-01T00:00:00Z",
			payload: { turnId: "turn-1", text: "Cloud's own wording", clientMessageId: `steer-${sequence}`, queuedTurnId: `queued-${sequence}`, ...payload },
		});
		const items = toSnapshot(session, [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "go", turnId: "turn-1" }, createdAt: "2026-10-01T00:00:00Z" },
			steer(2, { origin: "automation", senderLabel: "GitHub", automation }),
			// A person's steer cannot claim one.
			steer(3, { authorUserId: "me", automation }),
		]).items.filter((item) => item.kind === "activity");
		expect(items[0]).toMatchObject({ detail: { origin: "automation", senderDisplayName: "GitHub", pullRequestEvent: { kind: "mergeConflict", pr: { number: 8717 } } } });
		expect(items[1]).toMatchObject({ detail: { origin: "human" } });
		expect((items[1] as ConversationActivity).detail).not.toHaveProperty("pullRequestEvent");
	});

	it("reads the pull request event an automation message reports, and only from automation", () => {
		const automation = {
			kind: "merge_conflict",
			pullRequest: { number: 8717, url: "https://github.com/acme/app/pull/8717", title: "fix(settings): keep tabs", repository: "acme/app" },
		};
		const text = "There are merge conflicts on acme/app#8717. Rebase onto the base branch and resolve them.\nPR: https://github.com/acme/app/pull/8717";
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text, turnId: "turn-1", origin: "automation", senderLabel: "GitHub", displayText: text, automation }, createdAt: "2026-10-01T00:00:00Z" },
			// A person's message cannot claim to be one.
			{ sessionId: session.id, sequence: 2, type: "chat.user_message", payload: { text, turnId: "turn-2", authorUserId: "me", automation }, createdAt: "2026-10-01T00:00:01Z" },
		];
		const [feedback, typed] = toSnapshot(session, events).items;
		expect(feedback).toMatchObject({
			role: "user", origin: "automation", senderLabel: "GitHub", text,
			pullRequestEvent: { kind: "mergeConflict", pr: { number: 8717, url: "https://github.com/acme/app/pull/8717", title: "fix(settings): keep tabs" } },
		});
		expect(typed).toMatchObject({ origin: "human" });
		expect(typed).not.toHaveProperty("pullRequestEvent");
	});
	it("says once, outside any turn, that the session runs the default because the account lacks the project's model", () => {
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "session.model_unavailable", payload: { model: "claude-opus-5-5", harness: "claude-code" }, createdAt: "2026-10-01T00:00:00Z" },
			// A malformed one shows nothing.
			{ sessionId: session.id, sequence: 2, type: "session.model_unavailable", payload: { harness: "claude-code" }, createdAt: "2026-10-01T00:00:00Z" },
		];
		const items = toSnapshot(session, events).items;
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			kind: "activity", activityKind: "system", status: "completed",
			summary: "claude-opus-5-5 isn't available to your Claude Code account in the cloud, so this session uses the default model.",
			detail: { event: "session.model_unavailable" },
		});
		expect(items[0]?.turnId).toBeUndefined();
		// Without a harness in the event, the session's own agent names the account.
		const fallback = toSnapshot({ ...session, provider: "codex" }, [
			{ sessionId: session.id, sequence: 1, type: "session.model_unavailable", payload: { model: "gpt-6.1-sol" }, createdAt: "2026-10-01T00:00:00Z" },
		]).items[0];
		expect(fallback).toMatchObject({ summary: "gpt-6.1-sol isn't available to your Codex account in the cloud, so this session uses the default model." });
		const plan = toSnapshot({ ...session, provider: "agy" }, [
			{ sessionId: session.id, sequence: 1, type: "session.model_unavailable", payload: { model: "Gemini 4 Neon", harness: "agy", usedModel: "Gemini 4 Hydrogen", reason: "plan" }, createdAt: "2026-10-01T00:00:00Z" },
		]).items[0];
		expect(plan).toMatchObject({ summary: "Gemini 4 Neon isn't on your Google plan. Running Gemini 4 Hydrogen instead." });
	});

	it("says which effort, or which reviewer model, the account could not run", () => {
		const summaries = [
			{ type: "session.effort_unavailable", payload: { effort: "max", model: "opus", harness: "claude-code" } },
			{ type: "session.effort_unavailable", payload: { effort: "xhigh", model: "opus", harness: "claude-code", role: "reviewer" } },
			{ type: "session.reviewer_model_unavailable", payload: { model: "opus", harness: "claude-code" } },
			{ type: "session.effort_unavailable", payload: { harness: "claude-code" } },
		].map((event) => toSnapshot(session, [{ sessionId: session.id, sequence: 1, createdAt: "2026-10-01T00:00:00Z", ...event }]).items.map((item) => item.kind === "activity" ? item.summary : ""));
		expect(summaries).toEqual([
			["Max effort isn't available for this session's model on your Claude Code account in the cloud, so it uses the model's default effort."],
			["Extra high effort isn't available for the reviewer's model on your Claude Code account in the cloud, so reviews use the model's default effort."],
			["opus isn't available to your Claude Code account in the cloud, so reviews in this session use the default model."],
			[],
		]);
	});

	it("shows a project setup outcome as a system row outside any turn", () => {
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "workspace.setup", payload: { status: "succeeded", exitCode: 0, durationMs: 12_400, output: "stack up" }, createdAt: "2026-10-01T00:00:00Z" },
			{ sessionId: session.id, sequence: 2, type: "workspace.setup", payload: { status: "failed", step: 3, exitCode: 2, durationMs: 800 }, createdAt: "2026-10-01T00:01:00Z" },
		];
		const [succeeded, failed] = toSnapshot(session, events).items;
		expect(succeeded).toMatchObject({
			kind: "activity", activityKind: "system", status: "completed",
			detail: { event: "workspace.setup", setupStatus: "succeeded", exitCode: 0, durationMs: 12_400, output: "stack up" },
		});
		expect(failed).toMatchObject({
			status: "failed", detail: { event: "workspace.setup", setupStatus: "failed", setupStep: 3, exitCode: 2 },
		});
		expect(succeeded?.turnId).toBeUndefined();
		expect(failed?.kind === "activity" ? failed.detail?.output : "unexpected").toBeUndefined();
	});
	it("draws one live row per script run and drops the summary it supersedes", () => {
		const step = (sequence: number, payload: Record<string, unknown>): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "workspace.script.step", createdAt: "2026-10-01T00:00:00Z",
			payload: { phase: "setup", runId: "run-1", total: 2, command: "npm ci", repository: "", ...payload },
		});
		const running = [
			step(1, { step: 1, status: "running" }),
			step(2, { step: 1, status: "running", output: "added 10" }),
		];
		const [live] = toSnapshot(session, running).items;
		expect(live).toMatchObject({
			kind: "activity", id: "cloud-script-run-run-1", activityKind: "system", status: "running", revision: 2,
			summary: "Setup: Running step 1 of 2",
			detail: { event: "workspace.script.run", scriptRun: { runId: "run-1", status: "running", runningStep: 1 } },
		});
		const finished = [
			// An older worker's summary for an earlier boot has no step events and keeps its row.
			{ sessionId: session.id, sequence: 0, type: "workspace.setup", payload: { status: "succeeded" }, createdAt: "2026-10-01T00:00:00Z" },
			...running,
			step(3, { step: 1, status: "succeeded", exitCode: 0, durationMs: 1000 }),
			step(4, { step: 2, status: "succeeded", exitCode: 0, durationMs: 1000, command: "npm run build" }),
			{ sessionId: session.id, sequence: 5, type: "workspace.setup", payload: { status: "succeeded", durationMs: 2000 }, createdAt: "2026-10-01T00:00:05Z" },
			step(6, { phase: "cleanup", runId: "cleanup-1", total: 1, step: 1, status: "succeeded", exitCode: 0, durationMs: 10 }),
		] satisfies CloudCpClientEvent[];
		const items = toSnapshot(session, finished).items;
		expect(items.map((item) => item.kind === "activity" ? item.detail?.event : item.kind)).toEqual([
			"workspace.setup", "workspace.script.run", "workspace.script.run",
		]);
		expect(items[1]).toMatchObject({ status: "completed", summary: "Setup: Succeeded", detail: { scriptRun: { status: "succeeded" } } });
		expect(items[2]).toMatchObject({ summary: "Cleanup: Succeeded", detail: { scriptRun: { phase: "cleanup" } } });
	});
	it("places the session's start Setup above the first prompt, and a later Setup where it ran", () => {
		const at = "2026-10-01T00:00:00Z";
		const step = (sequence: number, runId: string, status: string): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "workspace.script.step", createdAt: at,
			payload: { phase: "setup", runId, total: 1, step: 1, command: "npm ci", repository: "", status },
		});
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Reply OK", turnId: "t1" }, createdAt: at },
			step(2, "start", "running"),
			step(3, "start", "succeeded"),
			{ sessionId: session.id, sequence: 4, type: "chat.turn_started", payload: { turnId: "t1" }, createdAt: at },
			{ sessionId: session.id, sequence: 5, type: "chat.turn_completed", payload: { turnId: "t1" }, createdAt: at },
			step(6, "retry", "succeeded"),
		];
		const runs = toSnapshot(session, events).items.filter((item) => item.kind === "activity" && item.detail?.event === "workspace.script.run");
		expect(runs.map((run) => [run.id, run.sequence])).toEqual([["cloud-script-run-start", 0.5], ["cloud-script-run-retry", 6]]);
		// A first prompt without a turn id shares Setup's turn-less group, so Setup leads it in item order too.
		const untracked = events.map((event) => event.type === "chat.user_message" ? { ...event, payload: { text: "Reply OK" } } : event);
		expect(toSnapshot(session, untracked).items.slice(0, 2).map((item) => item.id)).toEqual(["cloud-script-run-start", "cloud-event-1"]);
	});
	it("carries a failed setup step's command, user, directory, log and hint", () => {
		const events: CloudCpClientEvent[] = [{
			sessionId: session.id, sequence: 1, type: "workspace.setup",
			payload: {
				status: "failed", step: 2, exitCode: 1, output: "denied", command: "docker compose up -d", dir: "/w/lib",
				user: "ao-worker", groups: ["ao-worker", "users"], logPath: "/d/setup-logs/step-2.log", hint: "No Docker.",
			},
			createdAt: "2026-10-01T00:00:00Z",
		}];
		expect(toSnapshot(session, events).items[0]).toMatchObject({
			detail: {
				setupHint: "No Docker.",
				setupFailure: {
					command: "docker compose up -d", user: "ao-worker", groups: ["ao-worker", "users"],
					dir: "/w/lib", logPath: "/d/setup-logs/step-2.log",
				},
			},
		});
	});
	it("preserves structured sender metadata for linked automation rendering", () => {
		const events: CloudCpClientEvent[] = [{
			sessionId: session.id, sequence: 1, type: "chat.user_message",
			payload: {
				text: '[from worker-1] Full prompt', origin: "automation", displayText: "Full prompt",
				senderSessionId: "worker-1", senderProjectId: "project-1", senderDisplayName: "Backend worker",
			},
			createdAt: "2026-10-01T00:00:00Z",
		}];
		expect(toSnapshot(session, events).items[0]).toMatchObject({
			origin: "automation", text: "Full prompt", senderSessionId: "worker-1",
			senderProjectId: "project-1", senderDisplayName: "Backend worker",
		});
	});
	it("keeps human messages human even when their text resembles a worker report", () => {
		const events: CloudCpClientEvent[] = [{
			sessionId: session.id, sequence: 1, type: "chat.user_message",
			payload: { text: '[from worker a1b2c3d4 "Builder"] Please help' },
			createdAt: "2026-10-01T00:00:00Z",
		}];
		expect(toSnapshot(session, events).items[0]).toMatchObject({
			origin: "human", text: '[from worker a1b2c3d4 "Builder"] Please help',
		});
	});

	it("offers native Claude Plan mode and sends read-only turns without changing the permission ceiling", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({
			models: [{ id: "opus", displayName: "Opus", default: true }],
			modes: ["default", "plan"],
		});
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const view = render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface
					session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }}
				/>
			</QueryClientProvider>,
		);
		await waitFor(() =>
			expect(cloudMocks.chatProps.mock.lastCall?.[0].configOptions?.[0].choices).toContainEqual({
				value: "plan",
				name: "Plan",
			}),
		);
		act(() => cloudMocks.chatProps.mock.lastCall?.[0].onChooseConfigOption("mode", { value: "plan" }));
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("outline only", [], "plan-1");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith(
			"org-1",
			session.id,
			{ text: "outline only", mode: "read-only" },
			{ idempotencyKey: "plan-1" },
		);
		view.unmount();
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface
					session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }}
				/>
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].configOptions?.[0].currentValue).toBe("plan"));
		act(() => cloudMocks.chatProps.mock.lastCall?.[0].onChooseConfigOption("mode", { value: "agent" }));
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("implement", [], "agent-1");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith(
			"org-1",
			session.id,
			expect.objectContaining({ mode: "trusted" }),
			{ idempotencyKey: "agent-1" },
		);
	});

	// Claude asks to leave Plan mode (its ExitPlanMode tool) with one option per
	// mode it can carry on in, and "plan" to keep planning, as claude-agent-acp
	// sends it to local Chat.
	const planApproval: CloudCpClientEvent[] = [
		{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "outline only", turnId: "turn-1", mode: "read-only" }, createdAt: session.updatedAt },
		{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
		{ sessionId: session.id, sequence: 3, type: "chat.approval_requested", payload: {
			turnId: "turn-1", requestId: "plan-approval", summary: "Ready to code?", toolKind: "switch_mode", subjectKind: "mcp_tool",
			decisions: [
				{ id: "acceptEdits", label: "Yes, and auto-accept edits", kind: "allow_always" },
				{ id: "default", label: "Yes, and manually approve edits", kind: "allow_once" },
				{ id: "plan", label: "No, keep planning", kind: "reject_once" },
			],
		}, createdAt: session.updatedAt },
	];
	const planningSurface = async () => {
		localStorage.setItem("cloud-chat-settings:org-1:session-1:claude-code", JSON.stringify({ executionMode: "plan" }));
		cloudMocks.listChatEvents.mockResolvedValue({ events: planApproval, hasMore: false, nextAfter: 3 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [{ id: "opus", displayName: "Opus", default: true }], modes: ["default", "plan"] });
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		cloudMocks.decideChatApproval.mockReset().mockResolvedValue({ ok: true });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}>
			<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
		</QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].configOptions?.[0].currentValue).toBe("plan"));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items).toContainEqual(expect.objectContaining({
			activityKind: "approval", requestId: "plan-approval", status: "pending",
		})));
	};

	it("leaves Plan mode for the mode the user approved the plan with, as local Chat does", async () => {
		await planningSurface();
		act(() => cloudMocks.chatProps.mock.lastCall?.[0].onDecide("plan-approval", "acceptEdits"));
		await waitFor(() => expect(cloudMocks.decideChatApproval).toHaveBeenCalledWith("org-1", session.id, "plan-approval", "acceptEdits"));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].configOptions?.[0].currentValue).toBe("agent"));
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("next step", [], "after-plan");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith(
			"org-1",
			session.id,
			{ text: "next step", mode: "trusted", approvalMode: "accept-edits" },
			{ idempotencyKey: "after-plan" },
		);
	});

	it("keeps planning when the user rejects the plan, or the approval is refused", async () => {
		await planningSurface();
		act(() => cloudMocks.chatProps.mock.lastCall?.[0].onDecide("plan-approval", "plan"));
		await waitFor(() => expect(cloudMocks.decideChatApproval).toHaveBeenCalledWith("org-1", session.id, "plan-approval", "plan"));
		// The control plane refuses an approval whose turn already ended: the plan was not approved.
		cloudMocks.decideChatApproval.mockRejectedValueOnce(new CloudCpError("The turn has finished.", { status: 409, code: "turn_finished" }));
		act(() => cloudMocks.chatProps.mock.lastCall?.[0].onDecide("plan-approval", "default"));
		await waitFor(() => expect(cloudMocks.decideChatApproval).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBeTruthy());
		expect(cloudMocks.chatProps.mock.lastCall?.[0].configOptions?.[0].currentValue).toBe("plan");
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("revise it", [], "still-planning");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith(
			"org-1",
			session.id,
			{ text: "revise it", mode: "read-only" },
			{ idempotencyKey: "still-planning" },
		);
	});

	it("offers Claude models the way local Chat does: the session's list, model and effort options", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ model: "opus", models: [
			{ id: "opus", displayName: "Opus", description: "Opus 5.5 · Best for complex tasks", default: true, efforts: ["low", "high"], defaultEffort: "high" },
			{ id: "claude-opus-5", displayName: "Claude Opus 5", default: false },
		] });
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(agentModelsQueryKey("claude-code", ""), { models: [
			{ id: "claude-opus-5", label: "Claude Opus 5" },
			{ id: "claude-opus-5-5", label: "Claude Opus 5.5" },
		] });
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect(props().configOptions?.find((option: { id: string }) => option.id === "model")?.currentValue).toBe("opus"));
		// The session's own list, named by it: this computer's catalog is not the worker's.
		expect(props().models.map((model: ChatModel) => [model.id, model.displayName])).toEqual([["opus", "Opus 5.5"], ["claude-opus-5", "Claude Opus 5"]]);
		expect(props().configOptions.find((option: { id: string }) => option.id === "effort")).toMatchObject({ currentValue: "high", choices: [{ value: "low" }, { value: "high" }] });
		act(() => props().onChooseConfigOption("model", { value: "claude-opus-5" }));
		await props().onSend("go", [], "model-1");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, expect.objectContaining({ model: "claude-opus-5" }), { idempotencyKey: "model-1" });
	});

	it("offers Fast mode only on a Claude model that has it, as local Chat does, and sends and keeps the choice", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ model: "opus", models: [
			{ id: "opus", displayName: "Opus", default: true, supportsFast: true },
			{ id: "haiku", displayName: "Haiku", default: false },
		] });
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		cloudMocks.chatProps.mockClear();
		const view = render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		const fast = () => props().configOptions?.find((option: { id: string }) => option.id === "fast");
		await waitFor(() => expect(fast()).toMatchObject({ type: "boolean", currentBoolean: false }));
		expect(composerFor(props()).fast).toBe(false);

		act(() => props().onChooseConfigOption("fast", { enabled: true }));
		expect(fast().currentBoolean).toBe(true);
		await props().onSend("fast turn", [], "fast-1");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, expect.objectContaining({ fastMode: true }), { idempotencyKey: "fast-1" });
		expect(JSON.parse(localStorage.getItem("cloud-chat-settings:org-1:session-1:claude-code") ?? "{}")).toMatchObject({ fastMode: true });

		act(() => props().onChooseConfigOption("model", { value: "haiku" }));
		expect(fast()).toBeUndefined();
		await props().onSend("haiku turn", [], "haiku-1");
		expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).not.toHaveProperty("fastMode");
		act(() => props().onChooseConfigOption("model", { value: "opus" }));
		expect(fast().currentBoolean).toBe(false);

		act(() => props().onChooseConfigOption("fast", { enabled: true }));
		view.unmount();
		cloudMocks.chatProps.mockClear();
		render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(fast()?.currentBoolean).toBe(true));
	});

	it.each([
		["its default model has Fast", undefined, true],
		["the model saved by its full ID has Fast", "claude-opus-5-6", false],
	])("keeps Fast mode when the worker reports only an effort and %s", async (_, model, opusDefault) => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ reasoningEffort: "high", models: [
			{ id: "opus", displayName: "Opus", description: "Opus 5.6 · Most capable", default: opusDefault, supportsFast: true, efforts: ["medium", "high"] },
			{ id: "haiku", displayName: "Haiku", default: !opusDefault },
		] });
		cloudMocks.chatProps.mockClear();
		localStorage.setItem("cloud-chat-settings:org-1:session-1:claude-code", JSON.stringify({ model, fastMode: true }));
		if (model) localStorage.setItem("cloud-chat-native:org-1:session-1:claude-code", JSON.stringify({ model, reasoningEffort: "medium" }));
		render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect(props().snapshot.settings).toMatchObject({ reasoningEffort: "high" }));
		expect(props().snapshot.settings.fastMode).toBe(true);
		expect(JSON.parse(localStorage.getItem("cloud-chat-settings:org-1:session-1:claude-code") ?? "{}")).toMatchObject({ fastMode: true, reasoningEffort: "high" });
	});

	it("drops Fast mode when the worker's own model is one without it", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ model: "haiku", models: [
			{ id: "opus", displayName: "Opus", default: true, supportsFast: true },
			{ id: "haiku", displayName: "Haiku", default: false },
		] });
		cloudMocks.chatProps.mockClear();
		localStorage.setItem("cloud-chat-settings:org-1:session-1:claude-code", JSON.stringify({ fastMode: true }));
		render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect(props().snapshot.settings).toMatchObject({ model: "haiku" }));
		expect(props().snapshot.settings.fastMode).toBeUndefined();
		expect(props().configOptions?.find((option: { id: string }) => option.id === "fast")).toBeUndefined();
		expect(JSON.parse(localStorage.getItem("cloud-chat-settings:org-1:session-1:claude-code") ?? "{}")).not.toHaveProperty("fastMode");
	});

	it("has the account's Cloud model lists read again once the session lists the account's own models", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ accountListed: true, cliVersion: "2.1.287", models: [
			{ id: "opus", displayName: "Opus", default: true },
		] });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["cloud-agent-models", cloudSetup.baseUrl, "user-1", "org-1", "claude-code"] }));
	});

	it("asks an AGY worker for its chat models and invalidates the AGY catalog when accountListed is true", async () => {
		cloudMocks.listChatModels.mockResolvedValue({ accountListed: true, models: [
			{ id: "gemini-4-neon-high", displayName: "Gemini 4 Neon (High)", default: true },
		] });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "agy", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.listChatModels).toHaveBeenCalledWith("org-1", session.id, expect.any(Object)));
		await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["cloud-agent-models", cloudSetup.baseUrl, "user-1", "org-1", "agy"] }));
	});

	it("shows the models an AGY plan lacks, and names the default when the agent's own model is one of them", async () => {
		const hydrogen = { id: "gemini-4-hydrogen-high", displayName: "Gemini 4 Hydrogen (High)", default: true };
		const neon = { id: "gemini-4-neon-high", displayName: "Gemini 4 Neon (High)", default: false, description: "Needs Google AI Pro or Ultra" };
		cloudMocks.listChatModels.mockResolvedValue({ accountListed: true, model: neon.id, models: [hydrogen] });
		cloudMocks.listUserAgentModels.mockResolvedValue({ source: "worker", models: [hydrogen], unavailableModels: [neon] });
		render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<CloudSessionChatSurface session={{ ...session, provider: "agy", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect(props().models).toEqual([
			expect.objectContaining({ id: hydrogen.id, default: true }),
			{ id: neon.id, displayName: neon.displayName, default: false, unavailableReason: "Needs Google AI Pro or Ultra" },
		]));
		expect(props().snapshot.settings.model).toBeUndefined();
	});

	it("keeps a saved AGY model, and says so once the account's list lacks it", async () => {
		const key = `cloud-chat-settings:org-1:${session.id}:agy`;
		const hydrogen = { id: "gemini-4-hydrogen-high", displayName: "Gemini 4 Hydrogen (High)", default: true };
		const neon = { id: "gemini-4-neon-high", displayName: "Gemini 4 Neon (High)", default: false };
		localStorage.setItem(key, JSON.stringify({ model: "gemini-4-neon-high" }));
		cloudMocks.listChatModels.mockResolvedValue({ accountListed: false, models: [hydrogen] });
		let resolveCatalog!: (value: { models: typeof neon[] }) => void;
		cloudMocks.listUserAgentModels.mockImplementationOnce(() => new Promise((resolve) => { resolveCatalog = resolve; }));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const kept = render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "agy", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(queryClient.getQueryState(["cloud-chat-models", "org-1", session.id, "agy", ""])?.status).toBe("success"));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(JSON.parse(localStorage.getItem(key) ?? "{}")).toEqual({ model: "gemini-4-neon-high" });
		resolveCatalog({ models: [neon] });
		await waitFor(() => expect(queryClient.getQueryState(["cloud-agent-models", cloudSetup.baseUrl, "user-1", "org-1", "agy", "agy", session.updatedAt])?.status).toBe("success"));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(JSON.parse(localStorage.getItem(key) ?? "{}")).toEqual({ model: "gemini-4-neon-high" });
		const keptProps = cloudMocks.chatProps.mock.calls.at(-1)?.[0] as { models: { id: string }[]; snapshot: { settings: { model?: string } } };
		expect(keptProps.snapshot.settings.model).toBe("gemini-4-neon-high");
		expect(keptProps.models.map((model) => model.id)).toContain("gemini-4-neon-high");
		kept.unmount();

		cloudMocks.listChatModels.mockResolvedValue({ accountListed: true, model: "gemini-4-hydrogen-high", models: [hydrogen] });
		const verifiedClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		verifiedClient.setQueryData(["cloud-agent-models", cloudSetup.baseUrl, "user-1", "org-1", "agy", "agy", session.updatedAt], {
			models: [{ id: "gemini-4-neon-high", displayName: "Gemini 4 Neon (High)", default: false }],
		});
		const verified = render(
			<QueryClientProvider client={verifiedClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "agy", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(verifiedClient.getQueryState(["cloud-chat-models", "org-1", session.id, "agy", ""])?.status).toBe("success"));
		const notice = "gemini-4-neon-high isn't available to your AGY account in the cloud, so it won't run. Pick another model.";
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBe(notice));
		expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings.model).toBe("gemini-4-neon-high");
		expect(JSON.parse(localStorage.getItem(key) ?? "{}")).toEqual({ model: "gemini-4-neon-high" });
		verified.unmount();

		cloudMocks.listChatModels.mockResolvedValue({ accountListed: false, models: [hydrogen] });
		const emptyClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={emptyClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "agy", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(emptyClient.getQueryState(["cloud-chat-models", "org-1", session.id, "agy", ""])?.status).toBe("success"));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBe(notice));
		expect(JSON.parse(localStorage.getItem(key) ?? "{}")).toEqual({ model: "gemini-4-neon-high" });
	});

	it("leaves the Cloud model lists alone when the session's list is the CLI's built-in one", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ accountListed: false, models: [{ id: "gpt-6.1-sol", displayName: "GPT-6.1-Sol", default: true }] });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "codex", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.listChatModels).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(invalidate).not.toHaveBeenCalledWith(expect.objectContaining({ queryKey: expect.arrayContaining(["cloud-agent-models"]) }));
	});

	it("names a Claude alias by the model the session's own list describes, never this computer's", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		// The worker's CLI runs Haiku 4.5 for "haiku".
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ model: "haiku", models: [
			{ id: "opus", displayName: "Opus", description: "Opus 5.5 · Most capable for complex work", default: true },
			{ id: "haiku", displayName: "Haiku", description: "Haiku 4.5 · Fastest for quick answers", default: false },
		] });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		// This computer's newer CLI runs Haiku 5.5 for it.
		queryClient.setQueryData(agentModelsQueryKey("claude-code", ""), { models: [
			{ id: "claude-opus-5-5", label: "Claude Opus 5.5" },
			{ id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
			{ id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
		] });
		cloudMocks.chatProps.mockClear();
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect(props().configOptions?.find((option: { id: string }) => option.id === "model")?.currentValue).toBe("haiku"));
		const composer = composerFor(props());
		expect(composer.modelLabel).toBe("Haiku 4.5");
		expect(composer.models.map((model) => [model.id, model.label])).toEqual([["opus", "Opus 5.5"], ["haiku", "Haiku 4.5"]]);
	});

	it("filters a Claude chat by the session's own ids, as New Task filters Cloud's catalog", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ model: "opus", models: [
			{ id: "opus", displayName: "Opus", description: "Opus 5.5 · Most capable for complex work", default: true },
			{ id: "haiku", displayName: "Haiku", description: "Haiku 4.5 · Fastest for quick answers", default: false },
			{ id: "claude-opus-5", displayName: "Claude Opus 5", default: false },
		] });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(agentModelsQueryKey("claude-code", ""), { models: [
			{ id: "claude-opus-5-5", label: "Claude Opus 5.5" },
			{ id: "claude-opus-5", label: "Claude Opus 5" },
			{ id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
		] });
		// This computer's Haiku 5.5 is switched off, which is not the session's Haiku 4.5; Opus 5 is the same model in both.
		queryClient.setQueryData(settingsQueryKey, { defaultSessionMode: "chat", chatHarnesses: [], harnessDefaults: { "claude-code": { disabledModels: ["claude-haiku-5-5", "claude-opus-5"] } } });
		cloudMocks.chatProps.mockClear();
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		const modelChoices = () => props().configOptions?.find((option: { id: string }) => option.id === "model")?.choices.map((choice: { value: string }) => choice.value);
		await waitFor(() => expect(modelChoices()).toEqual(["opus", "haiku"]));
		expect(props().models.map((model: ChatModel) => model.id)).toEqual(["opus", "haiku"]);
	});

	it("names a Claude model's effort levels, so the composer shows the effort a turn runs with", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ model: "opus", models: [
			{ id: "opus", displayName: "Opus", description: "Opus 5.5 · Most capable for complex work", default: true, efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
		] });
		cloudMocks.chatProps.mockClear();
		render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		const effort = () => props().configOptions?.find((option: { id: string }) => option.id === "effort");
		await waitFor(() => expect(effort()?.currentValue).toBe("high"));
		expect(effort().choices).toEqual([
			{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" },
			{ value: "xhigh", name: "Extra high" }, { value: "max", name: "Max" },
		]);
		const composer = composerFor(props());
		expect(composer.efforts.find((choice) => choice.value === composer.effort)?.label).toBe("High");
	});

	it("shows the agent's catalog while the worker cannot list its models yet", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.resumeSession.mockReset().mockResolvedValue({});
		cloudMocks.listUserAgentModels.mockResolvedValue({ source: "worker", models: [
			{ id: "sonnet", displayName: "Sonnet", default: true, efforts: ["low", "high"], defaultEffort: "high" },
			{ id: "opus", displayName: "Opus", default: false },
		] });
		cloudMocks.chatProps.mockClear();
		render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", runtimeConnected: false, cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect(props().configOptions?.find((option: { id: string }) => option.id === "model")).toMatchObject({
			currentValue: "sonnet", choices: [{ value: "sonnet" }, { value: "opus" }],
		}));
		expect(cloudMocks.listUserAgentModels).toHaveBeenCalledWith("org-1", "claude-code", expect.anything());
		expect(cloudMocks.listChatModels).not.toHaveBeenCalled();
	});

	it("names the session's default model while the catalog stands in, as the worker will", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.resumeSession.mockReset().mockResolvedValue({});
		cloudMocks.listUserAgentModels.mockResolvedValue({ models: [
			{ id: "opus", displayName: "Opus", default: false },
			{ id: "default", displayName: "Sonnet", default: true },
		] });
		cloudMocks.sendSessionMessage.mockReset().mockResolvedValue({ event: {} });
		cloudMocks.chatProps.mockClear();
		render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", runtimeConnected: false, cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect(props().snapshot.settings.model).toBe("default"));
		// Shown, not chosen: the turn still runs the session's default.
		await props().onSend("go", [], "default-1");
		expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).not.toHaveProperty("model");
	});

	it("names the model the session's messages last ran with while the catalog stands in, without choosing it", async () => {
		const message = (sequence: number, payload: Record<string, unknown>): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.user_message", payload: { text: `message ${sequence}`, ...payload }, createdAt: "2026-10-31T07:00:00Z",
		});
		// The session launched on the default; a later message picked Terra at low effort, and the last one named no model.
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({
			events: [message(1, {}), message(2, { model: "gpt-5.6-terra", reasoningEffort: "low" }), message(3, {})], hasMore: false, nextAfter: 3,
		});
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.resumeSession.mockReset().mockResolvedValue({});
		cloudMocks.listUserAgentModels.mockResolvedValue({ models: [
			{ id: "gpt-6-luna", displayName: "GPT-6-Luna", default: true, efforts: ["low", "medium"], defaultEffort: "medium" },
			{ id: "gpt-5.6-terra", displayName: "GPT-5.6-Terra", default: false, efforts: ["low", "medium"], defaultEffort: "medium" },
		] });
		cloudMocks.sendSessionMessage.mockReset().mockResolvedValue({ event: {} });
		cloudMocks.chatProps.mockClear();
		render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<CloudSessionChatSurface session={{ ...session, provider: "codex", runtimeConnected: false, cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		// What a turn sent now runs, as the worker will report: not the catalog's default.
		await waitFor(() => expect(props().snapshot.settings).toMatchObject({ model: "gpt-5.6-terra", reasoningEffort: "low" }));
		// The bar sends back what it shows with a new effort: the effort is picked, the shown model is not.
		act(() => props().onChooseSettings({ ...props().snapshot.settings, reasoningEffort: "medium" }));
		await props().onSend("go", [], "terra-1");
		expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({ reasoningEffort: "medium" });
		expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).not.toHaveProperty("model");
	});

	it("names no model while the catalog stands in until the session's messages have loaded", async () => {
		cloudMocks.listChatEvents.mockReset().mockReturnValue(new Promise(() => {}));
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.resumeSession.mockReset().mockResolvedValue({});
		cloudMocks.listUserAgentModels.mockResolvedValue({ models: [
			{ id: "gpt-6-luna", displayName: "GPT-6-Luna", default: true },
			{ id: "gpt-5.6-terra", displayName: "GPT-5.6-Terra", default: false },
		] });
		cloudMocks.chatProps.mockClear();
		render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<CloudSessionChatSurface session={{ ...session, provider: "codex", runtimeConnected: false, cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect(props().models).toHaveLength(2));
		// The catalog is there, but the session may have picked another model: none is named yet,
		// neither as the setting nor as the list's default the composer would fall back to.
		expect(props().snapshot.settings.model).toBeUndefined();
		expect(props().models.filter((model: { default?: boolean }) => model.default)).toEqual([]);
	});

	it("names no Claude model while the catalog stands in until the session's messages have loaded", async () => {
		cloudMocks.listChatEvents.mockReset().mockReturnValue(new Promise(() => {}));
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.resumeSession.mockReset().mockResolvedValue({});
		cloudMocks.listUserAgentModels.mockResolvedValue({ models: [
			{ id: "sonnet", displayName: "Sonnet", default: true, efforts: ["low", "high"], defaultEffort: "high" },
			{ id: "haiku", displayName: "Haiku", default: false },
		] });
		cloudMocks.chatProps.mockClear();
		render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", runtimeConnected: false, cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		const option = (id: string) => props().configOptions?.find((entry: { id: string }) => entry.id === id);
		await waitFor(() => expect(option("model")?.choices).toHaveLength(2));
		// The session may have last run Haiku: neither the catalog's default model nor its effort is named.
		expect(option("model")?.currentValue).toBeUndefined();
		expect(option("effort")).toBeUndefined();
		expect(props().snapshot.settings.model).toBeUndefined();
	});

	it("ignores an unscoped Cloud catalog when the legacy default is signed out", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(["cloud-agent-models", cloudSetup.baseUrl, "user-1", "org-1", "claude-code", "", ""], {
			source: "worker", models: [{ id: "another-login", displayName: "Other", default: true }],
		});
		cloudMocks.listUserProviderConnections.mockResolvedValue({ providerConnections: [] });
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.chatProps.mockClear();
		render(<QueryClientProvider client={client}>
			<CloudSessionChatSurface session={{ ...session, provider: "claude-code", runtimeConnected: false, cloud: { orgId: "org-1" } }} />
		</QueryClientProvider>);
		await waitFor(() => expect(client.getQueryState(["cloud-provider-connections", cloudSetup.baseUrl, "user-1"])?.status).toBe("success"));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot).toBeDefined());
		expect(cloudMocks.chatProps.mock.lastCall?.[0].models).toEqual([]);
		expect(cloudMocks.listUserAgentModels).not.toHaveBeenCalled();
	});

	it("names no Claude model from the device's own catalog before the session's messages load", async () => {
		cloudMocks.listChatEvents.mockReset().mockReturnValue(new Promise(() => {}));
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.resumeSession.mockReset().mockResolvedValue({});
		// The control plane's catalog has not answered either.
		cloudMocks.listUserAgentModels.mockReset().mockReturnValue(new Promise(() => {}));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(agentModelsQueryKey("claude-code", ""), { models: [
			{ id: "claude-opus-5-5", label: "Claude Opus 5.5", isDefault: true },
			{ id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
		] });
		cloudMocks.chatProps.mockClear();
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", runtimeConnected: false, cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect(cloudMocks.listUserAgentModels).toHaveBeenCalled());
		expect(props().models).toEqual([]);
		// The device's default (Opus) is not the session's: the composer has nothing to fall back to.
		expect(props().models.filter((model: { default?: boolean }) => model.default)).toEqual([]);
		expect(props().snapshot.settings.model).toBeUndefined();
	});

	it("names the control plane's default, not the device's, when the session's messages name no model", async () => {
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.resumeSession.mockReset().mockResolvedValue({});
		let answer: (value: unknown) => void = () => {};
		cloudMocks.listUserAgentModels.mockReset().mockReturnValue(new Promise((resolve) => { answer = resolve; }));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(agentModelsQueryKey("claude-code", ""), { models: [
			{ id: "claude-opus-5-5", label: "Claude Opus 5.5", isDefault: true },
			{ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
		] });
		cloudMocks.chatProps.mockClear();
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", runtimeConnected: false, cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect(cloudMocks.listChatEvents).toHaveBeenCalled());
		await waitFor(() => expect(cloudMocks.listUserAgentModels).toHaveBeenCalled());
		expect(props().models).toEqual([]);
		// Messages loaded, no model named, the catalog still on its way: the device's Opus is not named.
		expect(props().models.filter((model: { default?: boolean }) => model.default)).toEqual([]);
		answer({ models: [{ id: "sonnet", displayName: "Sonnet", default: true }, { id: "opus", displayName: "Opus" }] });
		await waitFor(() => expect(props().snapshot.settings.model).toBe("sonnet"));
	});

	it("names the Claude model the session's messages last ran with once they load", async () => {
		const message = (sequence: number, payload: Record<string, unknown>): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.user_message", payload: { text: `message ${sequence}`, ...payload }, createdAt: "2026-10-31T07:00:00Z",
		});
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [message(1, {}), message(2, { model: "haiku" })], hasMore: false, nextAfter: 2 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.resumeSession.mockReset().mockResolvedValue({});
		cloudMocks.listUserAgentModels.mockResolvedValue({ models: [
			{ id: "sonnet", displayName: "Sonnet", default: true, efforts: ["low", "high"], defaultEffort: "high" },
			{ id: "haiku", displayName: "Haiku", default: false },
		] });
		cloudMocks.chatProps.mockClear();
		render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", runtimeConnected: false, cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		const option = (id: string) => props().configOptions?.find((entry: { id: string }) => entry.id === id);
		await waitFor(() => expect(option("model")?.currentValue).toBe("haiku"));
		// Haiku has no effort levels: Sonnet's effort is not offered for it.
		expect(option("effort")).toBeUndefined();
	});

	it("replaces the catalog with the worker's own list once it answers", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listUserAgentModels.mockResolvedValue({ models: [{ id: "sonnet", displayName: "Sonnet", default: true }] });
		let answer: (value: unknown) => void = () => {};
		cloudMocks.listChatModels.mockReset().mockReturnValue(new Promise((resolve) => { answer = resolve; }));
		cloudMocks.chatProps.mockClear();
		render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		const modelOption = () => props().configOptions?.find((option: { id: string }) => option.id === "model");
		await waitFor(() => expect(modelOption()?.currentValue).toBe("sonnet"));
		answer({ model: "opus", models: [{ id: "opus", displayName: "Opus", default: true }] });
		await waitFor(() => expect(modelOption()).toMatchObject({ currentValue: "opus", choices: [{ value: "opus" }] }));
	});

	it("refreshes a waking session as soon as its worker connects in the chat events", async () => {
		cloudMocks.resumeSession.mockReset().mockResolvedValue({});
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		const connected = (sequence: number): CloudCpClientEvent => ({ sessionId: session.id, sequence, type: "worker.connected", payload: {}, createdAt: "2026-10-31T07:00:00Z" });
		// The first page holds an earlier worker's connect; the next poll brings this one's.
		cloudMocks.listChatEvents.mockReset()
			.mockResolvedValueOnce({ events: [connected(1)], hasMore: false, nextAfter: 1 })
			.mockResolvedValue({ events: [connected(2)], hasMore: false, nextAfter: 2 });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		const refreshes = () => invalidate.mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify(["cloud-sessions"])).length;
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, runtimeConnected: false, cloud: { orgId: "org-1" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.listChatEvents).toHaveBeenCalledTimes(1));
		expect(refreshes()).toBe(0);
		await waitFor(() => expect(refreshes()).toBe(1), { timeout: 3_000 });
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["cloud-session"] });
	});

	it("offers only the approval modes the selected model runs, and shows and sends the mode that runs after a model switch", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ model: "opus", models: [
			{ id: "opus", displayName: "Opus", default: true, approvalModes: ["default", "accept-edits", "auto", "bypass-permissions"] },
			{ id: "haiku", displayName: "Haiku", default: false, approvalModes: ["default", "accept-edits", "bypass-permissions"] },
		] });
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect(props().configOptions?.find((option: { id: string }) => option.id === "model")?.currentValue).toBe("opus"));
		act(() => props().onChooseSettings({ approvalMode: "auto" }, "approvalMode"));
		expect(props().approvalModes).toEqual(["default", "accept-edits", "auto", "bypass-permissions"]);
		expect(props().snapshot.settings.approvalMode).toBe("auto");
		expect(props().approvalModeLimits).toBeUndefined();

		// Haiku cannot run Auto-approve: it is not offered, and the composer
		// shows the mode the turn runs instead, never a more permissive one.
		act(() => props().onChooseConfigOption("model", { value: "haiku" }));
		expect(props().approvalModes).toEqual(["default", "accept-edits", "bypass-permissions"]);
		expect(props().snapshot.settings.approvalMode).toBe("accept-edits");
		expect(props().approvalModeLimits).toEqual({ model: "Haiku", unavailable: ["auto"], requested: "auto" });
		await props().onSend("haiku turn", [], "haiku-1");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, {
			text: "haiku turn", model: "haiku", mode: "trusted", approvalMode: "accept-edits",
		}, { idempotencyKey: "haiku-1" });

		// The pick is kept, so a model that runs it runs it again.
		act(() => props().onChooseConfigOption("model", { value: "opus" }));
		expect(props().snapshot.settings.approvalMode).toBe("auto");
		expect(props().approvalModeLimits).toBeUndefined();
		await props().onSend("opus turn", [], "opus-1");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, {
			text: "opus turn", model: "opus", mode: "trusted", approvalMode: "auto",
		}, { idempotencyKey: "opus-1" });
	});

	it("shows the worker's notice of an approval mode the turn's model does not offer", () => {
		const turnId = "11111111-1111-4111-8111-111111111111";
		const activity = (sequence: number, value: Record<string, unknown>): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.activity", payload: { turnId, attempt: 1, activity: value }, createdAt: "2026-10-01T00:00:00Z",
		});
		const items = toSnapshot({ ...session, provider: "claude-code" }, [
			{ sessionId: session.id, sequence: 1, type: "chat.turn_started", payload: { turnId, attempt: 1 }, createdAt: "2026-10-01T00:00:00Z" },
			activity(2, { id: "approval-mode-substituted", kind: "system", status: "completed",
				summary: "Auto-approve isn't available for Haiku; using Accept edits.",
				detail: { event: "approval_mode.substituted", requestedApprovalMode: "auto", approvalMode: "accept-edits" } }),
			// Any other worker system row is not shown: it could name a page to open.
			activity(3, { id: "page", kind: "system", status: "completed", summary: "page", detail: { event: "render", render: { id: "x" } } }),
		]).items;
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			kind: "activity", turnId, activityKind: "system", status: "completed",
			summary: "Auto-approve isn't available for Haiku; using Accept edits.", detail: { event: "approval_mode.substituted" },
		});
	});

	it("shows what a V2 orchestrator told the user at the end of a wake", () => {
		const turnId = "11111111-1111-4111-8111-111111111111";
		const told = (sequence: number, orchestratorMessage: unknown): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.activity", createdAt: "2026-10-01T00:00:00Z",
			payload: { turnId, attempt: 1, activity: { id: `orchestrator-message:${sequence}`, kind: "system", status: "completed", summary: "x", detail: { event: "orchestrator_message", orchestratorMessage } } },
		});
		const items = toSnapshot(session, [told(1, { kind: "tell", text: "Preview is ready.", detail: "More.", wakeKey: "w" }), told(2, { kind: "tell" })]).items;
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ turnId, activityKind: "system", detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text: "Preview is ready.", detail: "More." } } });
	});

	it("marks what came from Slack and shows what was sent there", () => {
		const event = (sequence: number, type: string, payload: Record<string, unknown>): CloudCpClientEvent => ({ sessionId: session.id, sequence, type, createdAt: "2026-10-01T00:00:00Z", payload });
		const [first, second] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
		const slack = (ts: string) => `slack-message:bot:C1:${ts}`;
		const { items } = toSnapshot(session, [
			event(1, "chat.user_message", { turnId: first, text: "is it out?", slackNote: "[Sent to you in Slack]", clientMessageId: slack("1") }),
			event(2, "chat.activity", { turnId: first, attempt: 1, activity: { id: "slack-sent:1", kind: "system", status: "completed", summary: "Sent to #dev", detail: { event: "slack_sent", slackSent: { to: "#dev", text: "It works" } } } }),
			event(3, "chat.user_message", { turnId: second, text: "and now?", slackPlace: "#dev", clientMessageId: slack("2") }),
			event(4, "chat.turn_steered", { turnId: first, queuedTurnId: second, text: "and now?", clientMessageId: "steer-key" }),
			event(5, "chat.activity", { activity: { id: "slack-sent:2", kind: "system", status: "completed", summary: "Sent", detail: { event: "slack_sent", slackSent: { to: "me", text: "Report" } } } }),
			event(6, "chat.input_requested", { turnId: first, requestId: "r1", mode: "form", message: "Which?", schema: { type: "object", properties: { a: { type: "string" } } } }),
			event(7, "chat.input_resolved", { turnId: first, requestId: "r1", action: "accept", content: { a: "b" }, slackPlace: "#dev" }),
			event(8, "chat.activity", { turnId: first, activity: { id: "slack-needed", kind: "system", status: "completed", summary: "Not in Slack yet", detail: { event: "slack_needed" } } }),
			event(9, "chat.activity", { turnId: first, activity: { id: "slack-needed", kind: "system", status: "completed", summary: "Not in Slack yet", detail: { event: "slack_needed" } } }),
		]);
		expect(items.find((item) => item.kind === "message")).toMatchObject({ text: "is it out?", clientMessageId: slack("1") });
		expect(items.flatMap((item) => (item.kind === "activity" && item.detail?.event === "slack_sent" ? [item.detail.slackSent] : []))).toEqual([{ to: "#dev", text: "It works" }, { to: "me", text: "Report" }]);
		// Asked twice in one turn, it is offered once.
		expect(items.filter((item) => item.kind === "activity" && item.detail?.event === "slack_needed")).toHaveLength(1);
		expect(items.find((item) => item.kind === "activity" && item.detail?.event === "steer")).toMatchObject({ detail: { text: "and now?", clientMessageId: slack("2"), slackPlace: "#dev" } });
		expect(items.find((item) => item.kind === "activity" && item.inputResponse)).toMatchObject({ inputResponse: { action: "accept", content: { a: "b" }, slackPlace: "#dev" } });
	});

	it("gives the chat both halves of a tell that was cut inside a link, to put back together", () => {
		const cut = { kind: "tell", text: "Nothing merged: [before and…", detail: "after](ao://sessions/demo/demo-13/artifacts/pr-12322-before-after.png)." };
		const [item] = toSnapshot(session, [{
			sessionId: session.id, sequence: 1, type: "chat.activity", createdAt: "2026-10-01T00:00:00Z",
			payload: { turnId: "11111111-1111-4111-8111-111111111111", attempt: 1, activity: { id: "orchestrator-message:1", kind: "system", status: "completed", summary: "x", detail: { event: "orchestrator_message", orchestratorMessage: cut } } },
		}]).items;
		const told = (item as { detail: { orchestratorMessage: { text: string; detail?: string } } }).detail.orchestratorMessage;
		expect(orchestratorTellText(told.text, told.detail)).toBe("Nothing merged: [before and after](ao://sessions/demo/demo-13/artifacts/pr-12322-before-after.png).");
	});

	it("shows a V2 orchestrator's summary, which belongs to no turn", () => {
		const items = toSnapshot(session, [{
			sessionId: session.id, sequence: 1, type: "chat.activity", createdAt: "2026-10-01T00:00:00Z",
			payload: { activity: { id: "orchestrator-message:digest", kind: "system", status: "completed", summary: "x", detail: {
				event: "orchestrator_message", orchestratorMessage: { kind: "digest", text: "While you were away", items: ["The fix is up for review.", 3, ""] },
			} } },
		}]).items;
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ activityKind: "system", detail: { orchestratorMessage: { kind: "digest", text: "While you were away", items: ["The fix is up for review."] } } });
		expect((items[0] as { turnId?: string }).turnId).toBeFalsy();
	});

	it("marks where a Cloud orchestrator's chat changed between V1 and V2", () => {
		const line = (sequence: number, event: string): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.activity", createdAt: "2026-10-01T00:00:00Z",
			payload: { activity: { id: `${event}:${sequence}`, kind: "system", status: "completed", summary: "x", detail: { event } } },
		});
		const items = toSnapshot(session, [line(1, "orchestrator.v2"), line(2, "orchestrator.v1"), line(3, "other")]).items;
		expect(items.map(orchestratorModeMarker)).toEqual(["v2", "v1"]);
	});

	it("keeps the mark of the hidden note that asks a new orchestrator to open its chat", () => {
		const note = (origin: string): CloudCpClientEvent => ({
			sessionId: session.id, sequence: 1, type: "chat.user_message", createdAt: "2026-10-01T00:00:00Z",
			payload: { turnId: "11111111-1111-4111-8111-111111111111", text: "Say hello.", origin, clientMessageId: "orchestrator-greeting:1" },
		});
		expect(toSnapshot(session, [note("automation")]).items[0]).toMatchObject({ origin: "automation", clientMessageId: "orchestrator-greeting:1" });
		expect(toSnapshot(session, [note("human")]).items[0]).not.toHaveProperty("clientMessageId");
	});

	it("frames a page the control plane recorded only when it names a render of this session", () => {
		const turnId = "11111111-1111-4111-8111-111111111111";
		const path = (org: string, id: string, render: string) => `/api/cloud/v1/orgs/${org}/sessions/${id}/renders/${render}`;
		const row = (sequence: number, renderPath: string, renderId = "r-1"): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.activity", createdAt: "2026-10-01T00:00:00Z",
			payload: { turnId, attempt: 1, activity: { id: `render:${renderId}-${sequence}`, kind: "system", status: "completed", summary: "Chart",
				detail: { event: "render", render: { id: renderId, title: "Chart", height: 420, path: renderPath } } } },
		});
		const items = toSnapshot({ ...session, cloud: { orgId: "org-1" } }, [
			{ sessionId: session.id, sequence: 1, type: "chat.turn_started", payload: { turnId, attempt: 1 }, createdAt: "2026-10-01T00:00:00Z" },
			row(2, path("org-1", session.id, "r-1")),
			// The worker writes its own rows: another session's page, another
			// organization's, a mismatched id, or a daemon route on this computer is not framed.
			row(3, path("org-1", "session-2", "r-1")),
			row(4, path("org-2", session.id, "r-1")),
			row(5, path("org-1", session.id, "r-2")),
			row(6, "/api/v1/sessions/session-1/renders/r-1"),
		]).items;
		expect(items).toEqual([expect.objectContaining({
			kind: "activity", turnId, activityKind: "system", status: "completed", summary: "Chart",
			detail: { event: "render", render: { id: "r-1", title: "Chart", height: 420, path: path("org-1", session.id, "r-1") } },
		})]);
	});

	it("shows a failed Setup the way a failed local Chat start does, and Retry asks the worker again", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.requestWorkspaceCheckout.mockResolvedValue({});
		const startupError = { code: "project_setup_failed", message: "Setup step 1 failed: exit status 1.", detail: "could not reach registry", at: "2026-10-20T10:00:00Z" };
		render(
			<QueryClientProvider client={new QueryClient()}>
				<CloudSessionChatSurface session={{ ...session, runtimeConnected: true, cloud: { orgId: "org-1", startupError } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		expect(props().session).toMatchObject({
			provisionState: "failed",
			provisionSteps: [{ id: "worktree", status: "done" }, { id: "setup", status: "running" }, { id: "agent", status: "pending" }],
			provisionError: "Setup step 1 failed: exit status 1.",
			provisionErrorDetail: "could not reach registry",
		});
		// No agent runs until a retry prepares the workspace, so the composer waits as local's does.
		expect(props().snapshot.controller.state).toBe("stopped");
		expect(props().settingsReady).toBe(false);
		act(() => props().onResumeAgent());
		await waitFor(() => expect(cloudMocks.requestWorkspaceCheckout).toHaveBeenCalledWith("org-1", session.id));
		await waitFor(() => expect(props().session.provisionState).toBe("provisioning"));
		expect(props().snapshot.controller.state).not.toBe("stopped");
	});

	it("keeps the first prompt queued under a failed Setup's checklist, and Retry waits for a waking worker", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			const prompt: CloudCpClientEvent = { sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Run", turnId: "turn-1" }, createdAt: "2026-10-20T16:01:57Z" };
			const failedRun: CloudCpClientEvent = {
				sessionId: session.id, sequence: 2, type: "workspace.script.step", createdAt: "2026-10-20T16:02:01Z",
				payload: { phase: "setup", runId: "run-1", step: 1, total: 1, status: "failed", exitCode: 1, command: "./setup.sh", repository: "", startedAt: "2026-10-20T16:02:01Z" },
			};
			const startupError = { code: "project_setup_failed", message: "The project's Setup script failed at step 1 (exit status 1).", at: "2026-10-20T16:02:02Z" };
			const failedSession = { ...session, runtimeConnected: true, cloud: { orgId: "org-1", startupError } };
			// Nothing works on the prompt until a retry passes, as while Setup runs.
			expect(toSnapshot(failedSession, [prompt, failedRun]).turns).toEqual([expect.objectContaining({ id: "turn-1", state: "queued" })]);
			cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [prompt, failedRun], hasMore: false, nextAfter: 2 });
			cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
			// An idle-paused workspace refuses the request until its worker is back.
			cloudMocks.requestWorkspaceCheckout.mockReset()
				.mockRejectedValueOnce(new CloudCpError("The session worker is not connected.", { status: 409, code: "WORKER_UNAVAILABLE" }))
				.mockResolvedValueOnce({});
			cloudMocks.chatProps.mockClear();
			render(
				<QueryClientProvider client={new QueryClient()}>
					<CloudSessionChatSurface session={failedSession} />
				</QueryClientProvider>,
			);
			const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
			await waitFor(() => expect(props().snapshot.turns).toEqual([expect.objectContaining({ id: "turn-1", state: "queued" })]));
			// The checklist reports the failure, so the failed run is not also a row.
			expect(props().snapshot.items.filter((item: { detail?: { event?: string } }) => item.detail?.event === "workspace.script.run")).toEqual([]);
			expect(props().session).toMatchObject({ provisionState: "failed", provisionSteps: [{ id: "worktree", status: "done" }, { id: "setup", status: "running" }, { id: "agent", status: "pending" }] });
			act(() => props().onResumeAgent());
			await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
			await waitFor(() => expect(cloudMocks.requestWorkspaceCheckout).toHaveBeenCalledTimes(2));
			await waitFor(() => expect(props().session.provisionState).toBe("provisioning"));
			expect(props().resumeError).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps only the Setup run that passed once a retry recovers, from step events too", async () => {
		const run = (sequence: number, runId: string, status: string): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "workspace.script.step", createdAt: "2026-10-20T16:02:01Z",
			payload: { phase: "setup", runId, step: 1, total: 1, status, ...(status === "running" ? {} : { exitCode: status === "succeeded" ? 0 : 1, durationMs: 10 }), command: "./setup.sh", repository: "", startedAt: "2026-10-20T16:02:01Z" },
		});
		const prompt: CloudCpClientEvent = { sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Run", turnId: "turn-1" }, createdAt: "2026-10-20T16:01:57Z" };
		const runs = (items: { kind: string; detail?: { event?: string; scriptRun?: { runId: string } } }[]) =>
			items.filter((item) => item.detail?.event === "workspace.script.run").map((item) => item.detail?.scriptRun?.runId);
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [prompt, run(2, "run-1", "failed"), run(3, "run-2", "succeeded")], hasMore: false, nextAfter: 3 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.chatProps.mockClear();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<CloudSessionChatSurface session={{ ...session, runtimeConnected: true, cloud: { orgId: "org-1" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(runs(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items ?? [])).toEqual(["run-2"]));
		// The start Setup that passed still leads the first prompt.
		const items = cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items as { kind: string; role?: string; detail?: { event?: string } }[];
		expect(items.findIndex((item) => item.detail?.event === "workspace.script.run")).toBeLessThan(items.findIndex((item) => item.kind === "message" && item.role === "user"));
	});

	it("shows a terminal agent that could not start after Setup as the checklist's agent step", () => {
		const startupError = { code: "agent_start_failed", message: "The coding agent did not start.", at: "2026-10-20T16:02:02Z" };
		render(
			<QueryClientProvider client={new QueryClient()}>
				<CloudSessionChatSurface session={{ ...session, runtimeConnected: true, cloud: { orgId: "org-1", startupError } }} />
			</QueryClientProvider>,
		);
		expect(cloudMocks.chatProps.mock.lastCall?.[0].session).toMatchObject({
			provisionState: "failed",
			provisionSteps: [{ id: "worktree", status: "done" }, { id: "setup", status: "done" }, { id: "agent", status: "running" }],
		});
		expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.controller.state).not.toBe("stopped");
		expect(cloudMocks.chatProps.mock.lastCall?.[0].settingsReady).toBe(true);
	});

	it("keeps the controller connected and settings available when agent_start_failed holds a live session's queue", async () => {
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({
			events: [
				{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Fix conflicts", turnId: "turn-1" }, createdAt: "2026-10-20T16:00:00Z" },
				{ sessionId: session.id, sequence: 2, type: "chat.turn_aborted", payload: { turnId: "turn-1", error: "Codex turn failed: You've hit your usage limit." }, createdAt: "2026-10-20T16:00:10Z" },
				{ sessionId: session.id, sequence: 3, type: "chat.user_message", payload: { text: "Check CI", turnId: "turn-2" }, createdAt: "2026-10-20T16:01:00Z" },
			],
			hasMore: false,
			nextAfter: 3,
		});
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		const startupError = {
			code: "agent_start_failed",
			message: "The coding agent failed several messages in a row, so AO stopped sending it this session's queued messages.",
			at: "2026-10-20T16:02:02Z",
		};
		render(
			<QueryClientProvider client={new QueryClient()}>
				<CloudSessionChatSurface session={{ ...session, runtimeConnected: true, cloud: { orgId: "org-1", startupError } }} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect(props().snapshot.turns).toHaveLength(2));
		expect(props().snapshot.controller.state).toBe("ready");
		expect(props().settingsReady).toBe(true);
		expect(props().session.provisionState).not.toBe("failed");
	});

	it("shows a failed retry's reason only for the session and failure it retried", async () => {
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.requestWorkspaceCheckout.mockReset().mockRejectedValue(new CloudCpError("The worker refused the retry.", { status: 500, code: "internal_error" }));
		const first = { code: "project_setup_failed", message: "Setup step 1 failed: exit status 1.", at: "2026-10-20T10:00:00Z" };
		const failed = (id: string, startupError: typeof first) => ({ ...session, id, runtimeConnected: true, cloud: { orgId: "org-1", startupError } });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const view = render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={failed(session.id, first)} /></QueryClientProvider>);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		const retryError = "Couldn't retry: The worker refused the retry.";
		act(() => props().onResumeAgent());
		await waitFor(() => expect(props().resumeError).toBe(retryError));
		// A newer failure of the session shows its own reason, not the earlier retry's.
		const second = { ...first, message: "Setup step 2 failed: exit status 2.", at: "2026-10-20T10:05:00Z" };
		view.rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={failed(session.id, second)} /></QueryClientProvider>);
		expect(props().session.provisionError).toBe(second.message);
		expect(props().resumeError).toBeUndefined();
		// A retry of that failure that fails says so, and another session's failure does not take it.
		act(() => props().onResumeAgent());
		await waitFor(() => expect(props().resumeError).toBe(retryError));
		view.rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={failed("session-2", second)} /></QueryClientProvider>);
		expect(props().session.id).toBe("session-2");
		expect(props().resumeError).toBeUndefined();
	});

	it("shows a failed Retry's reason in the held queue's notice only until a newer failure replaces it", async () => {
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({
			events: [
				{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Fix conflicts", turnId: "turn-1" }, createdAt: "2026-10-20T16:00:00Z" },
				{ sessionId: session.id, sequence: 2, type: "chat.turn_aborted", payload: { turnId: "turn-1", error: "Codex turn failed: You've hit your usage limit." }, createdAt: "2026-10-20T16:00:10Z" },
				{ sessionId: session.id, sequence: 3, type: "chat.user_message", payload: { text: "Check CI", turnId: "turn-2" }, createdAt: "2026-10-20T16:01:00Z" },
			],
			hasMore: false,
			nextAfter: 3,
		});
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.requestWorkspaceCheckout.mockReset().mockRejectedValue(new CloudCpError("The worker refused the retry.", { status: 500, code: "internal_error" }));
		const first = {
			code: "agent_start_failed",
			message: "The coding agent failed several messages in a row, so AO stopped sending it this session's queued messages.",
			at: "2026-10-20T16:02:02Z",
		};
		const held = (startupError: typeof first) => ({ ...session, runtimeConnected: true, cloud: { orgId: "org-1", startupError } });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const view = render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={held(first)} /></QueryClientProvider>);
		const retryError = "Couldn't retry: The worker refused the retry.";
		fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
		expect(await screen.findByText(retryError)).toBeInTheDocument();
		// A newer failure shows its own reason, not the earlier retry's.
		const second = { ...first, message: "The coding agent stopped taking this session's messages again.", at: "2026-10-20T16:20:00Z" };
		view.rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={held(second)} /></QueryClientProvider>);
		expect(await screen.findByText(second.message)).toBeInTheDocument();
		expect(screen.queryByText(retryError)).not.toBeInTheDocument();
		// A retry of that failure that fails is shown again, even after the notice was dismissed.
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(screen.queryByText(second.message)).not.toBeInTheDocument();
		act(() => cloudMocks.chatProps.mock.lastCall?.[0].onResumeAgent());
		expect(await screen.findByText(retryError)).toBeInTheDocument();
	});

	it("keeps only the Setup that passed once a retry recovers, as a local start keeps no failed attempts", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [
			{ sessionId: session.id, sequence: 1, type: "workspace.setup", payload: { status: "failed", step: 1, exitCode: 1 }, createdAt: "2026-10-01T00:00:00Z" },
			{ sessionId: session.id, sequence: 2, type: "workspace.setup", payload: { status: "succeeded", exitCode: 0, durationMs: 400 }, createdAt: "2026-10-01T00:01:00Z" },
		], hasMore: false, nextAfter: 2 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		render(
			<QueryClientProvider client={new QueryClient()}>
				<CloudSessionChatSurface session={{ ...session, runtimeConnected: true, cloud: { orgId: "org-1" } }} />
			</QueryClientProvider>,
		);
		const setupRows = () => cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items
			.filter((item: { detail?: { event?: string } }) => item.detail?.event === "workspace.setup");
		await waitFor(() => expect(setupRows()).toHaveLength(1));
		expect(setupRows()[0]).toMatchObject({ detail: { setupStatus: "succeeded" } });
	});

	it("keeps a failed Setup row when no startup failure reports it", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [
			{ sessionId: session.id, sequence: 1, type: "workspace.setup", payload: { status: "failed", step: 1, exitCode: 1 }, createdAt: "2026-10-01T00:00:00Z" },
		], hasMore: false, nextAfter: 1 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		render(
			<QueryClientProvider client={new QueryClient()}>
				<CloudSessionChatSurface session={{ ...session, runtimeConnected: true, cloud: { orgId: "org-1" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items).toEqual([
			expect.objectContaining({ detail: expect.objectContaining({ event: "workspace.setup", setupStatus: "failed" }) }),
		]));
	});

	it("keeps a read-only Claude session in Plan mode and cannot elevate it to Agent", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [], modes: ["default", "plan"] });
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface
					session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "read-only" } }}
				/>
			</QueryClientProvider>,
		);
		await waitFor(() =>
			expect(cloudMocks.chatProps.mock.lastCall?.[0].configOptions?.[0].choices).toEqual([
				{ value: "plan", name: "Plan" },
			]),
		);
		act(() => cloudMocks.chatProps.mock.lastCall?.[0].onChooseConfigOption("mode", { value: "agent" }));
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("hello", [], "readonly-1");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith(
			"org-1",
			session.id,
			{ text: "hello", mode: "read-only" },
			{ idempotencyKey: "readonly-1" },
		);
	});

	it("waits for the worker to connect before loading model choices, without an error", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [{ id: "codex-test", displayName: "Codex Test", default: true }] });
		cloudMocks.resumeSession.mockReset().mockResolvedValue({});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		// A sandbox still starting (or an idle-paused one waking) has no worker
		// yet, for as long as that takes.
		const starting = { ...session, runtimeConnected: false, cloud: { orgId: "org-1" } };
		const view = render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={starting} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.resumeSession).toHaveBeenCalledWith("org-1", session.id));
		expect(cloudMocks.listChatModels).not.toHaveBeenCalled();
		expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBeUndefined();
		// Still not connected on the next session poll: nothing is asked again.
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...starting, updatedAt: "2026-09-22T00:00:05Z" }} />
			</QueryClientProvider>,
		);
		expect(cloudMocks.resumeSession).toHaveBeenCalledTimes(1);
		expect(cloudMocks.listChatModels).not.toHaveBeenCalled();

		view.rerender(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...starting, runtimeConnected: true, terminalGeneration: "1" }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].models).toEqual([
			{ id: "codex-test", displayName: "Codex Test", default: true },
		]));
		expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(1);
		expect(cloudMocks.resumeSession).toHaveBeenCalledTimes(1);
		expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBeUndefined();
	});

	it("keeps a model chosen while the worker was still starting over the worker's native model", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ model: "opus", models: [
			{ id: "opus", displayName: "Opus", default: true },
			{ id: "claude-opus-5", displayName: "Claude Opus 5", default: false },
		] });
		cloudMocks.resumeSession.mockReset().mockResolvedValue({});
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		cloudMocks.listUserAgentModels.mockResolvedValue({ models: [
			{ id: "claude-opus-5", displayName: "Claude Opus 5" },
			{ id: "claude-opus-5-5", displayName: "Claude Opus 5.5" },
		] });
		const starting = { ...session, provider: "claude-code" as const, runtimeConnected: false, cloud: { orgId: "org-1", permissionMode: "trusted" as const } };
		const view = render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={starting} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect(props().models.map((model: { id: string }) => model.id)).toContain("claude-opus-5"));
		act(() => props().onChooseSettings({ model: "claude-opus-5" }, "model"));
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...starting, runtimeConnected: true, terminalGeneration: "1" }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(props().configOptions?.find((option: { id: string }) => option.id === "model")?.currentValue).toBe("claude-opus-5"));
		await props().onSend("go", [], "model-boot");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, expect.objectContaining({ model: "claude-opus-5" }), { idempotencyKey: "model-boot" });
	});

	it("keeps a picked model the worker cannot run and says so", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ model: "opus", reasoningEffort: "medium", models: [
			{ id: "opus", displayName: "Opus", default: true, efforts: ["low", "medium"] },
		] });
		cloudMocks.resumeSession.mockReset().mockResolvedValue({});
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		cloudMocks.listUserAgentModels.mockResolvedValue({ models: [
			{ id: "claude-haiku-cloud", displayName: "Haiku (cloud)" },
		] });
		const starting = { ...session, provider: "claude-code" as const, runtimeConnected: false, cloud: { orgId: "org-1", permissionMode: "trusted" as const } };
		const view = render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={starting} />
			</QueryClientProvider>,
		);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect(props().models.map((model: { id: string }) => model.id)).toContain("claude-haiku-cloud"));
		act(() => props().onChooseSettings({ model: "claude-haiku-cloud", reasoningEffort: "high" }, "model"));
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...starting, runtimeConnected: true }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(props().configOptions?.find((option: { id: string }) => option.id === "model")?.currentValue).toBe("claude-haiku-cloud"));
		await waitFor(() => expect(props().commandError).toBe("claude-haiku-cloud isn't available to your Claude Code account in the cloud, so it won't run. Pick another model."));
		expect(JSON.parse(localStorage.getItem(`cloud-chat-settings:org-1:${session.id}:claude-code`) ?? "{}")).toMatchObject({ model: "claude-haiku-cloud", reasoningEffort: "high" });
		await expect(props().onSend("go", [], "model-unrunnable")).rejects.toThrow("claude-haiku-cloud");
		expect(props().nextMessageBlockedReason).toBe(props().commandError);
		act(() => props().onChooseConfigOption("model", { value: "opus" }));
		await waitFor(() => expect(props().commandError).toBeUndefined());
	});

	it("does not wake a connected session, nor one that pauses while Chat is open", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [{ id: "codex-test", displayName: "Codex Test", default: true }] });
		cloudMocks.resumeSession.mockReset().mockResolvedValue({});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const connected = { ...session, cloud: { orgId: "org-1" }, terminalGeneration: "3" };
		const view = render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={connected} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].models).toHaveLength(1));
		// Idle pause takes the worker away; the open tab keeps the choices it has.
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...connected, runtimeConnected: false }} />
			</QueryClientProvider>,
		);
		expect(cloudMocks.resumeSession).not.toHaveBeenCalled();
		expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(1);
		expect(cloudMocks.chatProps.mock.lastCall?.[0].models).toHaveLength(1);
		expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBeUndefined();
		// A message wakes it; the new worker's catalog is read once it connects.
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...connected, runtimeConnected: true, terminalGeneration: "4" }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(2));
		expect(cloudMocks.resumeSession).not.toHaveBeenCalled();
	});

	it("asks again while a worker that left mid-request is still reported connected, and stops once it is not", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			const unavailable = () => new CloudCpError("The session worker is not connected.", { status: 409, code: "WORKER_UNAVAILABLE" });
			cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
			// The session list lags a quick pause and resume by a poll.
			cloudMocks.listChatModels.mockReset()
				.mockRejectedValueOnce(unavailable())
				.mockResolvedValue({ models: [{ id: "codex-test", displayName: "Codex Test", default: true }] });
			cloudMocks.resumeSession.mockReset().mockResolvedValue({});
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const view = render(
				<QueryClientProvider client={queryClient}>
					<CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} />
				</QueryClientProvider>,
			);
			await waitFor(() => expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(1));
			expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBeUndefined();
			await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].models).toHaveLength(1));
			expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(2);
			view.unmount();

			// A worker that is really gone: the list reports it, and asking stops.
			cloudMocks.listChatModels.mockReset().mockRejectedValue(unavailable());
			const goneClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const gone = render(
				<QueryClientProvider client={goneClient}>
					<CloudSessionChatSurface session={{ ...session, id: "session-2", cloud: { orgId: "org-1" } }} />
				</QueryClientProvider>,
			);
			await waitFor(() => expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(1));
			gone.rerender(
				<QueryClientProvider client={goneClient}>
					<CloudSessionChatSurface session={{ ...session, id: "session-2", runtimeConnected: false, cloud: { orgId: "org-1" } }} />
				</QueryClientProvider>,
			);
			await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
			// The retry already scheduled when the list caught up runs once; the
			// next failure sees the worker gone and stops.
			expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(2);
			expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("asks again when a worker's first catalog read outlasts the request", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
			cloudMocks.listChatModels.mockReset()
				.mockRejectedValueOnce(new CloudCpError("The worker did not answer in time.", { status: 504, code: "TRANSPORT_TIMEOUT" }))
				.mockRejectedValueOnce(new CloudCpError("The worker did not complete the request in time.", { status: 504, code: "WORKER_TIMEOUT" }))
				.mockResolvedValue({ models: [{ id: "codex-test", displayName: "Codex Test", default: true }] });
			const first = render(
				<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
					<CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} />
				</QueryClientProvider>,
			);
			await waitFor(() => expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(1));
			expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBeUndefined();
			// Both timeout codes (the queued request expired, or the control plane's
			// own wait ran out) are asked again.
			await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].models).toHaveLength(1));
			expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(3);
			expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBeUndefined();
			first.unmount();

			// A worker that never answers is reported once its retries run out.
			cloudMocks.listChatModels.mockReset().mockRejectedValue(new CloudCpError("The worker did not answer in time.", { status: 504, code: "TRANSPORT_TIMEOUT" }));
			cloudMocks.chatProps.mockClear();
			render(
				<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
					<CloudSessionChatSurface session={{ ...session, id: "session-2", cloud: { orgId: "org-1" } }} />
				</QueryClientProvider>,
			);
			await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBe("Model choices unavailable: The worker did not answer in time."));
			expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(4);
		} finally {
			vi.useRealTimers();
		}
	});

	it("asks again when a just-connected worker fails its first catalog reads", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
			const failed = () => new CloudCpError("The worker could not complete the operation.", { status: 422, code: "WORKER_OPERATION_FAILED" });
			cloudMocks.listChatModels.mockReset()
				.mockRejectedValueOnce(failed())
				.mockRejectedValueOnce(failed())
				.mockResolvedValue({ models: [{ id: "opus", displayName: "Opus", default: true }] });
			render(
				<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
					<CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} />
				</QueryClientProvider>,
			);
			await waitFor(() => expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(1));
			expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBeUndefined();
			await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].models).toHaveLength(1));
			expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(3);
			expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps asking quietly while the worker is still setting up the coding agent", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
			cloudMocks.listChatModels.mockReset()
				.mockRejectedValueOnce(new CloudCpError("Setting up the coding agent on this workspace. Try again in a minute.", { status: 422, code: "CHAT_AGENT_INSTALLING" }))
				.mockRejectedValueOnce(new CloudCpError("Setting up Chat UI on this workspace. Try again in a minute.", { status: 422, code: "CHAT_ADAPTER_INSTALLING" }))
				.mockResolvedValue({ models: [{ id: "codex-test", displayName: "Codex Test", default: true }] });
			render(
				<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
					<CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} />
				</QueryClientProvider>,
			);
			await waitFor(() => expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(1));
			expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBeUndefined();
			await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
			expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBeUndefined();
			await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].models).toHaveLength(1));
			expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(3);
			expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not show a model error kept from a worker that is gone", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
			cloudMocks.listChatModels.mockReset().mockRejectedValue(new CloudCpError("The worker could not complete the operation.", { status: 422, code: "WORKER_OPERATION_FAILED" }));
			cloudMocks.resumeSession.mockReset().mockResolvedValue({});
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const view = render(
				<QueryClientProvider client={queryClient}>
					<CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} />
				</QueryClientProvider>,
			);
			// The failure shows once its retries (about a minute) run out.
			await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toMatch(/^Model choices unavailable/));
			expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(7);
			view.rerender(
				<QueryClientProvider client={queryClient}>
					<CloudSessionChatSurface session={{ ...session, runtimeConnected: false, cloud: { orgId: "org-1" } }} />
				</QueryClientProvider>,
			);
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBeUndefined());
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not ask a deleted session for models and loads them once its restored worker connects", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [{ id: "codex-test", displayName: "Codex Test", default: true }] });
		cloudMocks.resumeSession.mockReset().mockResolvedValue({});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const deleted = { ...session, cloud: { orgId: "org-1" }, isTerminated: true, runtimeConnected: false, terminalGeneration: "15702" };
		const view = render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={deleted} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps).toHaveBeenCalled());
		expect(cloudMocks.listChatModels).not.toHaveBeenCalled();
		expect(cloudMocks.resumeSession).not.toHaveBeenCalled();
		expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBeUndefined();

		// Restore clears the terminated flag before the new worker connects:
		// nothing is asked, and nothing reads as an error, until it does.
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...deleted, isTerminated: false }} />
			</QueryClientProvider>,
		);
		expect(cloudMocks.listChatModels).not.toHaveBeenCalled();
		expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBeUndefined();
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...deleted, isTerminated: false, runtimeConnected: true, terminalGeneration: "15704" }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].models).toEqual([
			{ id: "codex-test", displayName: "Codex Test", default: true },
		]));
		expect(cloudMocks.listChatModels).toHaveBeenCalledTimes(1);
		expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBeUndefined();
	});

	it("restores an archived session before its message, and sends nothing when the restore is refused", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.sendSessionMessage.mockReset().mockResolvedValue({ event: {} });
		restoreSession.mockReset()
			.mockResolvedValueOnce({ status: "error", message: "Restore refused" })
			.mockResolvedValueOnce({ status: "success" });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const archived = { ...session, cloud: { orgId: "org-1" }, isTerminated: true, runtimeConnected: false };
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={archived} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps).toHaveBeenCalled());
		// Opening it restored nothing.
		expect(restoreSession).not.toHaveBeenCalled();

		await expect(cloudMocks.chatProps.mock.lastCall?.[0].onSend("hello", [], "message-1"))
			.rejects.toMatchObject({ code: "SESSION_RESTORE_FAILED", message: "Restore refused" });
		expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();

		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("hello", [], "message-1");
		expect(restoreSession).toHaveBeenCalledTimes(2);
		expect(restoreSession).toHaveBeenLastCalledWith(session.id, undefined, "org-1");
		expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce();
		expect(cloudMocks.sendSessionMessage).toHaveBeenCalledWith("org-1", session.id, expect.objectContaining({ text: "hello" }), { idempotencyKey: "message-1" });
		expect(restoreSession.mock.invocationCallOrder[1]).toBeLessThan(cloudMocks.sendSessionMessage.mock.invocationCallOrder[0]!);
	});

	it("sends a message held by a restore to its own session after another one opened", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.sendSessionMessage.mockReset().mockResolvedValue({ event: {} });
		let finishRestore: (result: { status: "success" }) => void = () => {};
		restoreSession.mockReset().mockReturnValueOnce(new Promise((resolve) => { finishRestore = resolve; }));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const archived = { ...session, cloud: { orgId: "org-1" }, isTerminated: true, runtimeConnected: false };
		const other = { ...session, id: "cloud-other", cloud: { orgId: "org-2" } };
		const view = render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={archived} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps).toHaveBeenCalled());
		const sent = cloudMocks.chatProps.mock.lastCall?.[0].onSend("hello", [], "message-1");
		// The composer shows the restore while it runs.
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].resumingAgent).toBe(true));

		view.rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={other} /></QueryClientProvider>);
		await act(async () => {
			finishRestore({ status: "success" });
			await sent;
		});
		expect(cloudMocks.sendSessionMessage).toHaveBeenCalledOnce();
		expect(cloudMocks.sendSessionMessage).toHaveBeenCalledWith("org-1", session.id, expect.objectContaining({ text: "hello" }), { idempotencyKey: "message-1" });
		// Not the other session's restore.
		expect(cloudMocks.chatProps.mock.lastCall?.[0].resumingAgent).toBe(false);
	});

	it("leaves restoring a session shared from another organization to its owner", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.sendSessionMessage.mockReset().mockResolvedValue({ event: {} });
		restoreSession.mockReset();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1", shared: true }, isTerminated: true, runtimeConnected: false }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps).toHaveBeenCalled());
		// A message to it would wait unanswered, so the composer says who can restore it.
		expect(cloudMocks.chatProps.mock.lastCall?.[0].composerLockedPlaceholder).toBe("Only the owner can restore this archived session");
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("hello", [], "message-1").catch(() => undefined);
		expect(restoreSession).not.toHaveBeenCalled();
	});

	it("says a session deleted under the composer must be restored", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockReset();
		cloudMocks.resumeSession.mockReset().mockRejectedValue(
			new CloudCpError("This session was deleted. Restore it to continue.", { status: 409, code: "SESSION_TERMINATED" }),
		);
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		// The session list has not caught up with the delete yet; its worker is gone.
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, runtimeConnected: false, cloud: { orgId: "org-1" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError)
			.toBe("This session was deleted. Restore it to continue."));
		expect(cloudMocks.listChatModels).not.toHaveBeenCalled();
	});

	it("shows provider models and sends the selected model and effort with the next turn", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [{ id: "codex-test", displayName: "Codex Test", default: true, efforts: ["low", "high"] }] });
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].models).toEqual([
			{ id: "codex-test", displayName: "Codex Test", default: true, efforts: ["low", "high"] },
		]));
		expect(cloudMocks.chatProps.mock.lastCall?.[0].onChooseSettings).toBeTypeOf("function");
		cloudMocks.chatProps.mock.lastCall?.[0].onChooseSettings({ model: "codex-test", reasoningEffort: "high" });
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("hello", [], "message-2");
		expect(cloudMocks.sendSessionMessage).toHaveBeenCalledWith("org-1", session.id, {
			text: "hello", model: "codex-test", reasoningEffort: "high",
		}, { idempotencyKey: "message-2" });
	});

	it("uses the Codex model and effort last selected in the TUI", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({
			models: [{ id: "tui-model", displayName: "TUI Model", default: false, efforts: ["low", "high"] }],
			model: "tui-model", reasoningEffort: "high",
		});
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		localStorage.setItem("cloud-chat-settings:org-1:session-1:codex", JSON.stringify({ model: "old-chat-model", reasoningEffort: "low" }));
		// The session moved to the terminal on its Chat pick; /model changed it there.
		recordCloudTerminalSelection("org-1", session.id, "codex");
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}>
			<CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} />
		</QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings).toMatchObject({ model: "tui-model", reasoningEffort: "high" }));
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("continue", [], "native-settings");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, {
			text: "continue", model: "tui-model", reasoningEffort: "high",
		}, { idempotencyKey: "native-settings" });
	});

	it("keeps a Chat selector change made while the native model request is in flight", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		let resolveModels!: (value: { models: { id: string; displayName: string; default: boolean; efforts: string[] }[]; model: string; reasoningEffort: string }) => void;
		cloudMocks.listChatModels.mockReturnValue(new Promise((resolve) => { resolveModels = resolve; }));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={queryClient}>
			<CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} />
		</QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.listChatModels).toHaveBeenCalled());
		act(() => cloudMocks.chatProps.mock.lastCall?.[0].onChooseSettings({ model: "new-chat-model", reasoningEffort: "xhigh" }));
		await act(async () => resolveModels({
			models: [{ id: "old-tui-model", displayName: "Old TUI Model", default: false, efforts: ["low"] }],
			model: "old-tui-model", reasoningEffort: "low",
		}));
		expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings).toMatchObject({ model: "new-chat-model", reasoningEffort: "xhigh" });
	});

	it.each(["worker", "orchestrator"] as const)("shows Claude models for a %s and restores its native selection", async (kind) => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({
			models: [{ id: "claude-sonnet", displayName: "Claude Sonnet", default: true, efforts: ["medium", "high"] }],
			model: "claude-sonnet", reasoningEffort: "high",
		});
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, kind, provider: "claude-code", cloud: { orgId: "org-1" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].models).toEqual([
			{ id: "claude-sonnet", displayName: "Claude Sonnet", default: true, efforts: ["medium", "high"] },
		]));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings).toMatchObject({ model: "claude-sonnet", reasoningEffort: "high" }));
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("continue", [], `claude-${kind}`);
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, {
			text: "continue", model: "claude-sonnet", reasoningEffort: "high",
		}, { idempotencyKey: `claude-${kind}` });
	});

	it.each([
		["claude-code", "trusted", ["default", "accept-edits", "auto", "bypass-permissions"], "accept-edits"],
		["cursor", "trusted", ["default", "accept-edits", "auto", "bypass-permissions"], "auto"],
		["codex", "trusted", ["default", "accept-edits", "auto", "bypass-permissions"], "accept-edits"],
	] as const)("offers Cloud %s approval modes and sends the selected policy", async (provider, ceiling, modes, chosen) => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider, cloud: { orgId: "org-1", permissionMode: ceiling } }} />
			</QueryClientProvider>,
		);
		const props = cloudMocks.chatProps.mock.lastCall?.[0];
		expect(props.configOptions).toBeUndefined();
		expect(props.approvalModes).toEqual(modes);
		act(() => props.onChooseSettings({ approvalMode: chosen }, "approvalMode"));
		await props.onSend("hello", [], `mode-${provider}`);
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, {
			text: "hello", mode: ceiling, approvalMode: chosen,
		}, { idempotencyKey: `mode-${provider}` });
	});

	it("does not offer a mode above the Cloud session ceiling", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1", permissionMode: "standard" } }} />
			</QueryClientProvider>,
		);
		const props = cloudMocks.chatProps.mock.lastCall?.[0];
		expect(props.approvalModes).toEqual(["accept-edits", "auto"]);
		expect(props.snapshot.settings?.approvalMode).toBe("auto");
		act(() => props.onChooseSettings({ approvalMode: "bypass-permissions" }, "approvalMode"));
		await props.onSend("hello", [], "capped-message");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, {
			text: "hello", mode: "standard",
		}, { idempotencyKey: "capped-message" });
	});

	it("does not carry one Cloud session's model selection into another session", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [{ id: "codex-test", displayName: "Codex Test", default: true }] });
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const view = render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].onChooseSettings).toBeTypeOf("function"));
		cloudMocks.chatProps.mock.lastCall?.[0].onChooseSettings({ model: "codex-test" });
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, id: "session-2", cloud: { orgId: "org-1" } }} />
			</QueryClientProvider>,
		);
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("next", [], "message-3");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", "session-2", { text: "next" }, { idempotencyKey: "message-3" });
	});

	it("does not carry Codex selections into another harness in the same session", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [{ id: "codex-test", displayName: "Codex Test", default: true }] });
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const view = render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].onChooseSettings).toBeTypeOf("function"));
		act(() => cloudMocks.chatProps.mock.lastCall?.[0].onChooseSettings({ model: "codex-test" }));
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("next", [], "after-handoff");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, {
			text: "next", mode: "trusted",
		}, { idempotencyKey: "after-handoff" });
	});

	// "Accept edits" picked on one device was missing on the next: the composer
	// showed the default and the turn ran with full permissions.
	describe("the owner's permission mode across devices", () => {
		const KEY = "cloud-chat-settings:org-1:session-1:claude-code";
		const PROJECT_KEY = "cloud-chat-approval:org-1:project-1:claude-code";
		const live = (chatSettings: CloudCpSessionLive["chatSettings"]): CloudCpSessionLive => ({
			type: "session.live", viewers: [], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false, you: "user-1", chatSettings, canConfigure: true,
		});
		const chat = () => cloudMocks.chatProps.mock.lastCall?.[0];
		const kept = () => JSON.parse(localStorage.getItem(KEY) ?? "{}");
		const keep = (settings: Record<string, unknown>) => localStorage.setItem(KEY, JSON.stringify({ ...settings, approvalModeChosen: true }));
		const pick = (approvalMode: string) => act(() => chat().onChooseSettings({ approvalMode }, "approvalMode"));
		const shown = () => chat()?.snapshot.settings?.approvalMode;
		const sentMode = async (id: string) => {
			await act(async () => { await chat().onSend("go", [], id); });
			return cloudMocks.sendSessionMessage.mock.lastCall?.[2].approvalMode;
		};
		const prompt = (sequence: number, payload: Record<string, unknown>) => ({
			sessionId: session.id, sequence, type: "chat.user_message", payload: { turnId: `turn-${sequence}`, text: "x", ...payload }, createdAt: session.updatedAt,
		});
		beforeEach(() => {
			cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
			cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
			cloudMocks.sendSessionMessage.mockReset().mockResolvedValue({ event: {} });
			cloudMocks.setSessionChatSettings.mockReset().mockResolvedValue({});
			cloudMocks.chatProps.mockClear();
			reconnectEvents.mockReset();
		});
		const savedModes = () => cloudMocks.setSessionChatSettings.mock.calls.map(([, , settings]) => settings.approvalMode);
		async function open(first?: CloudCpSessionLive, runtimeConnected = true) {
			cloudLive.current = first;
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
			const draw = (provider = "claude-code", id = session.id) => <QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, id, runtimeConnected, provider: provider as "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>;
			const view = render(draw());
			await waitFor(() => expect(chat()?.onSend).toBeTypeOf("function"));
			await waitFor(() => expect(cloudMocks.listChatEvents).toHaveBeenCalled());
			await waitFor(() => expect(queryClient.isFetching({ queryKey: ["cloud-chat-events"] })).toBe(0));
			return { ...view, queryClient, show: async (next: CloudCpSessionLive | undefined, provider?: string, id?: string) => {
				cloudLive.current = next;
				await act(async () => { view.rerender(draw(provider, id)); });
			} };
		}

		it("retries a stricter mode when reopening a paused chat without replacing Cloud's model", async () => {
			keep({ model: "sonnet", approvalMode: "accept-edits", unsavedApproval: { replaces: ["bypass-permissions"] } });
			localStorage.setItem("cloud-chat-native:org-1:session-1:claude-code", JSON.stringify({ model: "sonnet" }));
			await open(live({ model: "opus", reasoningEffort: "high", approvalMode: "bypass-permissions" }), false);
			expect(shown()).toBe("accept-edits");
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenCalledWith("org-1", session.id, {
				model: "opus", reasoningEffort: "high", approvalMode: "accept-edits",
			}));
			await waitFor(() => expect(kept()).not.toHaveProperty("unsavedApproval"));
			expect(cloudMocks.listChatModels).not.toHaveBeenCalled();
		});

		it("seeds a paused chat's settings from the owner's kept mode and last native model", async () => {
			keep({ model: "sonnet", approvalMode: "accept-edits" });
			localStorage.setItem("cloud-chat-native:org-1:session-1:claude-code", JSON.stringify({ model: "sonnet" }));
			await open(live({}), false);
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenCalledWith("org-1", session.id, {
				model: "sonnet", approvalMode: "accept-edits",
			}));
		});

		it("saves only the stricter mode while a paused chat still has the previous agent's model", async () => {
			keep({ model: "gpt-6.3-astra", approvalMode: "accept-edits", unsavedApproval: { replaces: [] } });
			localStorage.setItem("cloud-chat-native:org-1:session-1:claude-code", JSON.stringify({ model: "gpt-6.3-astra" }));
			cloudMocks.listChatEvents.mockResolvedValue({ events: [{ sessionId: session.id, sequence: 10, type: "chat.agent_switched",
				payload: { sourceHarness: "codex", sourceModel: "gpt-6.3-astra", targetHarness: "claude-code" }, createdAt: session.updatedAt }], hasMore: false, nextAfter: 10 });
			await open(live({}), false);
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenCalledWith("org-1", session.id, { approvalMode: "accept-edits" }));
			expect(kept().model).toBe("gpt-6.3-astra");
		});

		it("saves a stricter mode even when the local model cannot be sent", async () => {
			keep({ model: "retired", approvalMode: "accept-edits", unsavedApproval: { replaces: ["bypass-permissions"] } });
			cloudMocks.listChatModels.mockResolvedValue({ models: [{ id: "opus", displayName: "Opus", default: true }] });
			const view = await open();
			await waitFor(() => expect(chat().commandError).toContain("retired"));
			await view.show(live({ model: "opus", approvalMode: "bypass-permissions" }));
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenCalledWith("org-1", session.id, {
				model: "opus", approvalMode: "accept-edits",
			}));
			expect(kept().model).toBe("retired");
			await expect(chat().onSend("stay put")).rejects.toThrow("retired");
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
		});

		it("shows and sends the mode picked on another device", async () => {
			await open(live({ approvalMode: "accept-edits" }));
			expect(shown()).toBe("accept-edits");
			expect(await sentMode("follow")).toBe("accept-edits");
		});

		it("replaces this computer's older, wider mode with the one saved in Cloud, and keeps it for the next open", async () => {
			keep({ model: "opus", approvalMode: "bypass-permissions" });
			await open(live({ approvalMode: "accept-edits" }));
			expect(await sentMode("stale")).toBe("accept-edits");
			expect(kept()).toMatchObject({ model: "opus", approvalMode: "accept-edits" });
			expect(cloudMocks.setSessionChatSettings).not.toHaveBeenCalled();
		});

		it("puts the mode saved in Cloud before the one remembered for the project", async () => {
			localStorage.setItem(PROJECT_KEY, JSON.stringify({ approvalMode: "bypass-permissions", approvalModeChosen: true }));
			await open(live({ approvalMode: "accept-edits" }));
			expect(await sentMode("project")).toBe("accept-edits");
			expect(chat().rememberedPermissionMode).toBe("bypass-permissions");
		});

		it("keeps the mode saved in Cloud when only the model is changed here", async () => {
			await open(live({ model: "opus", approvalMode: "accept-edits" }));
			act(() => chat().onChooseSettings({ ...chat().snapshot.settings, model: "sonnet" }, "model"));
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", session.id, { model: "sonnet", approvalMode: "accept-edits" }));
		});

		it("leaves the model saved in Cloud alone when only the mode is changed here", async () => {
			await open(live({ model: "opus", reasoningEffort: "high" }));
			pick("auto");
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", session.id, { model: "opus", reasoningEffort: "high", approvalMode: "auto" }));
		});

		it("keeps the last of two quick picks while they are saved, and follows the other devices again after", async () => {
			const answers: (() => void)[] = [];
			cloudMocks.setSessionChatSettings.mockReset().mockImplementation(() => new Promise<object>((resolve) => { answers.push(() => resolve({})); }));
			const view = await open(live({ approvalMode: "default" }));
			pick("accept-edits");
			await waitFor(() => expect(answers).toHaveLength(1));
			pick("bypass-permissions");
			await view.show(live({ approvalMode: "accept-edits" }));
			expect(await sentMode("saving")).toBe("bypass-permissions");
			// The second save waits for the first, so it is the one Cloud ends with.
			expect(cloudMocks.setSessionChatSettings).toHaveBeenCalledTimes(1);
			await act(async () => { answers[0]?.(); });
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenCalledTimes(2));
			expect(cloudMocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", session.id, { approvalMode: "bypass-permissions" });
			await view.show(live({ approvalMode: "accept-edits" }));
			expect(shown()).toBe("bypass-permissions");
			await act(async () => { answers[1]?.(); });
			expect(shown()).toBe("bypass-permissions");
			await view.show(live({ approvalMode: "bypass-permissions" }));
			expect(kept()).not.toHaveProperty("unsavedApproval");
			await view.show(live({ approvalMode: "default" }));
			expect(shown()).toBe("default");
		});

		// Seen on two phones: the other phone's newer pick was taken for this one's own late save.
		it.each([["while the chat stays open", false], ["after the app was closed", true]])("gives way to a mode another device saved when this computer's own saves of it and of a wider one failed, %s", async (_when, reopened) => {
			cloudMocks.setSessionChatSettings.mockReset().mockRejectedValue(new CloudCpError("Bad gateway", { status: 502 }));
			const view = await open(live({ approvalMode: "default" }));
			pick("accept-edits");
			await waitFor(() => expect(savedModes()).toEqual(["accept-edits"]));
			pick("bypass-permissions");
			await waitFor(() => expect(savedModes()).toEqual(["accept-edits", "bypass-permissions"]));
			await act(async () => {});
			cloudMocks.setSessionChatSettings.mockReset().mockResolvedValue({});
			if (reopened) {
				view.unmount();
				await open(live({ approvalMode: "accept-edits" }));
			} else await view.show(live({ approvalMode: "accept-edits" }));
			expect(shown()).toBe("accept-edits");
			expect(await sentMode("strict")).toBe("accept-edits");
			expect(cloudMocks.setSessionChatSettings).not.toHaveBeenCalled();
		});

		it("saves nothing after a save that never reached Cloud until Cloud's settings are read again", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			try {
				let fail: () => void = () => {};
				cloudMocks.setSessionChatSettings.mockReset().mockResolvedValue({})
					.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(new CloudCpError("fetch failed", { status: 0 })); }));
				reconnectEvents.mockImplementation(() => { cloudLive.current = undefined; });
				const view = await open(live({ approvalMode: "default" }));
				pick("accept-edits");
				await waitFor(() => expect(savedModes()).toEqual(["accept-edits"]));
				pick("bypass-permissions");
				await act(async () => { fail(); });
				expect(reconnectEvents).toHaveBeenCalledExactlyOnceWith({ baseUrl: "", orgId: "org-1", sessionId: session.id });
				await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_SHARE_RETRY_MS * 3); });
				expect(savedModes()).toEqual(["accept-edits"]);
				await view.show(live({ approvalMode: "accept-edits" }));
				await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_SHARE_RETRY_MS * 2); });
				expect(shown()).toBe("accept-edits");
				expect(await sentMode("fresh")).toBe("accept-edits");
				expect(savedModes()).toEqual(["accept-edits"]);
			} finally {
				vi.useRealTimers();
			}
		});

		it.each([
			["reconnects at once and sends with the mode Cloud holds now", "default", "bypass-permissions", "accept-edits", "accept-edits"],
			["sends with the mode Cloud last held when Cloud can't be read", "default", "bypass-permissions", undefined, "default"],
			["waits again for the next message", "auto", "accept-edits", undefined, "accept-edits"],
		])("with a pick Cloud does not hold, %s", async (_what, before, picked, now, expected) => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			try {
				cloudMocks.setSessionChatSettings.mockReset().mockResolvedValue({}).mockRejectedValueOnce(new CloudCpError("fetch failed", { status: 0 }));
				reconnectEvents.mockImplementation(() => { cloudLive.current = undefined; });
				const view = await open(live({ approvalMode: before as "auto" }));
				pick(picked);
				await waitFor(() => expect(reconnectEvents).toHaveBeenCalledTimes(1));
				await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_WAIT_MS * 4); });
				let sent: Promise<unknown> | undefined;
				act(() => { sent = chat().onSend("go", [], "first"); });
				await act(async () => { await vi.advanceTimersByTimeAsync(100); });
				expect(reconnectEvents).toHaveBeenCalledTimes(2);
				expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
				if (now) await view.show(live({ approvalMode: now as "auto" }));
				await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_WAIT_MS + 100); await sent; });
				expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2].approvalMode).toBe(expected);
				expect(shown()).toBe(expected);
				if (before !== "auto") return;
				act(() => { sent = chat().onSend("again", [], "second"); });
				await act(async () => { await vi.advanceTimersByTimeAsync(100); });
				expect(cloudMocks.sendSessionMessage).toHaveBeenCalledTimes(1);
				await view.show(live({ approvalMode: "default" }));
				await act(async () => { await vi.advanceTimersByTimeAsync(100); await sent; });
				expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2].approvalMode).toBe("default");
			} finally {
				vi.useRealTimers();
			}
		});

		it("does not let a wider mode picked long before Cloud's settings loaded replace a stricter one", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			try {
				cloudMocks.listChatEvents.mockResolvedValue({ events: [prompt(1, { approvalMode: "accept-edits", authorUserId: "user-1" })], hasMore: false, nextAfter: 1 });
				const view = await open();
				pick("bypass-permissions");
				await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_WAIT_MS + 100); });
				let sent: Promise<unknown> | undefined;
				act(() => { sent = chat().onSend("go", [], "late"); });
				await act(async () => { await vi.advanceTimersByTimeAsync(100); });
				expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
				// Cloud's settings never came: another device may have picked since.
				await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_WAIT_MS + 100); await sent; });
				expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2].approvalMode).toBe("accept-edits");
				await view.show(live({ approvalMode: "accept-edits" }));
				expect(shown()).toBe("accept-edits");
				expect(savedModes()).toEqual([]);
			} finally {
				vi.useRealTimers();
			}
		});

		it("saves a pick whose save failed when the chat is opened again", async () => {
			cloudMocks.setSessionChatSettings.mockReset().mockRejectedValue(new Error("offline"));
			const view = await open(live({ approvalMode: "bypass-permissions" }));
			pick("accept-edits");
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenCalled());
			view.unmount();
			cloudMocks.setSessionChatSettings.mockReset().mockResolvedValue({});
			await open(live({ approvalMode: "bypass-permissions" }));
			expect(shown()).toBe("accept-edits");
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", session.id, { approvalMode: "accept-edits" }));
		});

		it("gives way to a stricter mode another device saved while this computer's pick was not", async () => {
			cloudMocks.setSessionChatSettings.mockReset().mockRejectedValue(new Error("offline"));
			const view = await open(live({ approvalMode: "auto" }));
			pick("bypass-permissions");
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenCalled());
			view.unmount();
			cloudMocks.setSessionChatSettings.mockReset().mockResolvedValue({});
			await open(live({ approvalMode: "default" }));
			expect(shown()).toBe("default");
			expect(cloudMocks.setSessionChatSettings).not.toHaveBeenCalled();
		});

		it("holds a message sent before the live settings loaded until they have", async () => {
			const view = await open();
			const sent = chat().onSend("go", [], "early");
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
			await view.show(live({ approvalMode: "accept-edits" }));
			await act(async () => { await sent; });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2].approvalMode).toBe("accept-edits");
		});

		it("sends with the stricter of the kept mode and the last one sent when the live settings never load", async () => {
			keep({ approvalMode: "bypass-permissions" });
			cloudMocks.listChatEvents.mockResolvedValue({ events: [prompt(1, { approvalMode: "accept-edits", authorUserId: "user-1" })], hasMore: false, nextAfter: 1 });
			await open();
			vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
			onTestFinished(() => { vi.useRealTimers(); });
			const sent = chat().onSend("go", [], "never");
			await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_WAIT_MS + 100); await sent; });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2].approvalMode).toBe("accept-edits");
			expect(shown()).toBe("accept-edits");
		});

		it("takes the mode the task was started with from its first message when no device saved it", async () => {
			cloudMocks.listChatEvents.mockResolvedValue({ events: [prompt(1, { approvalMode: "accept-edits", authorUserId: "user-1" }), prompt(2, { approvalMode: "auto", authorUserId: "someone" })], hasMore: false, nextAfter: 2 });
			await open(live({}));
			await waitFor(() => expect(shown()).toBe("accept-edits"));
			expect(await sentMode("history")).toBe("accept-edits");
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", session.id, { approvalMode: "accept-edits" }));
		});

		it("sends no mode in a chat where nobody picked one", async () => {
			await open(live({ model: "opus" }));
			expect(await sentMode("nobody")).toBeUndefined();
			expect(cloudMocks.setSessionChatSettings).not.toHaveBeenCalled();
		});

		it("waits again for another chat's settings, and follows a stricter mode sent elsewhere, after one never loaded", async () => {
			keep({ approvalMode: "bypass-permissions" });
			localStorage.setItem("cloud-chat-settings:org-1:session-2:claude-code", JSON.stringify({ approvalMode: "bypass-permissions", approvalModeChosen: true }));
			const view = await open();
			vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
			onTestFinished(() => { vi.useRealTimers(); });
			let sent = chat().onSend("go", [], "never-1");
			await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_WAIT_MS + 100); await sent; });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2].approvalMode).toBe("bypass-permissions");
			cloudMocks.listChatEvents.mockResolvedValue({ events: [prompt(1, { approvalMode: "accept-edits", authorUserId: "user-1" })], hasMore: false, nextAfter: 1 });
			await act(async () => { void view.queryClient.invalidateQueries({ queryKey: ["cloud-chat-events"] }); await vi.advanceTimersByTimeAsync(200); });
			await act(async () => { sent = chat().onSend("go", [], "never-2"); await vi.advanceTimersByTimeAsync(0); await sent; });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2].approvalMode).toBe("accept-edits");
			await view.show(undefined, "claude-code", "session-2");
			sent = chat().onSend("go", [], "other");
			await act(async () => { await vi.advanceTimersByTimeAsync(200); });
			expect(cloudMocks.sendSessionMessage).toHaveBeenCalledTimes(2);
			await view.show(live({ approvalMode: "accept-edits" }), "claude-code", "session-2");
			await act(async () => { await vi.advanceTimersByTimeAsync(200); await sent; });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2].approvalMode).toBe("accept-edits");
		});

		it("holds a message for Cloud's settings when the unsaved pick is from an earlier visit", async () => {
			keep({ approvalMode: "bypass-permissions", unsavedApproval: { replaces: ["default"] } });
			const view = await open();
			const sent = chat().onSend("go", [], "stored");
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
			await view.show(live({ approvalMode: "accept-edits" }));
			await act(async () => { await sent; });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2].approvalMode).toBe("accept-edits");
		});

		it("sends with the strictest of an earlier visit's unsaved pick, the mode it replaces and the last one sent when the live settings never load", async () => {
			keep({ approvalMode: "bypass-permissions", unsavedApproval: { replaces: ["default"] } });
			cloudMocks.listChatEvents.mockResolvedValue({ events: [prompt(1, { approvalMode: "accept-edits", authorUserId: "user-1" })], hasMore: false, nextAfter: 1 });
			await open();
			vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
			onTestFinished(() => { vi.useRealTimers(); });
			const sent = chat().onSend("go", [], "stored-never");
			await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_WAIT_MS + 100); await sent; });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2].approvalMode).toBe("default");
		});

		it("does not count a pick that was never sent to Cloud as one the next pick replaces", async () => {
			const view = await open(live({ approvalMode: "default" }));
			await view.show(undefined);
			pick("accept-edits");
			pick("bypass-permissions");
			await view.show(live({ approvalMode: "accept-edits" }));
			expect(shown()).toBe("accept-edits");
			expect(cloudMocks.setSessionChatSettings).not.toHaveBeenCalled();
		});

		it("puts a stricter mode sent later before the kept one when Cloud holds none", async () => {
			keep({ approvalMode: "bypass-permissions" });
			cloudMocks.listChatEvents.mockResolvedValue({ events: [prompt(1, { approvalMode: "accept-edits", authorUserId: "user-1" })], hasMore: false, nextAfter: 1 });
			await open(live({ model: "opus" }));
			expect(await sentMode("erased")).toBe("accept-edits");
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", session.id, { model: "opus", approvalMode: "accept-edits" }));
			expect(cloudMocks.setSessionChatSettings).toHaveBeenCalledTimes(1);
		});

		it("puts a stricter mode sent later before an earlier visit's unsaved pick when Cloud holds none", async () => {
			keep({ approvalMode: "bypass-permissions", unsavedApproval: { replaces: ["default"] } });
			cloudMocks.listChatEvents.mockResolvedValue({ events: [prompt(1, { approvalMode: "accept-edits", authorUserId: "user-1" })], hasMore: false, nextAfter: 1 });
			await open(live({ model: "opus" }));
			expect(await sentMode("older-pick")).toBe("accept-edits");
			await waitFor(() => expect(savedModes()).toEqual(["accept-edits"]));
		});

		it("keeps a wider mode picked after the last message when Cloud holds none and its save fails", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			try {
				cloudMocks.listChatEvents.mockResolvedValue({ events: [prompt(1, { approvalMode: "accept-edits", authorUserId: "user-1" })], hasMore: false, nextAfter: 1 });
				cloudMocks.setSessionChatSettings.mockReset().mockRejectedValue(new CloudCpError("Bad gateway", { status: 502 }));
				await open(live({ model: "opus" }));
				pick("bypass-permissions");
				await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_SHARE_RETRY_MS * 3); });
				expect(shown()).toBe("bypass-permissions");
			} finally {
				vi.useRealTimers();
			}
		});

		it("saves and sends no kept mode from a reopened chat's old history before the new one is read", async () => {
			keep({ approvalMode: "bypass-permissions" });
			let answer: (page: unknown) => void = () => {};
			cloudMocks.listChatEvents.mockReset().mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
			cloudLive.current = live({});
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
			queryClient.setQueryData(["cloud-chat-events", "org-1", session.id], [prompt(1, {})]);
			render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} /></QueryClientProvider>);
			await waitFor(() => expect(cloudMocks.listChatEvents).toHaveBeenCalled());
			let sent: Promise<unknown> | undefined;
			act(() => { sent = chat().onSend("go", [], "cached"); });
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
			expect(cloudMocks.setSessionChatSettings).not.toHaveBeenCalled();
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
			cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 2 });
			await act(async () => { answer({ events: [prompt(2, { approvalMode: "accept-edits", authorUserId: "user-1" })], hasMore: false, nextAfter: 2 }); });
			await act(async () => { await sent; });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2].approvalMode).toBe("accept-edits");
			await waitFor(() => expect(savedModes()).toEqual(["accept-edits"]));
		});

		it.each([["the history was read", false], ["the history can't be read", true]])("gives way to a stricter mode saved an hour after an offline pick when %s", async (_when, unread) => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			try {
				if (unread) cloudMocks.listChatEvents.mockReset().mockRejectedValue(new CloudCpError("fetch failed", { status: 0 }));
				const view = await open();
				pick("bypass-permissions");
				vi.setSystemTime(Date.now() + 3_600_000);
				await view.show(live({ approvalMode: "accept-edits" }));
				await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_SHARE_RETRY_MS * 2); });
				expect(shown()).toBe("accept-edits");
				expect(savedModes()).toEqual([]);
			} finally {
				vi.useRealTimers();
			}
		});

		it("saves no mode remembered for the project before the history names the chat's own", async () => {
			localStorage.setItem(PROJECT_KEY, JSON.stringify({ approvalMode: "bypass-permissions", approvalModeChosen: true }));
			let answer: (page: unknown) => void = () => {};
			cloudMocks.listChatEvents.mockReset().mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
			cloudLive.current = live({});
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
			render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} /></QueryClientProvider>);
			await waitFor(() => expect(cloudMocks.listChatEvents).toHaveBeenCalled());
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
			expect(cloudMocks.setSessionChatSettings).not.toHaveBeenCalled();
			await act(async () => { answer({ events: [prompt(1, { approvalMode: "accept-edits", authorUserId: "user-1" })], hasMore: false, nextAfter: 1 }); });
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenCalled());
			expect(cloudMocks.setSessionChatSettings.mock.calls).toEqual([["org-1", session.id, { approvalMode: "accept-edits" }]]);
		});

		it("keeps a model still being saved when the mode is changed after it", async () => {
			const answers: (() => void)[] = [];
			cloudMocks.setSessionChatSettings.mockReset().mockImplementation(() => new Promise<object>((resolve) => { answers.push(() => resolve({})); }));
			await open(live({ model: "opus", approvalMode: "default" }));
			act(() => chat().onChooseSettings({ ...chat().snapshot.settings, model: "sonnet" }, "model"));
			act(() => chat().onChooseSettings({ ...chat().snapshot.settings, approvalMode: "auto" }, "approvalMode"));
			await waitFor(() => expect(answers).toHaveLength(1));
			await act(async () => { answers[0]?.(); });
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenCalledTimes(2));
			expect(cloudMocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", session.id, { model: "sonnet", approvalMode: "auto" });
		});

		it("keeps the newest model for the next mode save when its own save failed after an older one worked", async () => {
			const answers: ((worked: boolean) => void)[] = [];
			cloudMocks.setSessionChatSettings.mockReset().mockImplementation(() => new Promise<object>((resolve, reject) => { answers.push((worked) => worked ? resolve({}) : reject(new Error("offline"))); }));
			await open(live({ model: "opus", approvalMode: "default" }));
			act(() => chat().onChooseSettings({ ...chat().snapshot.settings, model: "sonnet" }, "model"));
			act(() => chat().onChooseSettings({ ...chat().snapshot.settings, model: "haiku" }, "model"));
			await waitFor(() => expect(answers).toHaveLength(1));
			await act(async () => { answers[0]?.(true); });
			await waitFor(() => expect(answers).toHaveLength(2));
			await act(async () => { answers[1]?.(false); });
			act(() => chat().onChooseSettings({ ...chat().snapshot.settings, approvalMode: "auto" }, "approvalMode"));
			await waitFor(() => expect(answers).toHaveLength(3));
			expect(cloudMocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", session.id, { model: "haiku", approvalMode: "auto" });
		});

		it("keeps a chat's unsaved model for its next mode save after another chat saved its own", async () => {
			cloudMocks.setSessionChatSettings.mockReset().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({});
			const mine = live({ model: "opus", approvalMode: "default" });
			const view = await open(mine);
			act(() => chat().onChooseSettings({ ...chat().snapshot.settings, model: "sonnet" }, "model"));
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenCalledTimes(1));
			await view.show(live({ model: "opus", approvalMode: "default" }), "claude-code", "session-2");
			await waitFor(() => expect(chat().snapshot.settings?.approvalMode).toBe("default"));
			act(() => chat().onChooseSettings({ ...chat().snapshot.settings, model: "haiku" }, "model"));
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", "session-2", { model: "haiku", approvalMode: "default" }));
			await view.show(mine);
			act(() => chat().onChooseSettings({ ...chat().snapshot.settings, approvalMode: "auto" }, "approvalMode"));
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", session.id, { model: "sonnet", approvalMode: "auto" }));
		});

		it("sends a waiting message at once, with the stricter mode, when the chat is closed", async () => {
			keep({ approvalMode: "bypass-permissions" });
			cloudMocks.listChatEvents.mockResolvedValue({ events: [prompt(1, { approvalMode: "accept-edits", authorUserId: "user-1" })], hasMore: false, nextAfter: 1 });
			const view = await open();
			void chat().onSend("go", [], "closed");
			view.unmount();
			await waitFor(() => expect(cloudMocks.sendSessionMessage).toHaveBeenCalledTimes(1), { timeout: 1_000 });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2].approvalMode).toBe("accept-edits");
		});

		it("sends a waiting message with the stricter mode and its own chat's lease when another chat is opened", async () => {
			keep({ approvalMode: "bypass-permissions" });
			const view = await open();
			const sent = chat().onSend("go", [], "left");
			// Sent from another device during the wait.
			cloudMocks.listChatEvents.mockResolvedValue({ events: [prompt(1, { approvalMode: "accept-edits", authorUserId: "user-1" })], hasMore: false, nextAfter: 1 });
			await act(async () => { await view.queryClient.invalidateQueries({ queryKey: ["cloud-chat-events"] }); });
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 150)); });
			const other = { ...live({}), viewers: [{ userId: "someone", name: "Someone" }], composer: { holder: { userId: "user-1", name: "Me" }, epoch: 9, waitlist: [] } } as unknown as CloudCpSessionLive;
			await view.show(other, "claude-code", "session-2");
			await act(async () => { await sent; });
			const [, target, request] = cloudMocks.sendSessionMessage.mock.lastCall!;
			expect(target).toBe(session.id);
			expect(request.approvalMode).toBe("accept-edits");
			expect(request).not.toHaveProperty("composerEpoch");
		});

		it("drops a save still waiting when the agent is switched, also once another chat is open or it is switched back", async () => {
			const answers: (() => void)[] = [];
			cloudMocks.setSessionChatSettings.mockReset().mockImplementation(() => new Promise<object>((resolve) => { answers.push(() => resolve({})); }));
			const view = await open(live({ model: "opus" }));
			act(() => chat().onChooseSettings({ ...chat().snapshot.settings, model: "sonnet" }, "model"));
			act(() => chat().onChooseSettings({ ...chat().snapshot.settings, model: "haiku" }, "model"));
			await waitFor(() => expect(answers).toHaveLength(1));
			await view.show(live({}), "codex");
			await view.show(live({}), "codex", "session-2");
			await view.show(live({ model: "opus" }));
			await act(async () => { answers[0]?.(); });
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
			expect(cloudMocks.setSessionChatSettings).toHaveBeenCalledTimes(1);
		});

		it("saves a missing mode without putting this computer's stored model and Fast mode over Cloud's", async () => {
			keep({ model: "sonnet", fastMode: true, approvalMode: "accept-edits" });
			cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [{ id: "sonnet", displayName: "Sonnet", default: true, supportsFast: true }] });
			await open(live({ model: "haiku", reasoningEffort: "low" }));
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenCalled());
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
			expect(cloudMocks.setSessionChatSettings.mock.calls).toEqual([["org-1", session.id, { model: "haiku", reasoningEffort: "low", approvalMode: "accept-edits" }]]);
		});

		it("keeps a pick back to Cloud's mode marked until the save before it is undone", async () => {
			const answers: (() => void)[] = [];
			cloudMocks.setSessionChatSettings.mockReset().mockImplementation(() => new Promise<object>((resolve) => { answers.push(() => resolve({})); }));
			await open(live({ approvalMode: "default" }));
			pick("bypass-permissions");
			await waitFor(() => expect(answers).toHaveLength(1));
			pick("default");
			await waitFor(() => expect(answers).toHaveLength(1));
			expect(kept()).toMatchObject({ approvalMode: "default", unsavedApproval: { replaces: ["default"] } });
			await act(async () => { answers[0]?.(); });
			await waitFor(() => expect(answers).toHaveLength(2));
			expect(kept()).toMatchObject({ approvalMode: "default", unsavedApproval: { replaces: ["bypass-permissions"] } });
			await act(async () => { answers[1]?.(); });
			await waitFor(() => expect(kept()).not.toHaveProperty("unsavedApproval"));
			expect(cloudMocks.setSessionChatSettings).toHaveBeenCalledTimes(2);
			expect(cloudMocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", session.id, { approvalMode: "default" });
		});

		it("keeps a permission-only save from copying the old agent's model while the stream reconnects", async () => {
			const old = live({ model: "claude-sonnet-5-6", reasoningEffort: "high", approvalMode: "default" });
			const view = await open(old);
			await view.show(old, "codex");
			pick("accept-edits");
			await view.show(live({}), "codex");
			await waitFor(() => expect(cloudMocks.setSessionChatSettings).toHaveBeenCalled());
			for (const [, , saved] of cloudMocks.setSessionChatSettings.mock.calls) expect(saved).toEqual({ approvalMode: "accept-edits" });
			expect(await sentMode("new-agent")).toBe("accept-edits");
		});

		it("uses the inherited model and stricter mode that arrive during the permission wait", async () => {
			keep({ reasoningEffort: "high", approvalMode: "bypass-permissions" });
			const view = await open();
			const sent = chat().onSend("wait for settings", [], "waiting");
			await waitFor(() => expect(chat().busy).toBe(true));
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
			await view.show(live({ model: "claude-sonnet-5-6", approvalMode: "default" }));
			await act(async () => { await sent; });
			expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({
				model: "claude-sonnet-5-6", reasoningEffort: "high", approvalMode: "default",
			});
			expect(kept()).not.toHaveProperty("model");
		});

		it("blocks a newly unavailable inherited model that arrives during the permission wait", async () => {
			cloudMocks.listChatModels.mockResolvedValue({ models: [{ id: "opus", displayName: "Opus", default: true }] });
			const view = await open();
			await waitFor(() => expect(chat().models.length).toBeGreaterThan(0));
			const sent = chat().onSend("wait for settings", [], "waiting");
			const refusal = expect(sent).rejects.toThrow("unavailable-model");
			await waitFor(() => expect(chat().busy).toBe(true));
			await view.show(live({ model: "unavailable-model", approvalMode: "default" }));
			await act(async () => { await refusal; });
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
		});

		it("refuses a message when another device switches the agent during the permission wait", async () => {
			const view = await open();
			const sent = chat().onSend("stay on Claude", [], "waiting");
			const refusal = expect(sent).rejects.toMatchObject({ code: "AGENT_SWITCH_FAILED" });
			await waitFor(() => expect(chat().busy).toBe(true));
			await view.show(live({}), "codex");
			await act(async () => { await refusal; });
			await waitFor(() => expect(chat().commandError).toMatch(/Switched from Claude Code to Codex.*Message not sent/));
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
		});

		it("never saves the old agent's mode for the agent switched to", async () => {
			keep({ approvalMode: "bypass-permissions" });
			const view = await open(live({ model: "opus", approvalMode: "bypass-permissions" }));
			// Cloud clears the settings with the switch, before the session list names the new agent.
			await view.show(live({}));
			await view.show(live({}), "codex");
			expect(await sentMode("switched")).toBeUndefined();
			expect(cloudMocks.setSessionChatSettings).not.toHaveBeenCalled();
		});

		it("reads Cloud's settings again after an agent switch, when the ones it holds are the old agent's", async () => {
			const old = live({ model: "opus", approvalMode: "default" });
			const view = await open(old);
			await view.show(old, "codex");
			expect(reconnectEvents).toHaveBeenCalledWith({ baseUrl: "", orgId: "org-1", sessionId: session.id });
			expect(shown()).not.toBe("default");
			await view.show(live({}), "codex");
			expect(await sentMode("switched-late")).toBeUndefined();
			expect(localStorage.getItem("cloud-chat-settings:org-1:session-1:codex") ?? "").not.toContain("approvalMode");
			expect(cloudMocks.setSessionChatSettings).not.toHaveBeenCalled();
			await view.show(live({ approvalMode: "auto" }), "codex");
			expect(await sentMode("switched-saved")).toBe("auto");
		});

		it.each([[{}], [5], ["default"], [["nonsense"]]])("opens a chat whose stored unsaved pick is damaged (%j)", async (replaces) => {
			keep({ approvalMode: "bypass-permissions", unsavedApproval: { replaces } });
			await open(live({ approvalMode: "default" }));
			expect(shown()).toBe("default");
			expect(cloudMocks.setSessionChatSettings).not.toHaveBeenCalled();
		});
	});

	it("shows a trusted Chat's default without sending it and keeps the user's own choice", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const view = render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].onSend).toBeTypeOf("function"));
		expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings?.approvalMode).toBe("bypass-permissions");
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("first", [], "trusted-1");
		// The worker derives the mode from the session's, stepping down when
		// the adapter does not offer it.
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, {
			text: "first", mode: "trusted",
		}, { idempotencyKey: "trusted-1" });
		// The settings bar sends the shown settings back with an effort change.
		const shown = cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings;
		act(() => cloudMocks.chatProps.mock.lastCall?.[0].onChooseSettings({ ...shown, reasoningEffort: "high" }));
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("effort", [], "trusted-effort");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, {
			text: "effort", reasoningEffort: "high", mode: "trusted",
		}, { idempotencyKey: "trusted-effort" });
		expect(JSON.parse(localStorage.getItem("cloud-chat-settings:org-1:session-1:claude-code") ?? "{}")).not.toHaveProperty("approvalMode");
		act(() => cloudMocks.chatProps.mock.lastCall?.[0].onChooseSettings({ approvalMode: "default" }, "approvalMode"));
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("second", [], "trusted-2");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, {
			text: "second", reasoningEffort: "high", mode: "trusted", approvalMode: "default",
		}, { idempotencyKey: "trusted-2" });
		// The pick is saved as one and survives a remount.
		view.unmount();
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings?.approvalMode).toBe("default"));
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("third", [], "trusted-3");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, {
			text: "third", reasoningEffort: "high", mode: "trusted", approvalMode: "default",
		}, { idempotencyKey: "trusted-3" });
	});

	it("shows the approval mode the project chose, without sending it", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted", currentApprovalMode: "default" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].onSend).toBeTypeOf("function"));
		expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings?.approvalMode).toBe("default");
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("go", [], "project-approval");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, { text: "go", mode: "trusted" }, { idempotencyKey: "project-approval" });
	});

	it("sends the shown default once the user picks it from the approval menu", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].onSend).toBeTypeOf("function"));
		const shown = cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings;
		expect(shown?.approvalMode).toBe("bypass-permissions");
		act(() => cloudMocks.chatProps.mock.lastCall?.[0].onChooseSettings({ ...shown, approvalMode: "bypass-permissions" }, "approvalMode"));
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("go", [], "picked-default");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, {
			text: "go", mode: "trusted", approvalMode: "bypass-permissions",
		}, { idempotencyKey: "picked-default" });
		expect(JSON.parse(localStorage.getItem("cloud-chat-settings:org-1:session-1:claude-code") ?? "{}")).toMatchObject({ approvalMode: "bypass-permissions" });
	});

	it("sends the approval mode picked from the chat's own settings bar with the next turn", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].onSend).toBeTypeOf("function"));
		const props = cloudMocks.chatProps.mock.lastCall?.[0];
		expect(props.snapshot.settings?.approvalMode).toBe("bypass-permissions");
		// The bar as ChatWorkspace draws it for this chat: the unified one, with the agent picker.
		const user = userEvent.setup();
		render(
			<QueryClientProvider client={queryClient}>
				<TurnSettingsBar harness={props.snapshot.harness} models={props.models ?? []} settings={props.snapshot.settings}
					showApprovalMode={props.showApprovalMode} approvalModes={props.approvalModes} approvalModeLimits={props.approvalModeLimits}
					onChange={props.onChooseSettings} onRememberPermissions={props.onRememberPermissions} agentSwitch={props.agentSwitch} />
			</QueryClientProvider>,
		);
		await user.click(screen.getByRole("button", { name: "Approval policy for the next turn" }));
		await user.click(screen.getByRole("menuitemradio", { name: /Accept edits/ }));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings?.approvalMode).toBe("accept-edits"));
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("go", [], "picked-from-bar");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, {
			text: "go", mode: "trusted", approvalMode: "accept-edits",
		}, { idempotencyKey: "picked-from-bar" });
		expect(JSON.parse(localStorage.getItem("cloud-chat-settings:org-1:session-1:claude-code") ?? "{}")).toMatchObject({ approvalMode: "accept-edits" });
	});

	it("stops showing a pick the session's mode no longer allows", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const view = render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "codex", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].onSend).toBeTypeOf("function"));
		act(() => cloudMocks.chatProps.mock.lastCall?.[0].onChooseSettings({ approvalMode: "default" }, "approvalMode"));
		expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings?.approvalMode).toBe("default");
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "codex", cloud: { orgId: "org-1", permissionMode: "standard" } }} />
			</QueryClientProvider>,
		);
		const props = cloudMocks.chatProps.mock.lastCall?.[0];
		expect(props.approvalModes).not.toContain("default");
		expect(props.snapshot.settings?.approvalMode).toBe("auto");
		await props.onSend("go", [], "dropped-mode");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, {
			text: "go", mode: "standard",
		}, { idempotencyKey: "dropped-mode" });
	});

	it("ignores an approval mode an older build saved with the model catalog", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockResolvedValue({
			models: [{ id: "claude-sonnet", displayName: "Claude Sonnet", default: true, efforts: ["medium", "high"] }],
			model: "claude-sonnet", reasoningEffort: "medium",
		});
		cloudMocks.sendSessionMessage.mockResolvedValue({ event: {} });
		const key = "cloud-chat-settings:org-1:session-1:claude-code";
		localStorage.setItem(key, JSON.stringify({ model: "claude-sonnet", reasoningEffort: "medium", approvalMode: "default" }));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "trusted" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.listChatModels).toHaveBeenCalled());
		// The legacy value is never read as a pick: without approvalModeChosen it is ignored.
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].models.length).toBeGreaterThan(0));
		expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings?.approvalMode).toBe("bypass-permissions");
		await cloudMocks.chatProps.mock.lastCall?.[0].onSend("go", [], "legacy-default");
		expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, {
			text: "go", model: "claude-sonnet", reasoningEffort: "medium", mode: "trusted",
		}, { idempotencyKey: "legacy-default" });
	});

	it("keeps a picked model and effort when the worker's catalog is read again", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({
			models: [
				{ id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", default: true, efforts: ["low", "high"] },
				{ id: "gpt-6-luna", displayName: "GPT-6 Luna", default: false, efforts: ["medium", "high"] },
			],
			model: "gpt-6.1-sol",
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const codexSession = { ...session, provider: "codex" as const, cloud: { orgId: "org-1", permissionMode: "trusted" as const } };
		const view = render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={codexSession} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings?.model).toBe("gpt-6.1-sol"));
		act(() => cloudMocks.chatProps.mock.lastCall?.[0].onChooseSettings({ model: "gpt-6-luna", reasoningEffort: "high" }, "model"));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings).toMatchObject({ model: "gpt-6-luna", reasoningEffort: "high" }));
		// Leaving and coming back reads the catalog again; it still reports the worker's own model.
		view.unmount();
		const calls = cloudMocks.listChatModels.mock.calls.length;
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={codexSession} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.listChatModels.mock.calls.length).toBeGreaterThan(calls));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings).toMatchObject({ model: "gpt-6-luna", reasoningEffort: "high" });

		// The same model reported with an effort is not a change of model, so the pick stays everywhere.
		const report = (native: { model?: string; reasoningEffort?: string }) => {
			cloudMocks.listChatModels.mockResolvedValue({
				models: [
					{ id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", default: true, efforts: ["low", "high"] },
					{ id: "gpt-6-luna", displayName: "GPT-6 Luna", default: false, efforts: ["medium", "high"] },
					{ id: "gpt-6-terra", displayName: "GPT-6 Terra", default: false, efforts: ["low", "medium"] },
				],
				...native,
			});
			return act(async () => { await queryClient.refetchQueries({ queryKey: ["cloud-chat-models"] }); });
		};
		await report({ model: "gpt-6.1-sol", reasoningEffort: "high" });
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings).toMatchObject({ model: "gpt-6-luna", reasoningEffort: "high" });
		expect(JSON.parse(localStorage.getItem(`cloud-chat-settings:org-1:${session.id}:codex`) ?? "{}")).toMatchObject({ model: "gpt-6-luna", reasoningEffort: "high" });

		// A model changed in the terminal since the pick is the agent's new one, and applies.
		await report({ model: "gpt-6-terra", reasoningEffort: "medium" });
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.settings).toMatchObject({ model: "gpt-6-terra", reasoningEffort: "medium" }));
	});

	describe("a picked model and the agent's report", () => {
		const claudeModels = [
			{ id: "default", displayName: "Default (recommended)", description: "Sonnet 5.6 · Best for everyday tasks", default: true, efforts: ["medium", "high"] },
			{ id: "opus", displayName: "Opus", description: "Opus 5.6 · Most capable", default: false, efforts: ["medium", "high"] },
			{ id: "haiku", displayName: "Haiku", description: "Haiku 4.5 · Fastest", default: false },
			{ id: "claude-sonnet-5-6", displayName: "Claude Sonnet 5.6", default: false, efforts: ["medium", "high"] },
		];
		const claudeSession = { ...session, provider: "claude-code" as const, cloud: { orgId: "org-1", permissionMode: "trusted" as const } };
		const settingsKey = `cloud-chat-settings:org-1:${session.id}:claude-code`;
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		const shownModel = () => props().configOptions?.find((option: { id: string }) => option.id === "model")?.currentValue;
		const turnEvents = (model: string, end = "chat.turn_completed"): CloudCpClientEvent[] => [
			{ sessionId: session.id, sequence: 11, type: "chat.user_message", payload: { text: "go", turnId: "turn-1", model }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 12, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 13, type: end, payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
		];
		const open = (native: { model?: string; reasoningEffort?: string }, readEvents: (...args: any[]) => Promise<unknown> = async () => ({ events: [], hasMore: false, nextAfter: 0 })) => {
			cloudMocks.listChatEvents.mockReset().mockImplementation(readEvents);
			cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: claudeModels, ...native });
			cloudMocks.sendSessionMessage.mockReset().mockResolvedValue({ event: {} });
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
			render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={claudeSession} /></QueryClientProvider>);
			return {
				queryClient,
				report: async (next: { model?: string; reasoningEffort?: string }) => {
					cloudMocks.listChatModels.mockResolvedValue({ models: claudeModels, ...next });
					await act(async () => { await queryClient.refetchQueries({ queryKey: ["cloud-chat-models"] }); });
					await new Promise((resolve) => setTimeout(resolve, 50));
				},
				events: async (events: CloudCpClientEvent[]) => {
					cloudMocks.listChatEvents.mockResolvedValue({ events, hasMore: false, nextAfter: events.at(-1)?.sequence ?? 0 });
					await act(async () => { await queryClient.refetchQueries({ queryKey: ["cloud-chat-events"] }); });
				},
			};
		};

		it("keeps a pick made after a turn ran another picked model", async () => {
			const chat = open({ model: "claude-sonnet-5-6", reasoningEffort: "high" });
			await waitFor(() => expect(shownModel()).toBe("claude-sonnet-5-6"));
			act(() => props().onChooseConfigOption("model", { value: "opus" }));
			await chat.events(turnEvents("opus"));
			act(() => props().onChooseConfigOption("model", { value: "haiku" }));
			// The report catches up with the turn that ran before the pick, twice.
			await chat.report({ model: "claude-sonnet-5-6", reasoningEffort: "high" });
			await chat.report({ model: "opus", reasoningEffort: "high" });
			expect(shownModel()).toBe("haiku");
			expect(JSON.parse(localStorage.getItem(settingsKey) ?? "{}")).toMatchObject({ model: "haiku" });
			// /model in the terminal afterwards is a real change.
			await chat.report({ model: "claude-sonnet-5-6", reasoningEffort: "medium" });
			expect(shownModel()).toBe("claude-sonnet-5-6");
		});

		it("keeps a pick when the report first names the model the default already ran", async () => {
			const chat = open({ model: "default" });
			await waitFor(() => expect(shownModel()).toBe("default"));
			act(() => props().onChooseConfigOption("model", { value: "haiku" }));
			await chat.report({ model: "default" });
			await chat.report({ model: "claude-sonnet-5-6", reasoningEffort: "high" });
			expect(shownModel()).toBe("haiku");
		});

		it("keeps a pick when the agent reports no model and later names one", async () => {
			const chat = open({});
			await waitFor(() => expect(props().models.length).toBeGreaterThan(0));
			act(() => props().onChooseConfigOption("model", { value: "haiku" }));
			await chat.report({});
			await chat.report({ model: "claude-sonnet-5-6", reasoningEffort: "high" });
			expect(shownModel()).toBe("haiku");
		});

		it("keeps a pick when a report without a model comes between two naming the same one", async () => {
			const chat = open({ model: "opus", reasoningEffort: "high" });
			await waitFor(() => expect(shownModel()).toBe("opus"));
			act(() => props().onChooseConfigOption("model", { value: "haiku" }));
			await chat.report({ model: "opus", reasoningEffort: "high" });
			await chat.report({ reasoningEffort: "medium" });
			await chat.report({ model: "opus", reasoningEffort: "medium" });
			expect(shownModel()).toBe("haiku");
			await chat.report({ model: "claude-sonnet-5-6", reasoningEffort: "medium" });
			expect(shownModel()).toBe("claude-sonnet-5-6");
		});

		describe("when the first page of history starts after the last report", () => {
			const update = { sessionId: session.id, sequence: 50, type: "session.updated", payload: {}, createdAt: session.updatedAt } as CloudCpClientEvent;
			const reopen = (older: () => Promise<unknown>, recent: CloudCpClientEvent[] = [update]) => {
				localStorage.setItem(settingsKey, JSON.stringify({ model: "haiku" }));
				localStorage.setItem(`cloud-chat-native:org-1:${session.id}:claude-code`, JSON.stringify({ model: "claude-sonnet-5-6", reasoningEffort: "high", sequence: 10 }));
				open({ model: "opus", reasoningEffort: "high" }, async (_org: string, _session: string, query: { before?: number; after?: number }) => {
					if (query.after !== undefined) return { events: [], hasMore: false, nextAfter: query.after, hasOlder: false };
					if (query.before === 9007199254740991) return { events: recent, hasMore: false, nextAfter: 50, hasOlder: true, nextBefore: recent[0].sequence };
					return older();
				});
			};
			const saved = () => JSON.parse(localStorage.getItem(settingsKey) ?? "{}").model;
			const baseline = () => JSON.parse(localStorage.getItem(`cloud-chat-native:org-1:${session.id}:claude-code`) ?? "{}").model;

			it("keeps the pick once older pages show Chat ran that model", async () => {
				reopen(async () => ({ events: turnEvents("opus"), hasMore: false, nextAfter: 13, hasOlder: true, nextBefore: 11 }));
				await waitFor(() => expect(baseline()).toBe("opus"));
				expect(shownModel()).toBe("haiku");
				expect(saved()).toBe("haiku");
			});

			it("keeps the pick when a turn that ended after the report was sent before it", async () => {
				const [message, started, ended] = turnEvents("opus");
				reopen(async () => ({ events: [{ ...message, sequence: 5 }], hasMore: false, nextAfter: 5, hasOlder: true, nextBefore: 5 }), [{ ...started, sequence: 11 }, ended, update]);
				await waitFor(() => expect(baseline()).toBe("opus"));
				expect(shownModel()).toBe("haiku");
				expect(saved()).toBe("haiku");
			});

			it("follows a model Chat never ran once older pages show it", async () => {
				reopen(async () => ({ events: turnEvents("haiku"), hasMore: false, nextAfter: 13, hasOlder: true, nextBefore: 11 }));
				await waitFor(() => expect(shownModel()).toBe("opus"));
			});

			it("keeps the pick, and stops asking, when older pages can't be read", async () => {
				const older = vi.fn(async () => { throw new Error("offline"); });
				reopen(older);
				await waitFor(() => expect(older).toHaveBeenCalled());
				await new Promise((resolve) => setTimeout(resolve, 500));
				// The recent half hour, the chat's own read back, and the reads to explain the report.
				expect(older.mock.calls.length).toBeLessThanOrEqual(11);
				expect(shownModel()).toBe("haiku");
				expect(saved()).toBe("haiku");
				expect(baseline()).toBe("claude-sonnet-5-6");
			});
		});

		it("shows a pick the list offers without naming it, not the default", async () => {
			localStorage.setItem(settingsKey, JSON.stringify({ model: "opusplan" }));
			open({ model: "claude-sonnet-5-6", reasoningEffort: "high" });
			await waitFor(() => expect(shownModel()).toBe("opusplan"));
			expect(props().commandError).toBeUndefined();
			expect(props().configOptions.find((option: { id: string }) => option.id === "model").choices).toContainEqual({ value: "opusplan", name: "opusplan" });
		});

		it("lists the agent's own model once when the account's list calls it unavailable", async () => {
			localStorage.setItem(settingsKey, JSON.stringify({ model: "fable" }));
			const { queryClient } = open({ model: "fable" });
			await act(async () => {
				queryClient.setQueryData(["cloud-agent-models", cloudSetup.baseUrl, "user-1", "org-1", "claude-code", "claude-code", session.updatedAt], {
					source: "worker", models: claudeModels, unavailableModels: [{ id: "fable", displayName: "Fable" }],
				});
			});
			await waitFor(() => expect(props().models.map((model: { id: string }) => model.id)).toContain("fable"));
			await waitFor(() => expect(props().models.find((model: { id: string }) => model.id === "fable").unavailableReason).toBeTruthy());
			expect(props().models.filter((model: { id: string }) => model.id === "fable")).toHaveLength(1);
		});

		it("follows /model in the terminal back to the model reported before Chat ran another", async () => {
			localStorage.setItem(settingsKey, JSON.stringify({ model: "opus", reasoningEffort: "high" }));
			localStorage.setItem(`cloud-chat-native:org-1:${session.id}:claude-code`, JSON.stringify({ model: "claude-sonnet-5-6", reasoningEffort: "medium", sequence: 10 }));
			recordCloudTerminalSelection("org-1", session.id, "claude-code");
			open({ model: "claude-sonnet-5-6", reasoningEffort: "medium" });
			await waitFor(() => expect(shownModel()).toBe("claude-sonnet-5-6"));
		});

		it("shows a full model id the list offers through an alias as that model", async () => {
			localStorage.setItem(settingsKey, JSON.stringify({ model: "claude-opus-5-6", reasoningEffort: "high" }));
			open({ model: "claude-sonnet-5-6", reasoningEffort: "high" });
			await waitFor(() => expect(shownModel()).toBe("opus"));
			expect(props().commandError).toBeUndefined();
			await props().onSend("go", [], "alias-pick");
			expect(cloudMocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, expect.objectContaining({ model: "claude-opus-5-6", reasoningEffort: "high" }), { idempotencyKey: "alias-pick" });
		});
	});

	it("surfaces send errors and sends cancellation to the active turn", async () => {
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({
			events: [
				{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Run", turnId: "turn-1" }, createdAt: session.updatedAt },
				{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
			],
			hasMore: false,
			nextAfter: 2,
		});
		cloudMocks.sendSessionMessage.mockReset().mockRejectedValue(new Error("send failed"));
		cloudMocks.cancelTurn.mockReset().mockRejectedValue(new Error("cancel failed"));
		cloudMocks.chatProps.mockClear();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].onInterrupt).toBeTypeOf("function"));
		const props = cloudMocks.chatProps.mock.lastCall?.[0];
		expect(props.onSteer).toBeUndefined();
		await expect(props.onSend("hello", [], "message-1")).rejects.toThrow("send failed");
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBe("send failed"));
		cloudMocks.chatProps.mock.lastCall?.[0].onInterrupt();
		await waitFor(() => expect(cloudMocks.cancelTurn).toHaveBeenCalledWith("org-1", session.id, "turn-1"));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBe("cancel failed"));
	});

	// The turn ended on the control plane before the chat read its end: a Stop,
	// steer or answer that lost the race is answered TURN_FINISHED (409).
	describe("a turn that ended before the chat heard", () => {
		const turnFinished = () => new CloudCpError("The turn is already finished.", { status: 409, code: "TURN_FINISHED", requestId: "req-1" });
		const running: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Run", turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 3, type: "chat.turn_capabilities", payload: { turnId: "turn-1", steering: true }, createdAt: session.updatedAt },
		];
		const mount = async (events = running) => {
			cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events, hasMore: false, nextAfter: events.length });
			cloudMocks.chatProps.mockClear();
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
			render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].onInterrupt).toBeTypeOf("function"));
		};
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		const runningTurn = () => props().snapshot.turns.find((turn: { state: string }) => turn.state === "running");

		it("takes a Stop answered TURN_FINISHED as stopped: no error, and the turn reads ended", async () => {
			await mount();
			cloudMocks.cancelTurn.mockReset().mockRejectedValue(turnFinished());
			const reads = cloudMocks.listChatEvents.mock.calls.length;
			act(() => props().onInterrupt());
			await waitFor(() => expect(cloudMocks.cancelTurn).toHaveBeenCalledWith("org-1", session.id, "turn-1"));
			await waitFor(() => expect(props().onInterrupt).toBeUndefined());
			expect(runningTurn()).toBeUndefined();
			expect(props().commandError).toBeUndefined();
			expect(cloudMocks.listChatEvents.mock.calls.length).toBeGreaterThan(reads);
		});

		it("keeps text guidance on the running turn when the next model is unavailable", async () => {
			cloudSetup.features = ["queued-steer", "queued-steer-attachments"];
			localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:codex`, JSON.stringify({ model: "unavailable" }));
			cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [{ id: "gpt-5", displayName: "GPT-5" }] });
			cloudMocks.steerTurn.mockReset().mockResolvedValue({ event: { sequence: 4 } });
			cloudMocks.sendSessionMessage.mockClear();
			await mount();
			await waitFor(() => expect(props().commandError).toContain("unavailable"));
			expect(props().nextMessageBlockedReason).toBeUndefined();
			await act(async () => { await props().onSteer("Check tests", undefined, "guide"); });
			expect(cloudMocks.steerTurn).toHaveBeenCalledWith("org-1", session.id, "turn-1", { text: "Check tests" }, { idempotencyKey: "guide" });
			await expect(props().onSend("Next")).rejects.toThrow("unavailable");
			const file = cloudAttachmentReference({ id: "file-1", fileName: "shot.png" });
			await expect(props().onSteer(`look\n\nAttached files (read these files in the workspace):\n- ${file}`, undefined, "guide-file")).resolves.toMatchObject({ status: "not-accepted" });
			expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
		});

		it("lets a Stop be pressed again when the turn keeps running after it, and drops a repeat before that", async () => {
			await mount();
			cloudMocks.cancelTurn.mockReset().mockResolvedValue({});
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				await act(async () => { props().onInterrupt(); });
				expect(props().stoppingTurn).toBe(true);
				await act(async () => { props().onInterrupt(); });
				expect(cloudMocks.cancelTurn).toHaveBeenCalledOnce();
				act(() => { vi.advanceTimersByTime(10_000); });
				expect(props().stoppingTurn).toBe(false);
				await act(async () => { props().onInterrupt(); });
				expect(cloudMocks.cancelTurn).toHaveBeenCalledTimes(2);
			} finally {
				vi.useRealTimers();
			}
		});

		it("drops a failed Stop's error once its turn is no longer running", async () => {
			await mount();
			cloudMocks.cancelTurn.mockReset().mockRejectedValue(new CloudCpError("Could not stop.", { status: 500, code: "INTERNAL", requestId: "req-1" }));
			cloudMocks.steerTurn.mockReset().mockRejectedValue(turnFinished());
			act(() => props().onInterrupt());
			await waitFor(() => expect(props().commandError).toBeTruthy());
			expect(props().stoppingTurn).toBe(false);
			await act(async () => { await props().onSteer("also update the docs", undefined, "steer-1"); });
			await waitFor(() => expect(runningTurn()).toBeUndefined());
			expect(props().commandError).toBeUndefined();
		});

		it("hands a steer answered TURN_FINISHED back to be sent as a new message, and the turn reads ended", async () => {
			await mount();
			await waitFor(() => expect(props().onSteer).toBeTypeOf("function"));
			cloudMocks.steerTurn.mockReset().mockRejectedValue(turnFinished());
			let outcome: unknown;
			await act(async () => { outcome = await props().onSteer("also update the docs", undefined, "steer-1"); });
			expect(outcome).toEqual({ status: "not-accepted", reason: "chat.draft.steerTurnEnded", code: "TURN_FINISHED" });
			await waitFor(() => expect(runningTurn()).toBeUndefined());
			expect(props().commandError).toBeUndefined();
		});

		it("says calmly that a question's turn ended when its answer comes too late", async () => {
			await mount([...running, { sessionId: session.id, sequence: 4, type: "chat.input_requested", payload: { turnId: "turn-1", requestId: "input-1", attempt: 1, mode: "form", message: "Pick one", schema: { type: "object", properties: {} } }, createdAt: session.updatedAt }]);
			cloudMocks.resolveChatInput.mockReset().mockRejectedValue(turnFinished());
			await expect(props().onResolveInput("input-1", "accept", {})).rejects.toThrow("The agent stopped waiting for this answer because its turn ended.");
		});

		it("keeps a turn ended once its own end arrives, and running again when a later attempt starts it", () => {
			const at = (sequence: number, type: string) => ({ sessionId: session.id, sequence, type, payload: { turnId: "turn-1" }, createdAt: session.updatedAt });
			const ended = { "turn-1": 3 };
			const state = (events: CloudCpClientEvent[]) => toSnapshot(session, withEndedTurns(events, ended)).turns.find((turn) => turn.id === "turn-1")?.state;
			// Ended, its outcome still to be read: not shown as completed (no failure or Retry would show).
			expect(state(running)).toBe("recovered");
			expect(state([...running, at(4, "chat.turn_aborted")])).toBe("failed");
			expect(state([...running, at(4, "chat.turn_aborted"), at(5, "chat.turn_started")])).toBe("running");
			expect(withEndedTurns(running, {})).toBe(running);
		});

		it("retires a marker once the turn's real end or a later start is read, so a page that starts inside a re-run keeps it running", () => {
			const at = (sequence: number, type: string) => ({ sessionId: session.id, sequence, type, payload: { turnId: "turn-1" }, createdAt: session.updatedAt });
			const markers = { "turn-1": { at: 3 } };
			expect(retireEndedTurns(running, markers)).toBe(markers);
			const restarted = retireEndedTurns([...running, at(5, "chat.turn_started")], markers);
			expect(restarted).toEqual({ "turn-1": { at: 3, retired: true, retiredAt: 5 } });
			expect(retireEndedTurns([...running, at(4, "chat.turn_completed")], markers)).toEqual({ "turn-1": { at: 3, retired: true, retiredAt: 4 } });
			// A later read starts inside the re-run: no start on the page, only its output.
			const insideRerun = [at(6, "chat.assistant_delta")];
			expect(toSnapshot(session, withEndedTurns(insideRerun, activeEndedTurns(restarted)), undefined, { partial: true }).turns[0]?.state).toBe("running");
			expect(toSnapshot(session, withEndedTurns(insideRerun, activeEndedTurns(markers)), undefined, { partial: true }).turns[0]?.state).toBe("recovered");
		});

		it("keeps a marker retired by a restart when a refusal sent before that restart arrives late", () => {
			const retired = { "turn-1": { at: 10, retired: true, retiredAt: 20 } };
			expect(markEndedTurn(retired, "turn-1", 15)).toBe(retired);
			expect(markEndedTurn(retired, "turn-1", 25)).toEqual({ "turn-1": { at: 25 } });
			const active = { "turn-1": { at: 20 } };
			expect(markEndedTurn(active, "turn-1", 10)).toBe(active);
		});
	});

	// Stop cancels a turn; cancelling one the control plane still has queued ends
	// it as deleted, so the message a parked session's failure card promised to
	// send on retry was gone. A message no worker has taken is never stoppable,
	// and a session no worker is coming for keeps it queued.
	describe("a message no worker has taken", () => {
		const queuedOnly: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Continue", turnId: "turn-q" }, createdAt: session.updatedAt },
		];
		const parked = { ...session, runtimeConnected: false, cloud: { orgId: "org-1", desiredState: "running", observedState: "terminated", runtimeState: "terminated", startupError: { code: "worker_never_started", message: "The worker never started.", at: session.updatedAt } } } satisfies WorkspaceSession;
		const starting = { ...session, runtimeConnected: false, cloud: { orgId: "org-1", desiredState: "running", observedState: "bootstrapping" } } satisfies WorkspaceSession;

		it("stays queued while no worker is coming for it", () => {
			expect(toSnapshot(parked, queuedOnly).turns).toEqual([expect.objectContaining({ id: "turn-q", state: "queued" })]);
			expect(toSnapshot({ ...parked, cloud: { orgId: "org-1", desiredState: "paused", observedState: "stopped" } }, queuedOnly).turns[0].state).toBe("queued");
			expect(toSnapshot({ ...parked, cloud: { orgId: "org-1" } }, queuedOnly).turns[0].state).toBe("queued");
			// Archived, even with a worker still reported connected on a running sandbox.
			expect(toSnapshot({ ...session, isTerminated: true, runtimeConnected: true, cloud: { orgId: "org-1", desiredState: "running", observedState: "running" } }, queuedOnly).turns[0].state).toBe("queued");
		});

		it("reads as the request being worked on while the session starts, but cannot be stopped", async () => {
			expect(toSnapshot(starting, queuedOnly).turns).toEqual([expect.objectContaining({ id: "turn-q", state: "running", unclaimed: true })]);
			cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: queuedOnly, hasMore: false, nextAfter: 1 });
			cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
			cloudMocks.cancelTurn.mockReset();
			cloudMocks.chatProps.mockClear();
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
			render(
				<QueryClientProvider client={queryClient}>
					<CloudSessionChatSurface session={starting} />
				</QueryClientProvider>,
			);
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.turns[0]).toMatchObject({ id: "turn-q", state: "running", unclaimed: true }));
			const props = cloudMocks.chatProps.mock.lastCall?.[0];
			expect(props.onInterrupt).toBeUndefined();
			expect(props.onSteer).toBeUndefined();
			expect(cloudMocks.cancelTurn).not.toHaveBeenCalled();
		});
	});

	it.each([
		[409, "WORKER_STARTING", "The session is still starting. Try again shortly."],
		[429, "WEEKLY_LIMIT_REACHED", "Your weekly limit is reached."],
		[409, "NEW_CODE", "This action is not available yet."],
	])("shows the real send refusal for %s %s in the composer", async (status, code, message) => {
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.sendSessionMessage.mockReset().mockRejectedValue(new CloudCpError(message as string, { status: status as number, code: code as string }));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].onSend).toBeTypeOf("function"));
		await act(async () => {
			await expect(cloudMocks.chatProps.mock.lastCall?.[0].onSend("hello", [], "message-1")).rejects.toThrow(message as string);
		});
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].commandError).toBe(message));
	});

	it("appends only newer events without duplicating replayed pages", () => {
		const event = (sequence: number): CloudCpClientEvent => ({
			sessionId: session.id,
			sequence,
			type: "chat.assistant_delta",
			payload: { text: String(sequence) },
			createdAt: session.updatedAt,
		});
		const existing = [event(1), event(500)];
		const merged = appendCloudEvents(existing, [event(500), event(501)]);
		expect(merged.map((item) => item.sequence)).toEqual([1, 500, 501]);
		expect(merged.at(-1)?.sequence).toBe(501);
	});

	it("reads the worker's subagent rows as local Chat's: a launch, its steps, its words and its report", () => {
		const activity = (sequence: number, value: Record<string, unknown>): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.activity", createdAt: session.updatedAt,
			payload: { turnId: "turn-1", attempt: 1, activity: value },
		});
		const parent = { parentProviderItemId: "agent-1" };
		const snapshot = toSnapshot(session, [
			{ sessionId: session.id, sequence: 1, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
			activity(2, { id: "agent-1", kind: "reasoning", status: "running", summary: "Find the bug", detail: { providerToolName: "Agent", input: { description: "Find the bug", subagent_type: "Explore" } } }),
			activity(3, { id: "acp-subagent-1", kind: "mcp_tool", status: "running", summary: "Subagent response", detail: { ...parent, nestedAgent: true, textDelta: "Reading " } }),
			activity(4, { id: "acp-subagent-1", kind: "mcp_tool", status: "running", summary: "Subagent response", detail: { ...parent, nestedAgent: true, textDelta: "the parser." } }),
			activity(5, { id: "acp-subagent-1", kind: "mcp_tool", status: "completed", summary: "Subagent response", detail: { ...parent, nestedAgent: true } }),
			activity(6, { id: "grep-1", kind: "command", status: "completed", summary: "grep parse", detail: { ...parent, command: "grep parse" } }),
			activity(7, { id: "agent-1", kind: "reasoning", status: "completed", summary: "Find the bug", detail: { providerToolName: "Agent", input: { description: "Find the bug", subagent_type: "Explore" }, output: "It is in parse.go." } }),
		]);
		const { items, steps } = partitionSubagentSteps(snapshot.items);
		const launch = items.find(isSubagentLaunch);
		expect(launch).toBeDefined();
		const agent = readSubagent(launch!, steps.get(launch!.id) ?? [], true);
		expect(agent).toMatchObject({ title: "Find the bug", agentType: "Explore", state: "done", report: "It is in parse.go." });
		expect(agent.steps.map((step) => step.detail?.text ?? step.detail?.command)).toEqual(["Reading the parser.", "grep parse"]);
		expect(items.some((item) => item.kind === "message")).toBe(false);
	});

	it("reads a Codex subagent from its spawn and hand-back, and a stopped one as stopped", () => {
		const activity = (sequence: number, value: Record<string, unknown>): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.activity", createdAt: session.updatedAt,
			payload: { turnId: "turn-1", attempt: 1, activity: value },
		});
		const spawn = (id: string) => ({ id, kind: "mcp_tool", status: "completed", summary: "Check the build", detail: { providerToolName: "spawnAgent", background: true, input: { prompt: "Check the build" } } });
		const handback = (id: string, parent: string, status: string) => ({ id, kind: "mcp_tool", status, summary: "SubagentHandback", detail: { providerToolName: "SubagentHandback", parentProviderItemId: parent, input: { message: "Build passes." } } });
		const snapshot = toSnapshot(session, [
			{ sessionId: session.id, sequence: 1, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
			activity(2, spawn("spawn-1")),
			activity(3, { id: "cmd-1", kind: "command", status: "completed", summary: "make", detail: { command: "make", parentProviderItemId: "spawn-1" } }),
			activity(4, handback("report-1", "spawn-1", "completed")),
			activity(5, spawn("spawn-2")),
			activity(6, handback("report-2", "spawn-2", "cancelled")),
		]);
		const { items, steps } = partitionSubagentSteps(snapshot.items);
		const [done, stopped] = items.filter(isSubagentLaunch).map((launch) => readSubagent(launch, steps.get(launch.id) ?? [], true));
		expect(done).toMatchObject({ title: "Check the build", state: "done", report: "Build passes." });
		expect(done!.steps.map((step) => step.id)).toEqual(["cloud-activity-turn-1:cmd-1"]);
		expect(stopped!.state).toBe("stopped");
	});

	it("gives the chat the inspector's Subagents tab and reports whether it has any", async () => {
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, hasOlder: false, nextAfter: 0 });
		const container = document.createElement("div");
		const reveal = vi.fn();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }}
			subagentContainer={container} onRevealSubagents={reveal} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].subagentPanel).toMatchObject({ container, reveal }));
		cloudMocks.chatProps.mock.lastCall?.[0].subagentPanel.onAvailableChange(true);
		expect(useUiStore.getState().inspectorSessions[session.id]?.subagentsAvailable).toBe(true);
	});

	it("shows a plan-paused session's strip, with its reset and Stop auto-resume, over an earlier refusal's notice", async () => {
		const activity = (sequence: number, id: string, status: string, detail: Record<string, unknown>): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.activity", createdAt: session.updatedAt,
			payload: { turnId: "turn-1", activity: { id, kind: "command", status, detail } },
		});
		const page = (...events: CloudCpClientEvent[]) => ({ events, hasMore: false, hasOlder: false, nextAfter: events.at(-1)?.sequence ?? 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.listChatEvents.mockReset()
			.mockResolvedValueOnce(page(activity(1, "spawn", "running", { outputDelta: "ao: WORKER_" })))
			.mockResolvedValueOnce(page(activity(2, "spawn", "failed", { outputDelta: "SLOTS_FULL: All your plan's running sessions are in use." })))
			.mockResolvedValue(page());
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = ["cloud-chat-events", "org-1", session.id];
		const view = (cloud: Partial<NonNullable<WorkspaceSession["cloud"]>>) => (
			<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1", ...cloud } as WorkspaceSession["cloud"] }} /></QueryClientProvider>
		);
		const { rerender } = render(view({}));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items).toHaveLength(1));
		await act(() => queryClient.refetchQueries({ queryKey: key }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Some sessions didn't start");

		rerender(view({ desiredState: "paused", pausedReason: "window_limit", pausedResetsAt: new Date(Date.now() + 3_600_000).toISOString(), pausedAutoResume: true }));
		const band = await screen.findByTestId("nudge-composer-band");
		expect(band).toHaveTextContent("Cloud agents are paused until");
		expect(screen.getByRole("button", { name: "Stop auto-resume" })).toBeInTheDocument();
		expect(screen.queryByText(/Some sessions didn't start/)).toBeNull();
	});

	it("takes no message for a bot the plan holds paused, so none is queued or steered", async () => {
		cloudSetup.features = ["turn-continue"];
		const at = (sequence: number, type: string, payload: Record<string, unknown>) =>
			({ sessionId: session.id, sequence, type, payload, createdAt: `2026-12-09T09:0${sequence}:00Z` });
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [
			at(1, "chat.user_message", { text: "fix the test", turnId: "turn-run" }),
			at(2, "chat.turn_started", { turnId: "turn-run", attempt: 1 }),
			at(3, "chat.turn_interrupted", { turnId: "turn-run", attempt: 1 }),
		], hasMore: false, nextAfter: 3, hasOlder: false, nextBefore: 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const paused = { orgId: "org-1", desiredState: "paused", pausedReason: "window_limit", pausedResetsAt: new Date(Date.now() + 3_600_000).toISOString(), pausedAutoResume: true } as WorkspaceSession["cloud"];
		const view = (bot: boolean, cloud: WorkspaceSession["cloud"]) => (
			<QueryClientProvider client={queryClient}>
				<SendsDirectly.Provider value={bot}><CloudSessionChatSurface session={{ ...session, cloud }} /></SendsDirectly.Provider>
			</QueryClientProvider>
		);
		const { rerender } = render(view(true, paused));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.continueTurnId).toBe("turn-run"));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].sendBlockedReason).toBe("Your plan's limit is reached. Free up a session or upgrade, then send."));
		expect(cloudMocks.chatProps.mock.lastCall?.[0].onContinueTurn).toBeUndefined();
		rerender(view(false, paused));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].sendBlockedReason).toBeUndefined());
		expect(cloudMocks.chatProps.mock.lastCall?.[0].onContinueTurn).toBeTypeOf("function");
		rerender(view(true, { orgId: "org-1" } as WorkspaceSession["cloud"]));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].sendBlockedReason).toBeUndefined());
	});

	it("explains a plan refusal in the chat only for a tool that fails with one while the chat is open", async () => {
		const activity = (sequence: number, id: string, status: string, detail: Record<string, unknown>): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.activity", createdAt: session.updatedAt,
			payload: { turnId: "turn-1", activity: { id, kind: "command", status, detail } },
		});
		const refusal = "ao: WORKER_SLOTS_FULL: All your plan's running sessions are in use.";
		const page = (...events: CloudCpClientEvent[]) => ({ events, hasMore: false, hasOlder: false, nextAfter: events.at(-1)?.sequence ?? 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.listChatEvents.mockReset()
			// History: an old refusal must not prompt.
			.mockResolvedValueOnce(page(activity(1, "old", "failed", { output: refusal })))
			// A successful grep that prints the code is not a refusal.
			.mockResolvedValueOnce(page(activity(2, "grep", "completed", { output: "WORKER_SLOTS_FULL" })))
			// A refusal streamed in two chunks across polls, then failed.
			.mockResolvedValueOnce(page(activity(3, "spawn", "running", { outputDelta: "ao: WORKER_" })))
			.mockResolvedValueOnce(page(activity(4, "spawn", "failed", { outputDelta: "SLOTS_FULL: All your plan's running sessions are in use." })))
			.mockResolvedValue(page());
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = ["cloud-chat-events", "org-1", session.id];
		const view = (id: string) => <QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, id, cloud: { orgId: "org-1" } }} /></QueryClientProvider>;
		const { rerender } = render(view(session.id));
		// Each poll's events have reached the rendered chat before the next one.
		const shown = (count: number) => waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items).toHaveLength(count));
		await shown(1);
		await act(() => queryClient.refetchQueries({ queryKey: key }));
		await shown(2);
		await act(() => queryClient.refetchQueries({ queryKey: key }));
		await shown(3);
		expect(screen.queryByRole("alert")).toBeNull();
		await act(() => queryClient.refetchQueries({ queryKey: key }));
		const notice = await screen.findByRole("alert");
		expect(notice.textContent).toContain("Some sessions didn't start because your Starter plan allows 15 running at once and all are in use.");
		expect(notice.textContent).toContain("Stop a session or upgrade to run more.");
		expect(reportPlanRefusal).toHaveBeenCalledExactlyOnceWith("WORKER_SLOTS_FULL", false, "chat");
		const originalOpenGlobalSettings = useUiStore.getState().openGlobalSettings;
		const openGlobalSettings = vi.fn();
		useUiStore.setState({ openGlobalSettings });
		fireEvent.click(screen.getByRole("button", { name: "Upgrade plan" }));
		expect(openGlobalSettings).toHaveBeenCalledWith("billing");
		expect(reportPlanRefusal).toHaveBeenCalledTimes(1);
		// BillingSection records the visit when Settings mounts.
		expect(reportUpgradeViewed).not.toHaveBeenCalled();
		useUiStore.setState({ openGlobalSettings: originalOpenGlobalSettings });
		// A member cannot buy a plan, so the notice sends them to an admin instead.
		billing.offering = { selfServeBilling: true, canManageBilling: false };
		rerender(view(session.id));
		expect(screen.queryByRole("button", { name: "Upgrade plan" })).toBeNull();
		expect(screen.getByRole("alert").textContent).toContain("Stop a session or ask your organization's admin to upgrade.");
		// A guest's shared session runs on its owner's plan: not the guest org's plan, and no link to its billing.
		billing.offering = { selfServeBilling: true, canManageBilling: true };
		rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1", shared: true } }} /></QueryClientProvider>);
		expect(screen.queryByRole("button", { name: "Upgrade plan" })).toBeNull();
		expect(screen.getByRole("alert").textContent).not.toContain("Starter");
		expect(screen.getByRole("alert").textContent).toContain("Some sessions didn't start because the project owner's plan has no free running sessions.");
		expect(screen.getByRole("alert").textContent).not.toContain("your plan");
		rerender(view(session.id));
		// The same surface shows another chat and comes back: the old notice stays gone.
		rerender(view("session-2"));
		await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
		rerender(view(session.id));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items).toHaveLength(3));
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it.each([
		{ plan: "starter", limit: 15, expected: "your Starter plan allows 15 running at once" },
		{ plan: "pro", limit: 40, expected: "your Pro plan allows 40 running at once" },
		{ plan: "pro", limit: 0, expected: "all running sessions on your Pro plan are in use" },
		{ plan: "pro", limit: undefined, expected: "all running sessions on your Pro plan are in use" },
	])("uses the billing limit for $plan ($limit), with a no-number fallback", async ({ plan, limit, expected }) => {
		billing.plan = plan;
		billing.limit = limit;
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.listChatEvents.mockReset()
			.mockResolvedValueOnce({ events: [], hasMore: false, hasOlder: false, nextAfter: 0 })
			.mockResolvedValue({ events: [{
				sessionId: session.id, sequence: 1, type: "chat.activity", createdAt: session.updatedAt,
				payload: { turnId: "turn-1", activity: { id: "spawn", kind: "command", status: "failed", detail: { output: "ao: WORKER_SLOTS_FULL: Limit reached" } } },
			}], hasMore: false, hasOlder: false, nextAfter: 1 });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = ["cloud-chat-events", "org-1", session.id];
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(queryClient.getQueryState(key)?.status).toBe("success"));
		await act(() => queryClient.refetchQueries({ queryKey: key }));
		const notice = await screen.findByRole("alert");
		expect(notice.textContent).toContain(expected);
		if (limit === 40) expect(notice.textContent).not.toContain("15");
		if (limit === undefined) expect(notice.textContent).not.toContain("allows");
	});


	it("reports each refused activity in a batch once, including repeated updates", async () => {
		const failed = (sequence: number, id = `spawn-${sequence}`): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.activity", createdAt: session.updatedAt,
			payload: { turnId: "turn-1", activity: { id, kind: "command", status: "failed", detail: { output: "ao: WORKER_SLOTS_FULL: Limit reached" } } },
		});
		const page = (...events: CloudCpClientEvent[]) => ({ events, hasMore: false, hasOlder: false, nextAfter: events.at(-1)?.sequence ?? 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.listChatEvents.mockReset()
			.mockResolvedValueOnce(page())
			.mockResolvedValueOnce(page(failed(1), failed(2), failed(3)))
			.mockResolvedValue(page(failed(4, "spawn-1")));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = ["cloud-chat-events", "org-1", session.id];
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(queryClient.getQueryState(key)?.fetchStatus).toBe("idle"));
		await act(() => queryClient.refetchQueries({ queryKey: key }));
		await screen.findByRole("alert");
		expect(reportPlanRefusal).toHaveBeenCalledTimes(3);
		await act(() => queryClient.refetchQueries({ queryKey: key }));
		expect(reportPlanRefusal).toHaveBeenCalledTimes(3);
	});

	it.each(["completed", "failed"])("shows CLI plan refusals from a %s command once per activity", async (status) => {
		const refusal = "ao: WORKER_SLOTS_FULL: All your plan's running sessions are in use. Pause or archive one, or upgrade your plan.";
		// The real 20-spawn shell loop exited 0 after seven starts and thirteen refusals.
		const output = status === "completed" ? [
			...Array.from({ length: 7 }, (_, i) => `task-${i} => spawned worker-${i} (working)`),
			`browserruntime => ${refusal}`,
			...Array.from({ length: 12 }, (_, i) => `task-${i + 7} => ${refusal}`),
		].join("\n") : refusal;
		const event = (sequence: number, id = "spawn"): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.activity", createdAt: session.updatedAt,
			payload: { turnId: "turn-1", activity: { id, kind: "command", status, detail: {
				command: "ao spawn --name worker --prompt task", output, exitCode: status === "completed" ? 0 : 1,
				protocol: "acp", toolKind: "execute", toolName: "Bash", outputSource: "aggregate",
			} } },
		});
		const page = (...events: CloudCpClientEvent[]) => ({ events, hasMore: false, hasOlder: false, nextAfter: events.at(-1)?.sequence ?? 0 });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.listChatEvents.mockReset()
			.mockResolvedValueOnce(page(event(1, "old-spawn")))
			.mockResolvedValueOnce(page(event(2)))
			.mockResolvedValue(page(event(3)));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = ["cloud-chat-events", "org-1", session.id];
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(queryClient.getQueryState(key)?.status).toBe("success"));
		expect(screen.queryByRole("alert")).toBeNull();
		await act(() => queryClient.refetchQueries({ queryKey: key }));
		expect((await screen.findByRole("alert")).textContent).toContain("Plan limit reached");
		expect(reportPlanRefusal).toHaveBeenCalledExactlyOnceWith("WORKER_SLOTS_FULL", false, "chat");
		await act(() => queryClient.refetchQueries({ queryKey: key }));
		expect(reportPlanRefusal).toHaveBeenCalledTimes(1);
	});

	it.each(["running", "completed", "failed"] as const)("reads CLI plan refusals in %s command output", (status) => {
		const output = "  backend/internal/service => ao: WORKER_SLOTS_FULL: All your plan's running sessions are in use.";
		expect(planRefusalCode({ kind: "activity", id: "spawn", sequence: 1, revision: 1, createdAt: session.updatedAt, summary: "Start worker", activityKind: "command", status, detail: { output } })).toBe("WORKER_SLOTS_FULL");
	});

	it.each([
		"src/x.ts:12: ao: WORKER_SLOTS_FULL: All sessions are in use.",
		"src/x.ts:12- ao: WORKER_SLOTS_FULL: All sessions are in use.",
		"src/x.ts:ao: WORKER_SLOTS_FULL: All sessions are in use.",
		"FAIL worker.test.ts > ao: WORKER_SLOTS_FULL: All sessions are in use.",
		"× worker.test.ts > ao: WORKER_SLOTS_FULL: All sessions are in use.",
		"● worker > ao: WORKER_SLOTS_FULL: All sessions are in use.",
		'const output = "[3/20] ao: WORKER_SLOTS_FULL: All sessions are in use.";',
		'"browserruntime => ao: WORKER_SLOTS_FULL: All sessions are in use."',
		"`browserruntime => ao: WORKER_SLOTS_FULL: All sessions are in use.`",
		"+ ao: WORKER_SLOTS_FULL: All sessions are in use.",
		"- browserruntime => ao: WORKER_SLOTS_FULL: All sessions are in use.",
		"E  - ao: WORKER_SLOTS_FULL: All sessions are in use.",
		"WORKER_SLOTS_FULL: All sessions are in use.",
		"ao: WORKER_SLOTS_FULL:",
	])("ignores search hits, test output and incomplete CLI refusals: %s", (output) => {
		expect(planRefusalCode({ kind: "activity", id: "grep", sequence: 1, revision: 1, createdAt: session.updatedAt, summary: "Search output", activityKind: "command", status: "failed", detail: { output } })).toBeUndefined();
	});


	it("ignores a failed command's Vitest assertion diff", () => {
		const output = `FAIL src/renderer/lib/cloud-telemetry.test.ts > reports a refusal
AssertionError: expected refusal telemetry to match
  {
    "code": "WORKER_SLOTS_FULL",
-   "shown": false,
+   "shown": true,
  }`;
		expect(planRefusalCode({ kind: "activity", id: "vitest", sequence: 1, revision: 1, createdAt: session.updatedAt, summary: "Run tests", activityKind: "command", status: "failed", detail: { command: "npx vitest run src/renderer/lib/cloud-telemetry.test.ts", output, exitCode: 1 } })).toBeUndefined();
	});

	it("does not attribute a shared owner's refusal to the viewer's organization", async () => {
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.listChatEvents.mockReset()
			.mockResolvedValueOnce({ events: [], hasMore: false, hasOlder: false, nextAfter: 0 })
			.mockResolvedValue({ events: [{
				sessionId: session.id, sequence: 1, type: "chat.activity", createdAt: session.updatedAt,
				payload: { turnId: "turn-1", activity: { id: "spawn", kind: "command", status: "failed", detail: { output: "ao: WORKER_SLOTS_FULL: Limit reached" } } },
			}], hasMore: false, hasOlder: false, nextAfter: 1 });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = ["cloud-chat-events", "owner-org", session.id];
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "owner-org", shared: true } }} /></QueryClientProvider>);
		await waitFor(() => expect(queryClient.getQueryState(key)?.fetchStatus).toBe("idle"));
		await act(() => queryClient.refetchQueries({ queryKey: key }));
		expect((await screen.findByRole("alert")).textContent).toContain("project owner's plan");
		expect(reportPlanRefusal).not.toHaveBeenCalled();
		expect(reportUpgradeViewed).not.toHaveBeenCalled();
	});

	it("does not report Upgrade opening when a plan notice is dismissed", async () => {
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.listChatEvents.mockReset()
			.mockResolvedValueOnce({ events: [], hasMore: false, hasOlder: false, nextAfter: 0 })
			.mockResolvedValue({ events: [{
				sessionId: session.id, sequence: 1, type: "chat.activity", createdAt: session.updatedAt,
				payload: { turnId: "turn-1", activity: { id: "spawn", kind: "command", status: "failed", detail: { output: "ao: WORKER_SLOTS_FULL: Limit reached" } } },
			}], hasMore: false, hasOlder: false, nextAfter: 1 });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = ["cloud-chat-events", "org-1", session.id];
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(queryClient.getQueryState(key)?.fetchStatus).toBe("idle"));
		await act(() => queryClient.refetchQueries({ queryKey: key }));
		await screen.findByRole("alert");
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(screen.queryByRole("alert")).toBeNull();
		expect(reportPlanRefusal).toHaveBeenCalledExactlyOnceWith("WORKER_SLOTS_FULL", false, "chat");
		expect(reportUpgradeViewed).not.toHaveBeenCalled();
	});

	it("reads a plan refusal only in the shape the control plane reports it", () => {
		const tool = (activityKind: string, status: string, detail: Record<string, unknown>) =>
			({ kind: "activity", id: "a", activityKind, status, detail }) as unknown as Parameters<typeof planRefusalCode>[0];
		const refused = "All your plan's running sessions are in use. (WORKER_SLOTS_FULL)";
		expect(planRefusalCode(tool("command", "failed", { output: "ao: WORKER_SLOTS_FULL: Limit reached" }))).toBe("WORKER_SLOTS_FULL");
		expect(planRefusalCode(tool("mcp_tool", "failed", { error: `{"code": "WORKER_SLOTS_FULL"}` }))).toBe("WORKER_SLOTS_FULL");
		// A failing test or grep that only mentions the code is not a refusal.
		expect(planRefusalCode(tool("command", "failed", { output: "FAIL plan-refusal.test.ts: expected WORKER_SLOTS_FULL" }))).toBeUndefined();
		expect(planRefusalCode(tool("command", "failed", { output: refused }))).toBeUndefined();
		expect(planRefusalCode(tool("command", "completed", { output: refused }))).toBeUndefined();
		// An MCP tool reports its failure in `error`, even when its status is not "failed".
		expect(planRefusalCode(tool("mcp_tool", "completed", { success: false, error: refused }))).toBe("WORKER_SLOTS_FULL");
		expect(planRefusalCode(tool("mcp_tool", "failed", { error: refused }))).toBe("WORKER_SLOTS_FULL");
		expect(planRefusalCode(tool("mcp_tool", "completed", { success: true, result: refused }))).toBeUndefined();
		expect(planRefusalCode(tool("mcp_tool", "failed", { error: "WORKER_SLOTS_FULL" }))).toBeUndefined();
	});

	it("treats a refusal from while the chat was closed as history on reopen", async () => {
		const failed = (sequence: number): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.activity", createdAt: session.updatedAt,
			payload: { turnId: "turn-1", activity: { id: `spawn-${sequence}`, kind: "mcp_tool", status: "completed", detail: { success: false, error: "All your plan's running sessions are in use. (WORKER_SLOTS_FULL)" } } },
		});
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [failed(2)], hasMore: false, hasOlder: false, nextAfter: 2 });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = ["cloud-chat-events", "org-1", session.id];
		queryClient.setQueryData(key, [failed(1)], { updatedAt: Date.now() - 60_000 });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items).toHaveLength(2));
		await act(() => queryClient.refetchQueries({ queryKey: key }));
		expect(screen.queryByRole("alert")).toBeNull();
	});


	it("ignores refusals prepended by recent history and scroll-up pages", async () => {
		const failed = (sequence: number): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.activity", createdAt: session.updatedAt,
			payload: { turnId: "turn-1", activity: { id: `spawn-${sequence}`, kind: "command", status: "failed", detail: { output: "ao: WORKER_SLOTS_FULL: Limit reached" } } },
		});
		const page = (sequence: number, hasOlder: boolean) => ({ events: [failed(sequence)], hasMore: false, hasOlder, nextBefore: sequence, nextAfter: sequence });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.listChatEvents.mockReset()
			.mockResolvedValueOnce(page(10, true))
			.mockResolvedValueOnce(page(5, true))
			.mockResolvedValueOnce(page(1, false))
			.mockResolvedValue(page(11, false));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = ["cloud-chat-events", "org-1", session.id];
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items).toHaveLength(2));
		expect(screen.queryByRole("alert")).toBeNull();
		await act(async () => cloudMocks.chatProps.mock.lastCall?.[0].onLoadOlder());
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items).toHaveLength(3));
		expect(screen.queryByRole("alert")).toBeNull();
		expect(reportPlanRefusal).not.toHaveBeenCalled();
		await act(() => queryClient.refetchQueries({ queryKey: key }));
		await screen.findByRole("alert");
		expect(reportPlanRefusal).toHaveBeenCalledExactlyOnceWith("WORKER_SLOTS_FULL", false, "chat");
	});

	it.each([0, 10_000])("waits for opening history while streamed replay arrives in separate batches (staleTime %i)", async (staleTime) => {
		const failed = (sequence: number): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.activity", createdAt: session.updatedAt,
			payload: { turnId: "turn-1", activity: { id: `spawn-${sequence}`, kind: "command", status: "failed", detail: { output: "ao: WORKER_SLOTS_FULL: Limit reached" } } },
		});
		const replay = [failed(2), failed(3)];
		let finishHistory!: (page: { events: CloudCpClientEvent[]; hasMore: boolean; hasOlder: boolean; nextAfter: number }) => void;
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.listChatEvents.mockReset().mockReturnValueOnce(new Promise((resolve) => { finishHistory = resolve; }))
			.mockResolvedValue({ events: [], hasMore: false, hasOlder: false, nextAfter: 3 });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime } } });
		const key = ["cloud-chat-events", "org-1", session.id];
		queryClient.setQueryData(key, [failed(1)], { updatedAt: Date.now() - (staleTime ? 1_000 : 60_000) });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.listChatEvents).toHaveBeenCalled());
		for (const event of replay) {
			await act(async () => {
				queryClient.setQueryData<CloudCpClientEvent[]>(key, (current) => mergeCloudEvents(current ?? [], [event]));
			});
			await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items).toHaveLength(event.sequence));
		}
		expect(queryClient.getQueryState(key)?.fetchStatus).toBe("fetching");
		expect(screen.queryByRole("alert")).toBeNull();
		expect(reportPlanRefusal).not.toHaveBeenCalled();
		await act(async () => finishHistory({ events: replay, hasMore: false, hasOlder: false, nextAfter: 3 }));
		await waitFor(() => expect(queryClient.getQueryState(key)?.fetchStatus).toBe("idle"));
		expect(screen.queryByRole("alert")).toBeNull();
		// A refusal arriving after the opening history completed is still new.
		await act(async () => {
			queryClient.setQueryData<CloudCpClientEvent[]>(key, (current) => mergeCloudEvents(current ?? [], [failed(4)]));
		});
		await screen.findByRole("alert");
		expect(reportPlanRefusal).toHaveBeenCalledExactlyOnceWith("WORKER_SLOTS_FULL", false, "chat");
	});

	it("opens a file the agent linked by its sandbox path as the workspace file", async () => {
		const search = vi.fn(async () => ["NOTES.md", "docs/NOTES.md", "src/app/page.tsx"]);
		await expect(cloudWorkspaceFilePath("NOTES.md", search)).resolves.toBe("NOTES.md");
		await expect(cloudWorkspaceFilePath("/workspace/repository/src/app/page.tsx", search)).resolves.toBe("src/app/page.tsx");
		expect(search).not.toHaveBeenCalled();
		// A Coder workspace's own directory: the longest workspace path the link ends with.
		await expect(cloudWorkspaceFilePath("/home/coder/project/docs/NOTES.md", search)).resolves.toBe("docs/NOTES.md");
		expect(search).toHaveBeenLastCalledWith("NOTES.md");
		await expect(cloudWorkspaceFilePath("/etc/hosts", search)).resolves.toBeUndefined();
	});

	it("opens a file the agent just wrote to its artifact directory in Artifacts, before the session lists it", async () => {
		// The file view reads through the checkout and refuses the artifact
		// directory (HTTP 422), so the click never goes there, listed or not.
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [], hasMore: false, nextAfter: 0, hasOlder: false, nextBefore: CLOUD_CHAT_NEWEST });
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.chatProps.mockClear();
		useUiStore.setState({ workspaceFileOpenRequest: null });
		const onOpenFile = vi.fn();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		const filesKey = ["cloud-artifact-files", cloudSetup.baseUrl, "org-1", session.id, "v1"];
		queryClient.setQueryData(filesKey, []);
		const listed = { kind: "markdown" as const, name: "plan.md", path: "plan.md", size: 1, updatedAt: session.updatedAt };
		const surface = (cloud: { orgId: string; shared?: boolean }) =>
			<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud, artifactFiles: [listed] }} onOpenFile={onOpenFile} /></QueryClientProvider>;
		const view = render(surface({ orgId: "org-1" }));
		await waitFor(() => expect(cloudMocks.chatProps).toHaveBeenCalled());
		const openFile = (path: string) => act(() => cloudMocks.chatProps.mock.lastCall?.[0].onOpenFile(path));

		openFile("/workspace/.ao/worker/artifacts/session-1/Migration Guide.md");
		expect(useUiStore.getState().workspaceFileOpenRequest).toMatchObject({ sessionId: "session-1", path: "Migration Guide.md", source: "artifact" });
		// Not listed yet: the session list is read again now, not at its next poll.
		expect(queryClient.getQueryState(filesKey)?.isInvalidated).toBe(true);
		expect(invalidate).toHaveBeenLastCalledWith({ queryKey: cloudSessionsQueryKey });
		invalidate.mockClear();
		expect(onOpenFile).not.toHaveBeenCalled();

		// A listed one opens without a read. (A link's query is cut where the link
		// is read, in ChatMarkdown; this opener gets file paths.)
		openFile("/workspace/.ao/worker/artifacts/session-1/plan.md");
		expect(useUiStore.getState().workspaceFileOpenRequest).toMatchObject({ sessionId: "session-1", path: "plan.md", source: "artifact" });
		expect(invalidate).not.toHaveBeenCalled();

		// "#" and "?" in a file name are part of it.
		openFile("/workspace/.ao/worker/artifacts/session-1/issue #42?.md");
		expect(useUiStore.getState().workspaceFileOpenRequest).toMatchObject({ sessionId: "session-1", path: "issue #42?.md", source: "artifact" });
		expect(invalidate).toHaveBeenCalledTimes(2);

		// A session shared with this person is listed with the shared projects.
		view.rerender(surface({ orgId: "org-1", shared: true }));
		openFile("/workspace/.ao/worker/artifacts/session-1/fresh.md");
		expect(invalidate).toHaveBeenLastCalledWith({ queryKey: sharedCloudWorkspacesQueryKey });

		// A checkout file still opens in the workspace.
		openFile("/workspace/repository/src/app.ts");
		await waitFor(() => expect(onOpenFile).toHaveBeenCalledExactlyOnceWith("src/app.ts"));

		const onOpenArtifact = vi.fn();
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" }, artifactFiles: [listed] }} onOpenArtifact={onOpenArtifact} />
			</QueryClientProvider>,
		);
		openFile("/workspace/.ao/worker/artifacts/session-1/plan.md");
		expect(onOpenArtifact).toHaveBeenCalledWith({ path: "plan.md" });
		act(() => cloudMocks.chatProps.mock.lastCall?.[0].onSessionLinkOpen("ao://sessions/project-1/session-1/artifacts/Migration%20Guide.md"));
		expect(onOpenArtifact).toHaveBeenLastCalledWith({ path: "Migration Guide.md" });
	});

	it("merges streamed and polled events in order without dropping either side's", () => {
		const event = (sequence: number): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.assistant_delta",
			payload: { text: String(sequence) }, createdAt: session.updatedAt,
		});
		// The stream got further than the page the poll is about to write.
		const streamed = [event(1), event(2), event(3), event(4)];
		const polled = [event(1), event(2), event(3)];
		expect(mergeCloudEvents(streamed, polled)).toBe(streamed);
		expect(mergeCloudEvents(polled, streamed).map((item) => item.sequence)).toEqual([1, 2, 3, 4]);
		expect(mergeCloudEvents([event(1), event(4)], [event(2), event(3)]).map((item) => item.sequence)).toEqual([1, 2, 3, 4]);
		expect(mergeCloudEvents([event(1)], [event(2), event(3)]).map((item) => item.sequence)).toEqual([1, 2, 3]);
	});

	it("carries the worker's plan, context use, subagent parents and approval subject into the snapshot", () => {
		const event = (sequence: number, type: string, payload: unknown): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type, payload, createdAt: session.updatedAt,
		});
		const snapshot = toSnapshot({ ...session, provider: "claude-code" }, [
			event(1, "chat.user_message", { text: "Plan it", turnId: "turn-1" }),
			event(2, "chat.turn_started", { turnId: "turn-1" }),
			event(3, "chat.activity", { turnId: "turn-1", activity: { id: "plan", kind: "turn_plan", status: "completed", detail: { plan: { steps: [{ text: "Read", status: "completed" }, { text: "Write", status: "in_progress" }] } } } }),
			event(4, "chat.activity", { turnId: "turn-1", activity: { id: "plan", kind: "turn_plan", status: "completed", detail: { plan: { explanation: "Two steps", steps: [{ text: "Read", status: "completed" }, { text: "Write", status: "completed" }], spansTurns: true } } } }),
			event(5, "chat.activity", { turnId: "turn-1", activity: { id: "usage", kind: "usage", status: "completed", detail: { usage: { contextUsed: 50_000, contextWindow: 200_000, inputTokens: 10, outputTokens: 5, cachedTokens: 0, totalTokens: 15 } } } }),
			event(6, "chat.activity", { turnId: "turn-1", activity: { id: "task-1", kind: "mcp_tool", status: "running", summary: "Task", detail: { toolName: "Task" } } }),
			event(7, "chat.activity", { turnId: "turn-1", activity: { id: "cmd-1", kind: "command", status: "completed", summary: "ls", detail: { command: "ls", exitCode: 0, parentProviderItemId: "task-1" } } }),
			event(8, "chat.approval_requested", { turnId: "turn-1", requestId: "req-1", summary: "Edit main.go", subjectKind: "file_change", decisions: [] }),
		]);
		expect(snapshot.turns[0].plan).toEqual({ explanation: "Two steps", steps: [{ text: "Read", status: "completed" }, { text: "Write", status: "completed" }], spansTurns: true });
		expect(snapshot.usage).toMatchObject({ contextUsed: 50_000, contextWindow: 200_000 });
		expect(snapshot.items.some((item) => item.kind === "activity" && (item.activityKind as string) === "turn_plan")).toBe(false);
		const command = snapshot.items.find((item) => item.kind === "activity" && item.activityKind === "command");
		expect(command).toMatchObject({ providerItemId: "cmd-1", detail: { exitCode: 0, parentProviderItemId: "task-1" } });
		const approval = snapshot.items.find((item) => item.kind === "activity" && item.activityKind === "approval");
		expect(approval).toMatchObject({ detail: { subjectKind: "file_change" } });
	});

	it("marks a stopped turn's unfinished steps as stopped, not of unknown outcome", () => {
		const event = (sequence: number, type: string, payload: unknown): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type, payload, createdAt: session.updatedAt,
		});
		const steps = [
			event(1, "chat.user_message", { text: "Go", turnId: "turn-1" }),
			event(2, "chat.turn_started", { turnId: "turn-1" }),
			event(3, "chat.activity", { turnId: "turn-1", activity: { id: "cmd-1", kind: "command", status: "running", summary: "sleep", detail: { command: "sleep 100" } } }),
		];
		const stopped = toSnapshot(session, [...steps, event(4, "chat.turn_interrupted", { turnId: "turn-1" })]);
		expect(stopped.items.find((item) => item.kind === "activity")).toMatchObject({ status: "cancelled" });
		const failed = toSnapshot(session, [...steps, event(4, "chat.turn_aborted", { turnId: "turn-1", error: "boom" })]);
		expect(failed.items.find((item) => item.kind === "activity")).toMatchObject({ status: "recovered" });
	});

	it("reads a turn whose start is not loaded as started, and marks older history", () => {
		const event = (sequence: number, type: string, payload: unknown): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type, payload, createdAt: session.updatedAt,
		});
		// The newest events begin inside turn-1: its prompt and start are older.
		const events = [
			event(50, "chat.assistant_delta", { turnId: "turn-1", text: "Still working" }),
			event(51, "chat.user_message", { text: "Next", turnId: "turn-2" }),
		];
		const partial = toSnapshot(session, events, undefined, { partial: true });
		expect(partial.turns.map((turn) => [turn.id, turn.state])).toEqual([["turn-1", "running"], ["turn-2", "queued"]]);
		expect(partial).toMatchObject({ hasMoreBefore: true, oldestSequence: 50, latestSequence: 51 });
		const settled = toSnapshot(session, [...events, event(52, "chat.turn_completed", { turnId: "turn-1" })], undefined, { partial: true });
		expect(settled.turns.map((turn) => [turn.id, turn.state])).toEqual([["turn-1", "completed"], ["turn-2", "running"]]);
		// The whole history from the session's start reads as it always did.
		expect(toSnapshot(session, events)).toMatchObject({ hasMoreBefore: false });
	});

	it("keeps a later Setup where it ran when the session's first prompt is not loaded", () => {
		const step = (sequence: number): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "workspace.script.step", createdAt: "2026-10-20T16:02:01Z",
			payload: { phase: "setup", runId: "reopen", step: 1, total: 1, status: "succeeded", exitCode: 0, durationMs: 10, command: "./setup.sh", repository: "", startedAt: "2026-10-20T16:02:01Z" },
		});
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 60, type: "chat.user_message", payload: { text: "Wake up", turnId: "turn-9" }, createdAt: "2026-10-20T16:02:00Z" },
			step(61),
			{ sessionId: session.id, sequence: 62, type: "chat.turn_started", payload: { turnId: "turn-9" }, createdAt: "2026-10-20T16:02:02Z" },
		];
		const order = (items: { kind: string; detail?: { event?: string } }[]) =>
			items.map((item) => item.detail?.event === "workspace.script.run" ? "setup" : item.kind);
		// From the session's start this is its first prompt, which its Setup leads.
		expect(order(toSnapshot(session, events).items)).toEqual(["setup", "message"]);
		// Here it is only the first one loaded: the Setup stays after it, as it does once older pages load.
		expect(order(toSnapshot(session, events, undefined, { partial: true }).items)).toEqual(["message", "setup"]);
	});

	it("shows the newest page first, then the half hour before it, and older pages on demand", async () => {
		const at = (minutes: number) => new Date(Date.UTC(2026, 10, 8, 10, minutes)).toISOString();
		const event = (sequence: number, type: string, payload: unknown, createdAt: string): CloudCpClientEvent => ({ sessionId: session.id, sequence, type, payload, createdAt });
		const newest = [
			event(90, "chat.user_message", { text: "Latest", turnId: "turn-3" }, at(50)),
			event(91, "chat.turn_started", { turnId: "turn-3" }, at(50)),
			event(92, "chat.turn_completed", { turnId: "turn-3" }, at(51)),
		];
		const recent = [
			event(70, "chat.user_message", { text: "Earlier", turnId: "turn-2" }, at(30)),
			event(71, "chat.turn_completed", { turnId: "turn-2" }, at(31)),
		];
		const oldest = [event(1, "chat.user_message", { text: "First", turnId: "turn-1" }, at(0)), event(2, "chat.turn_completed", { turnId: "turn-1" }, at(1))];
		let releaseRecent!: () => void;
		const recentHeld = new Promise<void>((resolve) => { releaseRecent = resolve; });
		cloudMocks.listChatEvents.mockReset().mockImplementation(async (_org: string, _session: string, query: { before?: number; after?: number; since?: string }) => {
			if (query.before === 9007199254740991 && query.after === undefined) return { events: newest, hasMore: false, nextAfter: 92, hasOlder: true, nextBefore: 90 };
			if (query.before === 90) {
				await recentHeld;
				return { events: recent, hasMore: false, nextAfter: 71, hasOlder: true, nextBefore: 70 };
			}
			if (query.before === 70) return { events: oldest, hasMore: false, nextAfter: 2, hasOlder: false, nextBefore: 1 };
			return { events: [], hasMore: false, nextAfter: query.after ?? 0, hasOlder: false, nextBefore: query.before };
		});
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.chatProps.mockClear();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		const texts = () => (props()?.snapshot.items as { kind: string; text?: string }[]).filter((item) => item.kind === "message").map((item) => item.text);
		// The newest page shows while the half hour before it is still being read.
		await waitFor(() => expect(texts()).toEqual(["Latest"]));
		expect(props()).toMatchObject({ hasOlder: true, snapshot: { hasMoreBefore: true } });
		expect(cloudMocks.listChatEvents).toHaveBeenCalledWith("org-1", session.id, { before: 90, limit: 500, since: at(20) });
		releaseRecent();
		await waitFor(() => expect(texts()).toEqual(["Earlier", "Latest"]));
		expect(cloudMocks.listChatEvents).not.toHaveBeenCalledWith("org-1", session.id, expect.objectContaining({ before: 70 }));
		// Older pages only on demand, as the reader scrolls up.
		act(() => props().onLoadOlder());
		await waitFor(() => expect(texts()).toEqual(["First", "Earlier", "Latest"]));
		expect(props()).toMatchObject({ hasOlder: false, loadingOlder: false, snapshot: { hasMoreBefore: false } });
		expect(cloudMocks.listChatEvents).toHaveBeenCalledWith("org-1", session.id, { before: 70, limit: 200, since: undefined });
	});

	describe("a newest page of only pull request updates", () => {
		// A paused session's newest events can all be scm.updated: every push to the
		// repository refreshed its open pull request while nobody talked to it.
		const minute = (sequence: number) => new Date(Date.UTC(2026, 10, 27, 0, 0) + sequence * 60_000).toISOString();
		const history = (chatThrough: number, total: number): CloudCpClientEvent[] => Array.from({ length: total }, (_, index) => {
			const sequence = index + 1;
			if (sequence > chatThrough) return { sessionId: session.id, sequence, type: "scm.updated", payload: { pullRequestId: "pr-1", number: 7, repository: "octo/widgets" }, createdAt: minute(sequence) };
			const turnId = `turn-${Math.ceil(sequence / 2)}`;
			return sequence % 2
				? { sessionId: session.id, sequence, type: "chat.user_message", payload: { text: `Ask ${sequence}`, turnId }, createdAt: minute(sequence) }
				: { sessionId: session.id, sequence, type: "chat.turn_completed", payload: { turnId }, createdAt: minute(sequence) };
		});
		// The control plane's read back: the newest limit before `before`, cut at since.
		const serve = (events: CloudCpClientEvent[]) => async (_org: string, _session: string, query: { before?: number; after?: number; limit: number; since?: string }) => {
			let page = events.filter((event) => event.sequence > (query.after ?? 0) && event.sequence < (query.before ?? Number.MAX_SAFE_INTEGER)).slice(-query.limit);
			if (query.since) page = page.filter((event) => event.createdAt >= query.since!);
			const first = page[0]?.sequence ?? query.before ?? 0;
			return { events: page, hasMore: false, nextAfter: page.at(-1)?.sequence ?? query.after ?? 0, hasOlder: events.some((event) => event.sequence < first && event.sequence > (query.after ?? 0)), nextBefore: first };
		};
		const readBacks = () => cloudMocks.listChatEvents.mock.calls.filter(([, , query]) => query.limit === 200);
		const mount = (events: CloudCpClientEvent[]) => {
			cloudMocks.listChatEvents.mockReset().mockImplementation(serve(events));
			cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
			cloudMocks.chatProps.mockClear();
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, runtimeConnected: false, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		};
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		const messages = (call = props()) => (call?.snapshot.items as { kind: string; text?: string }[]).filter((item) => item.kind === "message");

		it("reads back to the conversation, pending all the while, never as an empty chat", async () => {
			// 40 chat events, then 960 pull request updates: the newest page and its
			// half hour hold none of the conversation.
			mount(history(40, 1000));
			await waitFor(() => expect(messages().length).toBeGreaterThan(0), { timeout: 5_000 });
			expect(messages().at(-1)?.text).toBe("Ask 39");
			// Every frame without the conversation said its history was still being read.
			for (const [call] of cloudMocks.chatProps.mock.calls) {
				if (messages(call).length === 0) expect(call.historyPending).toBe(true);
			}
			await waitFor(() => expect(props().historyPending).toBe(false));
			expect(readBacks().length).toBeLessThanOrEqual(CLOUD_CHAT_READ_BACK_PAGES);
		});

		it("stops reading back at the bound, then offers the earlier messages", async () => {
			mount(history(0, 3000));
			await waitFor(() => expect(props()).toMatchObject({ historyPending: false, hasOlder: true, loadingOlder: false }), { timeout: 5_000 });
			expect(readBacks()).toHaveLength(CLOUD_CHAT_READ_BACK_PAGES);
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(readBacks()).toHaveLength(CLOUD_CHAT_READ_BACK_PAGES);
			expect(messages()).toHaveLength(0);
			// "Load earlier messages" still reads on.
			act(() => props().onLoadOlder());
			await waitFor(() => expect(readBacks()).toHaveLength(CLOUD_CHAT_READ_BACK_PAGES + 1));
		});

		it("ends the read back when nothing older remains: a chat with no messages", async () => {
			mount(history(0, 400));
			await waitFor(() => expect(props()).toMatchObject({ historyPending: false, hasOlder: false }), { timeout: 5_000 });
			expect(readBacks().length).toBeLessThan(CLOUD_CHAT_READ_BACK_PAGES);
		});

		it("does not read back when the newest page holds the conversation", async () => {
			mount(history(1000, 1000));
			await waitFor(() => expect(messages().length).toBeGreaterThan(0));
			await waitFor(() => expect(props().historyPending).toBe(false));
			expect(readBacks()).toHaveLength(0);
		});

		it("tells what shows the conversation from updates, comments and an edit whose message is not loaded", () => {
			const at = (sequence: number, type: string, payload: Record<string, unknown>): CloudCpClientEvent => ({ sessionId: session.id, sequence, type, payload, createdAt: minute(sequence) });
			const shows = (...events: CloudCpClientEvent[]) => showsConversation(toSnapshot(session, events, "user-1", { partial: true }).items);
			expect(shows(
				at(1, "scm.updated", { pullRequestId: "pr-1" }),
				at(2, "chat.aside_reply", { asideId: "aside-1", text: "looks good" }),
				at(3, "chat.user_message_edited", { turnId: "turn-0", text: "edited" }),
			)).toBe(false);
			expect(shows(at(4, "chat.user_message", { text: "Ask", turnId: "turn-1" }))).toBe(true);
			// A turn's step whose prompt is on an older page still shows the conversation.
			expect(shows(at(5, "chat.activity", { turnId: "turn-2", activity: { id: "step-1", kind: "command", status: "completed" } }))).toBe(true);
		});

		/** Every frame that showed none of the conversation said its history was still being read. */
		const pendingUntilMessages = (from = 0) => {
			for (const [call] of cloudMocks.chatProps.mock.calls.slice(from)) {
				if (messages(call).length === 0) expect(call.historyPending).toBe(true);
			}
		};

		it("reads the half hour and then back when the timeline's own fill reads a page first", async () => {
			// The timeline stays mounted while older history remains, and its fill of a
			// view no row fills reads a page in the same commit the newest page lands:
			// the half hour must not be skipped, or the read back never starts.
			cloudSetup.fillTimeline = true;
			mount(history(40, 1000));
			await waitFor(() => expect(messages().length).toBeGreaterThan(0), { timeout: 8_000 });
			pendingUntilMessages();
			await waitFor(() => expect(props().historyPending).toBe(false));
			const reads = cloudMocks.listChatEvents.mock.calls.map(([, , query]) => query as { limit: number; since?: string });
			expect(reads.findIndex((query) => query.limit === 200)).toBeGreaterThan(-1);
			expect(reads.findIndex((query) => query.since !== undefined)).toBeGreaterThan(reads.findIndex((query) => query.limit === 200));
		});

		it("reads back past comments and an edit whose message is older, which show none of the conversation", async () => {
			// A shared session's people comment on it while it is paused, and a queued
			// message's edit can land after its message's page: neither is a message.
			const events = history(40, 1000);
			events[989] = { sessionId: session.id, sequence: 990, type: "chat.aside_reply", payload: { asideId: "aside-1", text: "looks good" }, createdAt: minute(990) };
			events[994] = { sessionId: session.id, sequence: 995, type: "chat.user_message_edited", payload: { turnId: "turn-1", text: "Ask 1, edited" }, createdAt: minute(995) };
			mount(events);
			await waitFor(() => expect(messages().length).toBeGreaterThan(0), { timeout: 8_000 });
			pendingUntilMessages();
			expect(messages().at(-1)?.text).toBe("Ask 39");
		});

		it("reads back again when the open chat's list starts over on a newest page of only updates", async () => {
			mount(history(40, 400));
			await waitFor(() => expect(messages().length).toBeGreaterThan(0), { timeout: 8_000 });
			await waitFor(() => expect(props().historyPending).toBe(false));
			// More than a page of pull request updates arrive while the chat is open: the
			// next poll starts the list over at a newest page that shows none of it.
			const shown = cloudMocks.chatProps.mock.calls.length;
			cloudMocks.listChatEvents.mockImplementation(serve(history(40, 1200)));
			await waitFor(() => expect(props().snapshot.latestSequence).toBe(1200), { timeout: 8_000 });
			await waitFor(() => expect(messages().length).toBeGreaterThan(0), { timeout: 8_000 });
			pendingUntilMessages(shown);
			await waitFor(() => expect(props().historyPending).toBe(false));
		});
	});

	it("reads the whole history forward from a control plane that cannot read back", async () => {
		const event = (sequence: number, text: string): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.user_message", payload: { text, turnId: `turn-${sequence}` }, createdAt: session.updatedAt,
		});
		cloudMocks.listChatEvents.mockReset()
			.mockResolvedValueOnce({ events: [event(1, "One")], hasMore: true, nextAfter: 1 })
			.mockResolvedValueOnce({ events: [event(2, "Two")], hasMore: false, nextAfter: 2 })
			.mockResolvedValue({ events: [], hasMore: false, nextAfter: 2 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.chatProps.mockClear();
		render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect((props()?.snapshot.items as { text?: string }[]).map((item) => item.text)).toEqual(["One", "Two"]));
		expect(cloudMocks.listChatEvents.mock.calls.slice(0, 2).map((call) => call[2])).toEqual([{ before: 9007199254740991, limit: 150 }, { after: 1, limit: 500 }]);
		expect(props()?.hasOlder).toBeFalsy();
		expect(props()?.snapshot.hasMoreBefore).toBe(false);
	});

	it("projects completed and interrupted turns without leaving output streaming", () => {
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "First", turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 3, type: "chat.assistant_delta", payload: { text: "Done", turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 4, type: "chat.turn_completed", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 5, type: "chat.user_message", payload: { text: "Second", turnId: "turn-2" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 6, type: "chat.turn_started", payload: { turnId: "turn-2" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 7, type: "chat.turn_interrupted", payload: { turnId: "turn-2" }, createdAt: session.updatedAt },
		];
		const snapshot = toSnapshot(session, events);
		expect(snapshot.turns.map((turn) => turn.state)).toEqual(["completed", "interrupted"]);
		expect(snapshot.items).toContainEqual(expect.objectContaining({ role: "assistant", text: "Done", streaming: false }));
		expect(snapshot.controller.state).toBe("ready");
	});

	it("projects Codex tool activity and turn diffs beside the assistant reply", () => {
		const event = (sequence: number, type: string, payload: unknown): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type, payload, createdAt: session.updatedAt,
		});
		const diff = [
			"diff --git a/src/calc.js b/src/calc.js",
			"--- a/src/calc.js",
			"+++ b/src/calc.js",
			"@@ -1 +1 @@",
			"-oldValue;",
			"+++ b/counter;",
			"diff --git a/notes.txt b/notes.txt",
			"--- a/notes.txt",
			"+++ b/notes.txt",
			"@@ -1 +1,2 @@",
			"-Old release notes",
			"+New release notes",
			"+Updated calculator",
			"",
		].join("\n");
		const snapshot = toSnapshot(session, [
			event(1, "chat.turn_started", { turnId: "turn-1" }),
			event(2, "chat.activity", { turnId: "turn-1", activity: { id: "cmd-1", kind: "command", status: "running", summary: "go test", detail: { command: "go test" } } }),
			event(3, "chat.activity", { turnId: "turn-1", activity: { id: "cmd-1", kind: "command", status: "completed", summary: "go test", detail: { command: "go test", output: "ok" } } }),
			event(4, "chat.activity", { turnId: "turn-1", activity: { id: "edit-1", kind: "file_change", status: "completed", summary: "Edited files", detail: { files: [{ path: "src/calc.js", status: "modified", additions: 0, deletions: 0 }] } } }),
			event(5, "chat.activity", { turnId: "turn-1", activity: { id: "turn-diff", kind: "turn_diff", status: "completed", summary: "Changed files", detail: { diff } } }),
			event(6, "chat.assistant_delta", { turnId: "turn-1", text: "Done" }),
			event(7, "chat.turn_completed", { turnId: "turn-1" }),
		]);
		expect(snapshot.items).toContainEqual(expect.objectContaining({ activityKind: "command", status: "completed", detail: expect.objectContaining({ output: "ok" }) }));
		expect(snapshot.items).toContainEqual(expect.objectContaining({ role: "assistant", text: "Done" }));
		expect(snapshot.items).toContainEqual(expect.objectContaining({ activityKind: "file_change", detail: expect.objectContaining({ files: [expect.objectContaining({ path: "src/calc.js", patch: expect.stringContaining("+++ b/counter;") })] }) }));
		expect(snapshot.turns[0].diff?.files).toEqual([
			expect.objectContaining({ path: "src/calc.js", additions: 1, deletions: 1 }),
			expect.objectContaining({ path: "notes.txt", additions: 2, deletions: 1 }),
		]);
	});

	it("omits Codex's already-stored stdin status from the visible reply", () => {
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Hello", turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.assistant_delta", payload: { text: "Reading additional input from stdin...\n", turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 3, type: "chat.assistant_delta", payload: { text: "Hello!", turnId: "turn-1" }, createdAt: session.updatedAt },
		];
		const snapshot = toSnapshot(session, events);
		expect(snapshot.items.filter((item) => item.kind === "message" && item.role === "assistant"))
			.toEqual([expect.objectContaining({ text: "Hello!" })]);
	});

	it("shows the first Cloud send as active while the worker claims it", () => {
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Next", turnId: "turn-next" }, createdAt: session.updatedAt },
		];
		const snapshot = toSnapshot(session, events);
		expect(snapshot.turns).toEqual([expect.objectContaining({ id: "turn-next", state: "running" })]);
		expect(snapshot.controller.state).toBe("busy");
	});

	it("shows the session starting, not working, while its Setup runs ahead of the first turn", async () => {
		const setupStep = (sequence: number, status: string): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "workspace.script.step", createdAt: "2026-10-20T16:02:01Z",
			payload: { phase: "setup", runId: "run-1", step: 1, total: 1, status, command: "./setup.sh", repository: "", startedAt: "2026-10-20T16:02:01Z" },
		});
		const prompt: CloudCpClientEvent = { sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Run", turnId: "turn-1" }, createdAt: "2026-10-20T16:01:57Z" };
		// Setup running: the first prompt waits on it rather than being worked on.
		const during = toSnapshot(session, [prompt, setupStep(2, "running")]);
		expect(during.turns).toEqual([expect.objectContaining({ id: "turn-1", state: "queued" })]);
		expect(during.controller.state).toBe("ready");
		// Setup done: the turn is the active request again while the worker claims it.
		const after = toSnapshot(session, [prompt, setupStep(2, "running"), { ...setupStep(3, "succeeded"), createdAt: "2026-10-20T16:03:01Z" }]);
		expect(after.turns[0].state).toBe("running");
		// Its working time counts from Setup's end, not from the prompt.
		expect(after.turns[0].startedAt).toBe("2026-10-20T16:03:01Z");

		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [prompt, setupStep(2, "running")], hasMore: false, nextAfter: 2 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.chatProps.mockClear();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].session.provisionState).toBe("provisioning"));
		const props = cloudMocks.chatProps.mock.lastCall?.[0];
		// The startup checklist in place of a working timer, and nothing to stop. It is
		// the checklist a failed start shows, with Setup running.
		expect(props.session.provisionSteps).toEqual([
			{ id: "worktree", status: "done" },
			{ id: "setup", status: "running", startedAt: expect.any(String) },
			{ id: "agent", status: "pending" },
		]);
		expect(props.onInterrupt).toBeUndefined();
		expect(props.onSteer).toBeUndefined();
	});

	it("queues only later Cloud sends while the first awaits its worker", () => {
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "First", turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.user_message", payload: { text: "Second", turnId: "turn-2" }, createdAt: session.updatedAt },
		];
		const snapshot = toSnapshot(session, events);
		expect(snapshot.turns.map((turn) => turn.state)).toEqual(["running", "queued"]);
	});

	it("shows the checkout error when a queued turn fails", () => {
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Build", turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 3, type: "chat.turn_aborted", payload: { turnId: "turn-1", error: "Repository checkout failed. Reconnect GitHub." }, createdAt: session.updatedAt },
		];
		const snapshot = toSnapshot(session, events);
		expect(snapshot.turns).toEqual([expect.objectContaining({ state: "failed", errorMessage: "Repository checkout failed. Reconnect GitHub." })]);
		expect(snapshot.controller.state).toBe("ready");
	});

	it("keeps a second Cloud message queued behind an active turn", () => {
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "First", turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 3, type: "chat.user_message", payload: { text: "Second", turnId: "turn-2" }, createdAt: session.updatedAt },
		];
		const snapshot = toSnapshot(session, events);
		expect(snapshot.turns.map((turn) => turn.state)).toEqual(["running", "queued"]);
	});

	it("projects a durable steer as activity on the active turn", () => {
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Build it", turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 3, type: "chat.turn_steered", payload: { turnId: "turn-1", text: "Prefer tests first", clientMessageId: "message-1" }, createdAt: session.updatedAt },
		];

		const snapshot = toSnapshot(session, events);

		expect(snapshot.items).toContainEqual(expect.objectContaining({
			kind: "activity",
			turnId: "turn-1",
			summary: "Steered: Prefer tests first",
			detail: { event: "steer", text: "Prefer tests first", origin: "human", clientMessageId: "message-1" },
		}));
	});

	it("shows the provider's exact pending approval and resolves it through Cloud", async () => {
		cloudMocks.listChatEvents.mockResolvedValue({ events: [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Edit", turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 3, type: "chat.approval_requested", payload: {
				turnId: "turn-1", requestId: "approval-1", summary: "Apply file changes",
				decisions: [{ id: "allow-once", label: "Allow once", kind: "allow_once" }, { id: "reject", label: "Reject", kind: "reject_once" }],
			}, createdAt: session.updatedAt },
		], hasMore: false, nextAfter: 3 });
		cloudMocks.decideChatApproval.mockResolvedValue({ ok: true });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}>
			<CloudSessionChatSurface session={{ ...session, provider: "cursor", cloud: { orgId: "org-1", permissionMode: "standard" } }} />
		</QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items).toContainEqual(expect.objectContaining({
			activityKind: "approval", requestId: "approval-1", status: "pending",
			decisions: [
				{ id: "allow-once", label: "Allow once", kind: "allow_once" },
				{ id: "reject", label: "Reject", kind: "reject_once" },
			],
		})));
		cloudMocks.chatProps.mock.lastCall?.[0].onDecide("approval-1", "allow-once");
		await waitFor(() => expect(cloudMocks.decideChatApproval).toHaveBeenCalledWith("org-1", session.id, "approval-1", "allow-once"));
	});

	it("asks the agent's question in local Chat's dock and sends the answer through Cloud", async () => {
		const schema = { type: "object", properties: { db: { type: "string", title: "Which database?", oneOf: [{ const: "pg", title: "Postgres" }] } } };
		cloudMocks.listChatEvents.mockResolvedValue({ events: [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Set up", turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 3, type: "chat.input_requested", payload: { turnId: "turn-1", requestId: "input-1", attempt: 1, mode: "form", message: "Pick one", schema }, createdAt: session.updatedAt },
		], hasMore: false, nextAfter: 3 });
		cloudMocks.resolveChatInput.mockResolvedValue({ ok: true });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}>
			<CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { orgId: "org-1", permissionMode: "standard" } }} />
		</QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items).toContainEqual(expect.objectContaining({
			activityKind: "user_input", requestId: "input-1", status: "pending", detail: { inputMode: "form", message: "Pick one", schema },
		})));
		await cloudMocks.chatProps.mock.lastCall?.[0].onResolveInput("input-1", "accept", { db: "pg" });
		expect(cloudMocks.resolveChatInput).toHaveBeenCalledWith("org-1", session.id, "input-1", { action: "accept", content: { db: "pg" } });
	});

	it("draws an answered question as answered, and an unanswered one cancelled once its turn ends", () => {
		const base = (sequence: number, type: string, payload: Record<string, unknown>) => ({ sessionId: session.id, sequence, type, payload, createdAt: session.updatedAt });
		const asked = [
			base(1, "chat.turn_started", { turnId: "turn-1" }),
			base(2, "chat.input_requested", { turnId: "turn-1", requestId: "q-1", mode: "url", message: "Sign in", url: "https://example.com/login" }),
		] as CloudCpClientEvent[];
		const input = (events: CloudCpClientEvent[]) => toSnapshot(session, events).items.find((item) => item.kind === "activity" && item.activityKind === "user_input");
		expect(input(asked)).toMatchObject({ status: "pending", detail: { inputMode: "url", url: "https://example.com/login" } });
		expect(input([...asked, base(3, "chat.input_resolved", { turnId: "turn-1", requestId: "q-1", action: "accept" }), base(4, "chat.turn_completed", { turnId: "turn-1" })] as CloudCpClientEvent[]))
			.toMatchObject({ status: "resolved", inputResponse: { action: "accept" } });
		expect(input([...asked, base(3, "chat.turn_completed", { turnId: "turn-1" })] as CloudCpClientEvent[])).toMatchObject({ status: "cancelled" });
		// An accepted form keeps the answers given, so the dock shows them, not "Answer unavailable".
		const form = [base(1, "chat.turn_started", { turnId: "turn-1" }),
			base(2, "chat.input_requested", { turnId: "turn-1", requestId: "q-2", mode: "form", message: "Which database?", schema: { type: "object", properties: { db: { type: "string" } } } }),
			base(3, "chat.input_resolved", { turnId: "turn-1", requestId: "q-2", action: "accept", content: { db: "pg" } })] as CloudCpClientEvent[];
		expect(input(form)).toMatchObject({ status: "resolved", inputResponse: { action: "accept", content: { db: "pg" } } });
		// A worker that stopped waiting resolves it as cancelled; no answer is kept.
		expect(input([...asked, base(3, "chat.input_resolved", { turnId: "turn-1", requestId: "q-1", action: "cancel" })] as CloudCpClientEvent[]))
			.toEqual(expect.objectContaining({ status: "resolved", inputResponse: { action: "cancel" } }));
	});

	it("keeps a provider error and a retry as the rows local Chat draws", () => {
		const base = (sequence: number, type: string, payload: Record<string, unknown>) => ({ sessionId: session.id, sequence, type, payload, createdAt: session.updatedAt });
		const retry = (sequence: number, summary: string) => base(sequence, "chat.activity", { turnId: "turn-1", activity: { id: "codex-retry:t", kind: "system", status: "running", summary, detail: { event: "provider.failure" } } });
		const events = [
			base(1, "chat.turn_started", { turnId: "turn-1" }),
			retry(2, "Reconnecting... 1/5"),
			retry(3, "Reconnecting... 2/5"),
		] as CloudCpClientEvent[];
		const rows = (list: CloudCpClientEvent[], partial = false) => toSnapshot(session, list, undefined, { partial }).items.filter((item) => item.kind === "activity" && item.detail?.event === "provider.failure");
		expect(rows(events)).toEqual([expect.objectContaining({ activityKind: "system", status: "running", summary: "Reconnecting... 2/5" })]);
		const resumed = [...events, base(4, "chat.assistant_delta", { turnId: "turn-1", text: "Back" })] as CloudCpClientEvent[];
		expect(rows(resumed)).toEqual([expect.objectContaining({ status: "completed" })]);
		// A provider that keeps the answer's item after a retry continues that answer: it is the agent carrying on.
		const continued = [base(1, "chat.turn_started", { turnId: "turn-1" }), base(2, "chat.assistant_delta", { turnId: "turn-1", itemId: "a", text: "Part" }),
			retry(3, "Reconnecting... 1/5"), base(4, "chat.assistant_delta", { turnId: "turn-1", itemId: "a", text: " two" })] as CloudCpClientEvent[];
		expect(rows(continued)).toEqual([expect.objectContaining({ status: "completed" })]);
		expect(toSnapshot(session, continued).items.find((item) => item.kind === "message")).toMatchObject({ sequence: 2, text: "Part two" });
		const failed = [...events, base(4, "chat.activity", { turnId: "turn-1", activity: { id: "e1", kind: "error", status: "failed", summary: "Rate limited", detail: { error: "Rate limited" } } })] as CloudCpClientEvent[];
		expect(toSnapshot(session, failed).items).toContainEqual(expect.objectContaining({ activityKind: "error", status: "failed", summary: "Rate limited" }));
		// A terminal error is not the agent carrying on: the retry fails with its turn.
		expect(rows([...failed, base(5, "chat.turn_aborted", { turnId: "turn-1" })] as CloudCpClientEvent[])).toEqual([expect.objectContaining({ status: "failed" })]);
		const secondFailure = [...resumed, retry(5, "Reconnecting... 1/5"), retry(6, "Reconnecting... 3/5"), base(7, "chat.turn_aborted", { turnId: "turn-1", error: "Connection failed" })] as CloudCpClientEvent[];
		expect(rows(secondFailure)).toEqual([
			expect.objectContaining({ status: "completed", summary: "Reconnecting... 2/5", sequence: 2 }),
			expect.objectContaining({ status: "failed", summary: "Reconnecting... 3/5", sequence: 5 }),
		]);
		expect(new Set(rows(secondFailure).map((item) => item.id)).size).toBe(2);
		expect(rows(secondFailure.slice(resumed.length), true)[0]?.id).toBe(rows(secondFailure)[1]?.id);
		for (const page of [events, resumed, [...failed, base(5, "chat.turn_aborted", { turnId: "turn-1" })] as CloudCpClientEvent[], secondFailure]) {
			expect(rows(page.slice(2), true).map((item) => item.id)).toEqual(rows(page).map((item) => item.id));
		}
		// Only a provider's retry is kept from the worker's system rows.
		const other = [...events, base(4, "chat.activity", { turnId: "turn-1", activity: { id: "x", kind: "system", status: "completed", summary: "open ao://x", detail: { event: "other" } } })] as CloudCpClientEvent[];
		expect(toSnapshot(session, other).items.some((item) => item.kind === "activity" && item.summary === "open ao://x")).toBe(false);
	});

	it("closes an unresolved approval when its turn ends", () => {
		const events: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.approval_requested", payload: {
				turnId: "turn-1", requestId: "approval-1", summary: "Run command", decisions: [{ id: "accept", label: "Accept" }],
			}, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 3, type: "chat.turn_aborted", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
		];
		expect(toSnapshot(session, events).items).toContainEqual(expect.objectContaining({
			requestId: "approval-1", status: "cancelled",
		}));
	});

	it("offers steering only after the active provider advertises it", () => {
		const base: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Build", turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
		];
		expect(toSnapshot(session, base).capabilities).toEqual([]);
		expect(toSnapshot(session, [...base, {
			sessionId: session.id, sequence: 3, type: "chat.turn_capabilities", payload: { turnId: "turn-1", steering: true }, createdAt: session.updatedAt,
		}]).capabilities).toEqual(["steer"]);
	});
});

describe("what this device sends, from the keypress", () => {
	const at = (sequence: number, type: string, payload: Record<string, unknown>): CloudCpClientEvent =>
		({ sessionId: session.id, sequence, type, payload, createdAt: new Date().toISOString() });
	const message = (sequence: number, turnId: string, text: string, more = {}) => at(sequence, "chat.user_message", { turnId, text, authorUserId: "user-1", ...more });
	const idle = [message(1, "turn-0", "Set up"), at(2, "chat.turn_started", { turnId: "turn-0" }), at(3, "chat.turn_completed", { turnId: "turn-0" })];
	const busy = [message(1, "turn-1", "Refactor"), at(2, "chat.turn_started", { turnId: "turn-1" }), at(3, "chat.turn_capabilities", { turnId: "turn-1", steering: true })];
	const eventsKey = ["cloud-chat-events", "org-1", session.id];
	const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
	const items = () => props().snapshot.items as ConversationItem[];
	const mine = (text: string) => items().filter((item) => item.kind === "message" && item.role === "user" && item.text === text);
	const steers = () => items().flatMap((item) => item.kind === "activity" && item.detail?.event === "steer" ? [{ id: item.id, turnId: item.turnId, text: item.detail.text, pending: item.detail.pending === true }] : []);
	const stateOf = (turnId: string | undefined) => props().snapshot.turns.find((turn: { id: string }) => turn.id === turnId)?.state;
	const mount = async (events: CloudCpClientEvent[], features = ["queued-steer", "queued-steer-attachments"]) => {
		cloudSetup.features = features;
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events, hasMore: false, nextAfter: events.length, hasOlder: false, nextBefore: 1 });
		cloudMocks.chatProps.mockClear();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const view = render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(items()).not.toHaveLength(0));
		cloudMocks.listChatEvents.mockReset().mockReturnValue(new Promise(() => {}));
		const deliver = (...more: CloudCpClientEvent[]) => act(async () => {
			queryClient.setQueryData<CloudCpClientEvent[]>(eventsKey, (held = []) => [...held, ...more]);
			await new Promise((resolve) => setTimeout(resolve));
		});
		return { queryClient, view, deliver };
	};
	const answers = <T,>(mock: ReturnType<typeof vi.fn>) => {
		const pending: { resolve: (value: T) => void; reject: (error: unknown) => void }[] = [];
		mock.mockReset().mockImplementation(() => new Promise((resolve, reject) => pending.push({ resolve, reject })));
		return pending;
	};
	const run = async (action: () => Promise<unknown>) => {
		let outcome: Promise<unknown> = Promise.resolve();
		await act(async () => { outcome = action().catch((error: unknown) => error); });
		return { outcome };
	};
	afterEach(() => { cloudSetup.features = []; });

	it.each(["before", "with", "after"])("shows a message once when its event arrives %s the response", async (order) => {
		const { deliver } = await mount(idle);
		const [sent, event] = [answers<unknown>(cloudMocks.sendSessionMessage), message(4, "turn-2", "Go on")];
		await run(() => props().onSend("Go on", undefined, "client-1"));
		await waitFor(() => expect(mine("Go on")).toHaveLength(1));
		expect(mine("Go on")[0]).toMatchObject({ clientMessageId: "client-1", delivery: "sending" });
		expect(stateOf(mine("Go on")[0].turnId)).toBe("running");
		if (order === "before") await deliver(event);
		expect(mine("Go on")).toHaveLength(1);
		await act(async () => { sent[0].resolve({ event }); });
		expect(mine("Go on")).toHaveLength(1);
		if (order !== "before") await deliver(event);
		expect(mine("Go on")).toEqual([expect.objectContaining({ id: "cloud-event-4", clientMessageId: "client-1", turnId: "turn-2", delivery: "accepted" })]);
	});

	it("queues messages sent while a turn runs, in the order they were sent, and drops one that was refused", async () => {
		const { deliver } = await mount(busy);
		const sent = answers<unknown>(cloudMocks.sendSessionMessage);
		await run(() => props().onSend("First", undefined, "client-1"));
		await run(() => props().onSend("Second", undefined, "client-2"));
		const queued = () => items().filter((item) => item.kind === "message" && stateOf(item.turnId) === "queued").map((item) => item.kind === "message" && item.text);
		await waitFor(() => expect(queued()).toEqual(["First", "Second"]));
		await act(async () => { sent[0].resolve({ event: message(4, "turn-2", "First") }); });
		await deliver(message(4, "turn-2", "First"));
		expect(queued()).toEqual(["First", "Second"]);
		await act(async () => { sent[1].reject(new CloudCpError("Too long.", { status: 422, code: "VALIDATION_ERROR", requestId: "req-1" })); });
		await waitFor(() => expect(queued()).toEqual(["First"]));
	});

	it("keeps a teammate's message with the same words apart from one on its way", async () => {
		const { deliver } = await mount(idle);
		answers(cloudMocks.sendSessionMessage);
		await run(() => props().onSend("Ship it", undefined, "client-1"));
		await waitFor(() => expect(mine("Ship it")).toHaveLength(1));
		await deliver(at(4, "chat.user_message", { turnId: "turn-9", text: "Ship it", authorUserId: "user-2", authorName: "Sam" }));
		expect(mine("Ship it").map((item) => item.kind === "message" && [item.authorName, item.clientMessageId])).toEqual([["Sam", undefined], [undefined, "client-1"]]);
	});

	it("shows a message sent as another session was opened when that session is opened again", async () => {
		const { queryClient, view } = await mount(idle);
		answers(cloudMocks.sendSessionMessage);
		await run(() => props().onSend("Go on", undefined, "client-1"));
		await waitFor(() => expect(mine("Go on")).toHaveLength(1));
		const show = (id: string) => view.rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, id, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		show("session-2");
		expect(mine("Go on")).toHaveLength(0);
		show(session.id);
		expect(mine("Go on")).toHaveLength(1);
	});

	it("wakes a paused session with a message that shows as the request being worked on, not as queued", () => {
		const paused = { ...session, runtimeConnected: false, cloud: { orgId: "org-1", desiredState: "paused", observedState: "stopped" } } as WorkspaceSession;
		const log = withCloudSends(idle, [{ clientMessageId: "client-1", kind: "message", payload: { text: "Go on" }, createdAt: new Date().toISOString(), after: 3, wakes: true }], "user-1");
		expect(toSnapshot(paused, log.events, "user-1", log).turns.at(-1)).toMatchObject({ state: "running", unclaimed: true });
		expect(toSnapshot(paused, log.events, "user-1", { sentIds: log.sentIds }).turns.at(-1)?.state).toBe("queued");
	});

	it("shows a steer in its turn as pending until the agent takes it, in the same row", async () => {
		const { deliver } = await mount(busy);
		const sent = answers<unknown>(cloudMocks.steerTurn);
		const { outcome } = await run(() => props().onSteer("Keep the names", undefined, "client-1", false, [{ kind: "person", id: "user-2", name: "Sam" }]));
		await waitFor(() => expect(steers()).toEqual([{ id: "cloud-steer-client-1", turnId: "turn-1", text: "Keep the names", pending: true }]));
		expect(props().steerOutcomes.has("client-1")).toBe(false);
		const requested = { turnId: "turn-1", text: "Keep the names", clientMessageId: "client-1", authorUserId: "user-1" };
		await act(async () => { sent[0].resolve({ event: at(4, "chat.turn_steer_requested", requested) }); });
		expect(await outcome).toEqual({ status: "accepted", pending: true });
		expect(steers()).toHaveLength(1);
		expect(steers()[0].pending).toBe(true);
		expect(props().steerOutcomes.get("client-1")).toEqual({ state: "pending" });
		await deliver(at(4, "chat.turn_steer_requested", requested));
		expect(steers()).toHaveLength(1);
		await deliver(at(5, "chat.turn_steered", requested));
		expect(steers()).toEqual([{ id: "cloud-steer-client-1", turnId: "turn-1", text: "Keep the names", pending: false }]);
		expect(props().steerOutcomes.get("client-1")).toEqual({ state: "steered" });
	});

	it("does not call a steer unanswered from a cached log until the chat has caught up", async () => {
		const { queryClient, view, deliver } = await mount(busy);
		const requested = { turnId: "turn-1", text: "Keep the names", clientMessageId: "client-1" };
		const old = new Date(Date.now() - 2 * QUEUED_STEER_STALE_MS).toISOString();
		await deliver({ ...at(4, "chat.turn_steer_requested", requested), createdAt: old });
		view.unmount();
		let answer: (page: unknown) => void = () => {};
		cloudMocks.listChatEvents.mockReset().mockReturnValue(new Promise((resolve) => { answer = resolve; }));
		cloudMocks.chatProps.mockClear();
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(props().steerOutcomes.get("client-1")).toEqual({ state: "pending" }));
		expect(props().steerHistoryRead).toBe(false);
		await act(async () => { answer({ events: [at(5, "chat.turn_steered", requested)], hasMore: false, nextAfter: 5 }); });
		await waitFor(() => expect(props().steerHistoryRead).toBe(true));
		expect(cloudMocks.chatProps.mock.calls.some(([given]) => given.steerOutcomes.get("client-1")?.state === "failed")).toBe(false);
		expect(props().steerOutcomes.get("client-1")).toEqual({ state: "steered" });
	});

	it("reads its history anew each time a session is shown, its recent half hour included, before giving up on a steer", async () => {
		const { queryClient, view } = await mount(idle);
		const show = (id: string) => view.rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, id, cloud: { orgId: "org-1" } }} /></QueryClientProvider>);
		await waitFor(() => expect(props().steerHistoryRead).toBe(true));
		show("session-2");
		await waitFor(() => expect(props().steerHistoryRead).toBe(false));
		const answers: ((page: unknown) => void)[] = [];
		cloudMocks.listChatEvents.mockReset().mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
		queryClient.removeQueries({ queryKey: eventsKey });
		cloudMocks.chatProps.mockClear();
		show(session.id);
		await waitFor(() => expect(answers).toHaveLength(1));
		await act(async () => { answers[0]!({ events: [message(40, "turn-9", "Later")], hasMore: false, nextAfter: 40, hasOlder: true, nextBefore: 40 }); });
		await waitFor(() => expect(answers).toHaveLength(2));
		expect(cloudMocks.chatProps.mock.calls.every(([given]) => given.steerHistoryRead === false)).toBe(true);
		await act(async () => { answers[1]!({ events: idle, hasMore: false, nextAfter: 3, hasOlder: false, nextBefore: 1 }); });
		await waitFor(() => expect(props().steerHistoryRead).toBe(true));
	});

	it("takes a steer the agent refused, or that its turn outran, out of the turn and says why", async () => {
		const { deliver } = await mount(busy);
		const requested = { turnId: "turn-1", text: "Keep the names", clientMessageId: "client-1" };
		const event = at(4, "chat.turn_steer_requested", requested);
		await deliver(event);
		expect(steers()).toHaveLength(1);
		await deliver(at(5, "chat.turn_steer_failed", { ...requested, error: "The turn ended." }), at(6, "chat.turn_interrupted", { turnId: "turn-1" }));
		expect(steers()).toEqual([]);
		expect(props().steerOutcomes.get("client-1")).toEqual({ state: "failed", reason: "The turn ended." });
		const answered = cloudSteerOutcomes([event], Date.parse(event.createdAt) + QUEUED_STEER_STALE_MS);
		expect(answered.get("client-1")).toEqual({ state: "failed", reason: "chat.draft.steerNoAnswer" });
	});

	it("moves a queued message into the turn as its Steer is pressed, and back to the queue when it fails", async () => {
		const { deliver } = await mount([...busy, message(4, "turn-2", "Keep the names")]);
		const sent = answers(cloudMocks.steerQueuedMessage);
		const { outcome } = await run(() => props().onPromoteQueuedTurn("turn-2"));
		await waitFor(() => expect(steers()).toEqual([{ id: "cloud-steer-turn-2", turnId: "turn-1", text: "Keep the names", pending: true }]));
		expect(mine("Keep the names")).toEqual([]);
		await act(async () => { sent[0].reject(new CloudCpError("No.", { status: 409, code: "TURN_NOT_STEERABLE", requestId: "req-1" })); });
		expect(await outcome).toMatchObject({ message: expect.stringContaining("back in the queue") });
		await waitFor(() => expect(mine("Keep the names")).toHaveLength(1));
		expect(steers()).toEqual([]);
		const requested = { turnId: "turn-1", queuedTurnId: "turn-2", text: "Keep the names", clientMessageId: "key-2" };
		await deliver(at(5, "chat.turn_steer_requested", requested));
		expect(steers()[0].pending).toBe(true);
		await deliver(at(6, "chat.turn_steered", requested), at(7, "chat.turn_interrupted", { turnId: "turn-2", reason: "steered" }));
		expect(steers()).toEqual([{ id: "cloud-steer-turn-2", turnId: "turn-1", text: "Keep the names", pending: false }]);
	});

	it("shows a steer with files in the turn throughout, never in the queue", async () => {
		const { deliver } = await mount(busy);
		const sent = answers<unknown>(cloudMocks.sendSessionMessage);
		const files = [{ id: "file-1", fileName: "shot.png", contentType: "image/png", size: 0 }];
		const { outcome } = await run(() => props().onSteer(`Look\n\nAttached files (read these files in the workspace):\n- ${cloudAttachmentReference(files[0])}`, undefined, "client-1"));
		const shown = () => {
			expect(mine("Look")).toEqual([]);
			expect(steers()).toEqual([{ id: "cloud-steer-client-1", turnId: "turn-1", text: "Look", pending: true }]);
			expect(items().at(-1)).toMatchObject({ detail: { cloudAttachments: files } });
		};
		await waitFor(shown);
		await deliver(message(4, "turn-2", "Look", { attachments: files }));
		shown();
		await act(async () => { sent[0].resolve({ event: message(4, "turn-2", "Look") }); });
		expect(await outcome).toEqual({ status: "accepted", queuedTurnId: "turn-2" });
		shown();
	});

	it("steers a reply with its quote as a message steered in from the queue, as a local chat steers it", async () => {
		const { deliver } = await mount(busy);
		expect(props().snapshot.supportsSteerExcerpts).toBe(true);
		const sent = answers<unknown>(cloudMocks.sendSessionMessage);
		const excerpt = { id: "ex-1", order: 0, conversationId: `cloud:${session.id}`, messageId: "m-1", revision: 1, text: "the cache", role: "assistant" as const };
		const { outcome } = await run(() => props().onSteer("Explain this", undefined, "client-1", false, undefined, [excerpt]));
		await waitFor(() => expect(cloudMocks.sendSessionMessage).toHaveBeenCalledTimes(1));
		const [, , body, options] = cloudMocks.sendSessionMessage.mock.calls[0];
		expect(body.text).toContain("Selected text:\n---\nthe cache");
		expect(body).toMatchObject({ displayText: "Explain this", content: [expect.objectContaining({ type: "excerpt", text: "the cache" })] });
		expect(options).toEqual({ idempotencyKey: "client-1" });
		expect(cloudMocks.steerTurn).not.toHaveBeenCalled();
		await act(async () => { sent[0].resolve({ event: message(4, "turn-2", "Explain this") }); });
		expect(await outcome).toEqual({ status: "accepted", queuedTurnId: "turn-2" });
		const quote = [{ type: "excerpt", text: "the cache", annotationId: "bot-reply:m-1", comment: "why?" }];
		const steered = { turnId: "turn-1", queuedTurnId: "turn-2", text: body.text, clientMessageId: "key-2" };
		await deliver(message(4, "turn-2", body.text, { displayText: "Explain this", content: quote }),
			at(5, "chat.turn_steer_requested", steered), at(6, "chat.turn_steered", steered), at(7, "chat.turn_interrupted", { turnId: "turn-2", reason: "steered" }));
		expect(steers()).toEqual([{ id: "cloud-steer-client-1", turnId: "turn-1", text: "Explain this", pending: false }]);
		expect(items().find((item) => item.id === "cloud-steer-client-1")).toMatchObject({ detail: { content: [expect.objectContaining({ type: "excerpt", text: "the cache", excerpt: expect.objectContaining({ reference: expect.objectContaining({ id: "bot-reply:m-1", comment: "why?" }) }) })] } });
	});

	it("queues a saved reply with its quote where the control plane cannot steer it from the queue, and refuses a first attempt it rejects", async () => {
		await mount(busy, []);
		const sent = answers<unknown>(cloudMocks.sendSessionMessage);
		const excerpt = { id: "ex-1", order: 0, conversationId: `cloud:${session.id}`, messageId: "m-1", revision: 1, text: "the cache", role: "assistant" as const };
		const first = await run(() => props().onSteer("Explain this", undefined, "client-1", true, undefined, [excerpt]));
		await waitFor(() => expect(cloudMocks.sendSessionMessage).toHaveBeenCalledTimes(1));
		expect(cloudMocks.sendSessionMessage.mock.calls[0][2]).toMatchObject({ displayText: "Explain this", content: [expect.objectContaining({ type: "excerpt" })] });
		expect(cloudMocks.steerTurn).not.toHaveBeenCalled();
		await act(async () => { sent[0].resolve({ event: message(4, "turn-2", "Explain this") }); });
		expect(await first.outcome).toEqual({ status: "accepted" });
		const second = await run(() => props().onSteer("Explain this", undefined, "client-2", false, undefined, [excerpt]));
		await waitFor(() => expect(sent).toHaveLength(2));
		await act(async () => { sent[1].reject(new CloudCpError("Too long.", { status: 422, code: "validation_error", requestId: "req-1" })); });
		expect(await second.outcome).toEqual({ status: "not-accepted", reason: "Too long." });
		const retry = await run(() => props().onSteer("Explain this", undefined, "client-3", true, undefined, [excerpt]));
		await waitFor(() => expect(sent).toHaveLength(3));
		await act(async () => { sent[2].reject(new CloudCpError("Changed.", { status: 422, code: "validation_error", requestId: "req-2" })); });
		expect(await retry.outcome).toMatchObject({ message: "Changed." });
	});

	it("shows a message whose files are still uploading, and takes it back if they fail", async () => {
		await mount(busy);
		let drop: () => void = () => {};
		const preview = { text: "Look", files: [{ id: "f", name: "shot.png", mimeType: "image/png" }], steer: false };
		await act(async () => { drop = props().onPrepareSend("client-1", preview); });
		await waitFor(() => expect(mine("Look")).toEqual([expect.objectContaining({ cloudAttachments: [expect.objectContaining({ fileName: "shot.png" })] })]));
		await act(async () => { drop(); });
		await waitFor(() => expect(mine("Look")).toEqual([]));
	});
});

describe("cloudStartupChecklist", () => {
	it("shows no checklist while a new Freestyle session's worker connects: its composer shimmers instead", () => {
		const starting = { ...session, mode: "chat" as const, runtimeConnected: false, cloud: { orgId: "org-1", sandboxProvider: "freestyle", desiredState: "running", observedState: "bootstrapping" } };
		expect(cloudStartupChecklist(starting, [], undefined, false)).toBeUndefined();
	});

	it("keeps a failed checkout's detail apart from its message, so git's output shows as printed", () => {
		const detail = "fatal: Unable to create '/workspace/repository/.git/index.lock': File exists.\n\nRepository state:\n/workspace/repository: on main";
		const failed = cloudStartupChecklist(session, [], {
			phase: "failed", code: "repository_checkout_failed", at: "2026-11-28T10:00:00Z",
			message: "A git lock file was left behind by an interrupted git command, and AO couldn't remove it.", detail,
		}, false);
		expect(failed).toMatchObject({
			provisionState: "failed",
			provisionError: "A git lock file was left behind by an interrupted git command, and AO couldn't remove it.",
			provisionErrorDetail: detail,
		});
		expect(failed?.provisionSteps?.find((step) => step.id === "worktree")?.status).toBe("running");
		const withoutDetail = cloudStartupChecklist(session, [], { phase: "failed", code: "agent_start_failed", at: "2026-11-28T10:00:00Z", message: "AO couldn't start the coding agent." }, false);
		expect(withoutDetail).not.toHaveProperty("provisionErrorDetail");
	});
});

describe("CloudSessionChatSurface opening brief", () => {
	const cloudSession = { ...session, runtimeConnected: false, cloud: { orgId: "org-1", permissionMode: "trusted" } } as WorkspaceSession;
	const seeded = () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(["cloud-opening", "org-1", "session-1"], { clientMessageId: "req-1", text: "Fix the bug", createdAt: "2026-11-02T00:00:00Z" });
		return queryClient;
	};
	const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
	beforeEach(() => {
		localStorage.clear();
		cloudMocks.chatProps.mockClear();
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.listUserAgentModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.resumeSession.mockReset().mockResolvedValue({});
	});

	it("shows the brief this device started the session with from the first frame, before the chat read lands", () => {
		cloudMocks.listChatEvents.mockReset().mockReturnValue(new Promise(() => {}));
		render(<QueryClientProvider client={seeded()}><CloudSessionChatSurface session={cloudSession} /></QueryClientProvider>);
		expect(props().localEchos).toEqual([{ clientMessageId: "req-1", text: "Fix the bug", createdAt: "2026-11-02T00:00:00Z", opening: true }]);
		expect(props().openingStartedAt).toBe("2026-11-02T00:00:00Z");
	});

	it("drops the brief once the control plane's chat holds the first message, so it shows once", async () => {
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [
			{ sequence: 1, type: "chat.user_message", sessionId: "session-1", createdAt: "2026-11-02T00:00:01Z", payload: { text: "Fix the bug" } },
		], hasMore: false, nextAfter: 1 });
		render(<QueryClientProvider client={seeded()}><CloudSessionChatSurface session={cloudSession} /></QueryClientProvider>);
		await waitFor(() => expect(props().snapshot.items.filter((item: { kind: string; role?: string }) => item.kind === "message" && item.role === "user")).toHaveLength(1));
		expect(props().localEchos).toBeUndefined();
		// The start is still timed from the send until the first turn settles.
		expect(props().openingStartedAt).toBe("2026-11-02T00:00:00Z");
	});

	it("forgets the brief once the first turn settled", async () => {
		const queryClient = seeded();
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [
			{ sequence: 1, type: "chat.user_message", sessionId: "session-1", createdAt: "2026-11-02T00:00:01Z", payload: { text: "Fix the bug" } },
			{ sequence: 2, type: "chat.turn_started", sessionId: "session-1", createdAt: "2026-11-02T00:00:05Z", payload: { turnId: "turn-1" } },
			{ sequence: 3, type: "chat.turn_completed", sessionId: "session-1", createdAt: "2026-11-02T00:00:09Z", payload: { turnId: "turn-1" } },
		], hasMore: false, nextAfter: 3 });
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...cloudSession, runtimeConnected: true }} /></QueryClientProvider>);
		await waitFor(() => expect(queryClient.getQueryData(["cloud-opening", "org-1", "session-1"])).toBeUndefined());
	});
});


describe("CloudSessionChatSurface in Orchestrator V2", () => {
	it("names the wake turns whose prompts its filter drops, so the chat hides their raw replies", async () => {
		const event = (sequence: number, type: string, payload: object) => ({ sequence, type, sessionId: "session-1", createdAt: "2026-11-02T00:00:01Z", payload });
		cloudMocks.chatProps.mockClear();
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [
			event(1, "chat.user_message", { text: "Hi", turnId: "mine", authorUserId: "user-1" }),
			event(2, "chat.user_message", { text: "Why you woke: CI", turnId: "wake", origin: "automation" }),
			event(3, "chat.assistant_delta", { turnId: "wake", itemId: "a", text: "CI is green." }),
		], hasMore: false, nextAfter: 3 });
		const orchestrator = { ...session, kind: "orchestrator", cloud: { orgId: "org-1", permissionMode: "trusted", orchestratorV2: true } } as WorkspaceSession;
		const { botChatItems } = await import("../../lib/bot-chat");
		render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			<CloudSessionChatSurface session={orchestrator} itemFilter={botChatItems} />
		</QueryClientProvider>);
		const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
		await waitFor(() => expect([...props().wakeTurnIds]).toEqual(["wake"]));
		expect(props().snapshot.items.map((item: { turnId?: string; role?: string }) => [item.turnId, item.role])).toEqual([["mine", "user"], ["wake", "assistant"]]);
	});

	it.each(["bot", "session"])("tells Cloud the newest reply it shows is read on a %s page, once its history is there and no file covers it", async (page) => {
		const event = (sequence: number, type: string, payload: object) => ({ sequence, type, sessionId: "session-1", createdAt: `2026-11-02T00:00:0${sequence}Z`, payload });
		const attended = vi.spyOn(window.ao!.attention, "get").mockResolvedValue(true);
		onTestFinished(() => attended.mockRestore());
		cloudMocks.markSessionRead.mockClear();
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		let load = (_page: unknown) => {};
		cloudMocks.listChatEvents.mockReset().mockReturnValue(new Promise((resolve) => { load = resolve; }));
		const orchestrator = { ...session, kind: "orchestrator", cloud: { orgId: "org-1", permissionMode: "trusted", orchestratorV2: true } } as WorkspaceSession;
		const { botChatItems } = await import("../../lib/bot-chat");
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const chat = (covered: boolean) => <QueryClientProvider client={queryClient}>
			<CloudSessionChatSurface session={orchestrator} itemFilter={page === "bot" ? botChatItems : undefined} reportsRead workspaceFileActive={covered} />
		</QueryClientProvider>;
		const { rerender } = render(chat(true));
		await act(async () => {});
		expect(cloudMocks.markSessionRead).not.toHaveBeenCalled();
		await act(async () => load({ events: [
			event(1, "chat.user_message", { text: "Hi", turnId: "mine", authorUserId: "user-1" }),
			event(2, "chat.assistant_delta", { turnId: "mine", itemId: "a", text: "Hello." }),
			event(3, "chat.user_message", { text: "Why you woke: CI", turnId: "wake", origin: "automation" }),
			event(4, "chat.assistant_delta", { turnId: "wake", itemId: "b", text: "Nothing to say." }),
			event(5, "chat.turn_completed", { turnId: "wake" }),
		], hasMore: false, nextAfter: 5 }));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items).toHaveLength(page === "bot" ? 3 : 4));
		expect(cloudMocks.markSessionRead).not.toHaveBeenCalled();
		rerender(chat(false));
		await waitFor(() => expect(cloudMocks.markSessionRead).toHaveBeenCalledTimes(1));
		expect(cloudMocks.markSessionRead).toHaveBeenCalledWith("org-1", session.id, "2026-11-02T00:00:02.000Z");
	});

	it("does not tell Cloud a wake's reply is read while the page with its prompt is still loading", async () => {
		const event = (sequence: number, type: string, payload: object) => ({ sequence, type, sessionId: "session-1", createdAt: `2026-11-02T00:00:0${sequence}Z`, payload });
		const attended = vi.spyOn(window.ao!.attention, "get").mockResolvedValue(true);
		onTestFinished(() => attended.mockRestore());
		cloudMocks.markSessionRead.mockClear();
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		let loadOlder = (_page: unknown) => {};
		cloudMocks.listChatEvents.mockReset()
			.mockResolvedValueOnce({ events: [
				event(4, "chat.assistant_delta", { turnId: "wake", itemId: "b", text: "Nothing to say." }),
				event(5, "chat.turn_completed", { turnId: "wake" }),
			], hasMore: false, nextAfter: 5, hasOlder: true, nextBefore: 4 })
			.mockReturnValueOnce(new Promise((resolve) => { loadOlder = resolve; }))
			.mockResolvedValue({ events: [], hasMore: false, nextAfter: 5, hasOlder: false, nextBefore: 1 });
		const orchestrator = { ...session, kind: "orchestrator", cloud: { orgId: "org-1", permissionMode: "trusted", orchestratorV2: true } } as WorkspaceSession;
		render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><CloudSessionChatSurface session={orchestrator} reportsRead /></QueryClientProvider>);
		await waitFor(() => expect(cloudMocks.listChatEvents).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items).toHaveLength(1));
		await act(async () => {});
		expect(cloudMocks.markSessionRead).not.toHaveBeenCalled();
		await act(async () => loadOlder({ events: [
			event(1, "chat.user_message", { text: "Hi", turnId: "mine", authorUserId: "user-1" }),
			event(2, "chat.assistant_delta", { turnId: "mine", itemId: "a", text: "Hello." }),
			event(3, "chat.user_message", { text: "Why you woke: CI", turnId: "wake", origin: "automation" }),
		], hasMore: false, nextAfter: 3, hasOlder: false, nextBefore: 1 }));
		await waitFor(() => expect(cloudMocks.markSessionRead).toHaveBeenCalledTimes(1));
		expect(cloudMocks.markSessionRead).toHaveBeenCalledWith("org-1", session.id, "2026-11-02T00:00:02.000Z");
	});

	it.each([[false, undefined], [true, "2026-11-02T00:00:04.000Z"]])("tells Cloud nothing about replies a chat moved out of its terminal leaves out (replied since: %s)", async (replied, readUpTo) => {
		const event = (sequence: number, type: string, payload: object) => ({ sequence, type, sessionId: "session-1", createdAt: `2026-11-02T00:00:0${sequence}Z`, payload });
		const attended = vi.spyOn(window.ao!.attention, "get").mockResolvedValue(true);
		onTestFinished(() => attended.mockRestore());
		cloudMocks.markSessionRead.mockClear();
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [
			event(1, "chat.user_message", { text: "Hi", turnId: "old", authorUserId: "user-1" }),
			event(2, "chat.assistant_delta", { turnId: "old", itemId: "a", text: "Said in the terminal." }),
			event(3, "chat.activity", { activity: { id: "moved", kind: "system", status: "completed", summary: "x", detail: { event: "orchestrator.v2" } } }),
			...(replied ? [event(4, "chat.assistant_delta", { turnId: "new", itemId: "b", text: "Hello from Chat." })] : []),
		], hasMore: false, nextAfter: 4 });
		const orchestrator = { ...session, kind: "orchestrator", cloud: { orgId: "org-1", permissionMode: "trusted", orchestratorV2: true } } as WorkspaceSession;
		const { botChatItems } = await import("../../lib/bot-chat");
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const chat = (arrival?: () => Promise<void>) => <QueryClientProvider client={queryClient}>
			<CloudSessionChatSurface session={orchestrator} itemFilter={botChatItems} reportsRead arrival={arrival} movedAt="2026-11-02T00:00:03Z" />
		</QueryClientProvider>;
		const { rerender } = render(chat(async () => {}));
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].historyPending).toBe(false));
		await act(async () => {});
		expect(cloudMocks.markSessionRead).not.toHaveBeenCalled();
		rerender(chat());
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].snapshot.items).toHaveLength(replied ? 1 : 0));
		await act(async () => {});
		expect(cloudMocks.markSessionRead.mock.calls).toEqual(readUpTo ? [["org-1", session.id, readUpTo]] : []);
	});
});

describe("CloudSessionChatSurface palette jump", () => {
	const props = () => cloudMocks.chatProps.mock.lastCall?.[0];
	const sessionA = { ...session, id: "session-a", cloud: { orgId: "org-1" } } satisfies WorkspaceSession;
	const sessionB = { ...session, id: "session-b", cloud: { orgId: "org-1" } } satisfies WorkspaceSession;
	beforeEach(() => {
		useUiStore.setState({ chatMessageFocusRequest: null });
		cloudMocks.chatProps.mockReset();
		cloudMocks.listChatModels.mockResolvedValue({ models: [] });
		cloudMocks.listChatEvents.mockReset().mockImplementation(async (_orgId: string, sessionId: string) => ({ events: [
			{ sessionId, sequence: 1, type: "chat.user_message", payload: { text: `hello from ${sessionId}`, turnId: "turn-1" }, createdAt: session.updatedAt },
		], hasMore: false, nextAfter: 1 }));
	});
	function jumpToB() {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={sessionB} /></QueryClientProvider>);
		act(() => useUiStore.getState().requestChatMessageFocus(sessionUiKey(sessionB.id), "cloud-user-turn-1", "hello"));
		return { ...view, queryClient };
	}

	it("never hands one session's palette target to the next session the surface shows", async () => {
		const { rerender, queryClient } = jumpToB();
		await waitFor(() => expect(props().annotationNavigationRequest).toMatchObject({ messageId: "cloud-user-turn-1", text: "hello" }));
		// The surface stays mounted from session to session; A must not get B's target.
		rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={sessionA} /></QueryClientProvider>);
		expect(props().annotationNavigationRequest).toBeUndefined();
		rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={sessionA} /></QueryClientProvider>);
		expect(props().annotationNavigationRequest).toBeUndefined();
	});

	it("drops a palette target once the chat applied it, so a later mount never replays it", async () => {
		const { rerender, queryClient } = jumpToB();
		await waitFor(() => expect(props().annotationNavigationRequest).toBeDefined());
		const { id } = props().annotationNavigationRequest;
		act(() => props().onAnnotationNavigationHandled?.(id));
		expect(props().annotationNavigationRequest).toBeUndefined();
		rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={sessionA} /></QueryClientProvider>);
		rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={sessionB} /></QueryClientProvider>);
		expect(props().annotationNavigationRequest).toBeUndefined();
	});
});

 it("delivers frozen excerpts independently of Cloud source history", () => {
	const ref = { id: "quote", conversationId: "cloud", messageId: "deleted", revision: 9, role: "assistant" as const, text: "selected", snapshot: { version: 1, rawText: "**selected**", captureMode: "exact" as const } };
	const text = cloudExcerptText([ref], { items: [] });
	expect(text).toContain("**selected**");
	expect(text).toContain("Selected text:\n---\nselected");
	expect(cloudAnnotationContent([ref])[0].snapshot).toEqual(ref.snapshot);
 });

describe("Cloud excerpt display snapshots", () => {
	it("omits repeated background turns from eight excerpts without changing the captures", () => {
		const excerpt = capturedCloudExcerpt();
		const original = structuredClone(excerpt);
		const refs = Array.from({ length: 8 }, (_, index) => ({ ...excerpt, id: `excerpt-${index}`, order: index }));
		const content = cloudAnnotationContent(refs);
		for (const [index, block] of content.entries()) {
			expect(block.annotationId).toBe(`excerpt-${index}`);
			expect(block.sourceRevision).toBe(0);
			expect(block.snapshot).not.toHaveProperty("turn");
			expect({ ...block.snapshot, turn: original.snapshot!.turn }).toEqual(original.snapshot);
		}
		expect(excerpt).toEqual(original);
		const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
		const full = content.map(block => ({ ...block, snapshot: excerpt.snapshot }));
		const removedBytes = bytes(full) - bytes(content);
		// The only JSON removed per reference is the comma and the turn property.
		expect(removedBytes).toBe(8 * (bytes({ turn: excerpt.snapshot!.turn }) - 1));
		expect(removedBytes).toBeGreaterThan(48_000);
	});

	it.each(["legacy", "no-turn", "omitted", "diagram"])("preserves %s metadata and supports old transcript events", (kind) => {
		const excerpt = capturedCloudExcerpt();
		if (kind === "legacy") delete excerpt.snapshot;
		else if (kind === "no-turn") delete excerpt.snapshot!.turn;
		else if (kind === "omitted") {
			delete excerpt.snapshot!.turn;
			excerpt.snapshot!.contextOmitted = true;
		} else {
			excerpt.text = "";
			const rawText = "```mermaid\nflowchart LR; A-->B\n```";
			excerpt.snapshot = { ...excerpt.snapshot!, rawText, captureMode: "block", containsFlowchart: true, badgeOnly: true,
				sourceRange: { start: 0, end: rawText.length, offsetUnit: "utf-16" }, diagramRange: { start: 0, end: rawText.length, offsetUnit: "utf-16" } };
		}
		const original = structuredClone(excerpt);
		const display = cloudAnnotationContent([excerpt])[0];
		if (display.snapshot) expect(display.snapshot).not.toHaveProperty("turn");
		if (original.snapshot?.turn) expect({ ...display.snapshot, turn: original.snapshot.turn }).toEqual(original.snapshot);
		else expect(display.snapshot).toEqual(original.snapshot);
		const projected = toSnapshot(session, [{ sessionId: session.id, sequence: 1, type: "chat.user_message",
			payload: { text: "Explain", content: [{ ...display, snapshot: original.snapshot }] }, createdAt: session.updatedAt }]);
		expect(projected.items[0]).toMatchObject({ content: [{ text: excerpt.text, snapshot: original.snapshot }] });
		expect(excerpt).toEqual(original);
	});
});

describe("toSnapshot agent switches", () => {
	it("draws chat.agent_switched as the Switched line a local switch draws", () => {
		const events = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "hi", turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 3, type: "chat.turn_completed", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 4, type: "chat.agent_switched", createdAt: session.updatedAt,
				payload: { transitionId: "t-1", sourceHarness: "codex", targetHarness: "claude-code", sourceModel: "gpt-5", targetModel: "claude-opus-4-5", targetReasoningEffort: "high", resumed: false } },
		] as CloudCpClientEvent[];
		const marker = toSnapshot(session, events).items.find((item) => item.kind === "activity" && item.detail?.event === "provider_switch");
		expect(marker).toMatchObject({
			id: "cloud-agent-switched-t-1", sequence: 4,
			detail: { event: "provider_switch", sourceHarness: "codex", targetHarness: "claude-code", sourceModel: "gpt-5", targetModel: "claude-opus-4-5", targetEffort: "high" },
		});
	});

	it("does not present a rolled-back transition as two successful switches on reopen", () => {
		const events = [
			{ sourceHarness: "codex", targetHarness: "claude-code" },
			{ sourceHarness: "claude-code", targetHarness: "codex" },
		].map((pair, index) => ({ sessionId: session.id, sequence: index + 1, type: "chat.agent_switched",
			createdAt: session.updatedAt, payload: { transitionId: "rollback", ...pair } }));
		expect(toSnapshot(session, events).items).toEqual([]);
	});

	it("draws the Switched line above the message the switch held for the new agent", () => {
		const events = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "first", turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 3, type: "chat.turn_completed", payload: { turnId: "turn-1" }, createdAt: session.updatedAt },
			// Sent while the switch ran: recorded before the switch commits, answered after.
			{ sessionId: session.id, sequence: 4, type: "chat.user_message", payload: { text: "held", turnId: "turn-2" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 5, type: "chat.agent_switched", createdAt: session.updatedAt,
				payload: { transitionId: "t-1", sourceHarness: "claude-code", targetHarness: "codex", resumed: false } },
			{ sessionId: session.id, sequence: 6, type: "chat.turn_started", payload: { turnId: "turn-2" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 7, type: "chat.assistant_delta", payload: { turnId: "turn-2", text: "answer" }, createdAt: session.updatedAt },
			{ sessionId: session.id, sequence: 8, type: "chat.turn_completed", payload: { turnId: "turn-2" }, createdAt: session.updatedAt },
		] as CloudCpClientEvent[];
		const items = toSnapshot(session, events).items;
		const marker = items.findIndex((item) => item.kind === "activity" && item.detail?.event === "provider_switch");
		const held = items.findIndex((item) => item.kind === "message" && item.role === "user" && item.text === "held");
		const first = items.findIndex((item) => item.kind === "message" && item.role === "user" && item.text === "first");
		expect(first).toBeLessThan(marker);
		expect(marker).toBeLessThan(held);
		expect(items[marker].sequence).toBeLessThan(items[held].sequence);
	});
});

// A worker takes a turn as soon as it connects, then checks out the project,
// runs Setup and starts the agent before the agent opens the turn. Until then
// the turn is waiting for its agent, so the chat says the session is getting
// ready rather than that the agent is thinking.
describe("toSnapshot turns waiting for their agent", () => {
	const event = (sequence: number, type: string, payload: Record<string, unknown>): CloudCpClientEvent => ({
		sessionId: session.id, sequence, type, payload, createdAt: session.updatedAt,
	});
	const pending = (snapshot: ReturnType<typeof toSnapshot>) => snapshot.turns.filter((turn) => turn.agentPending).map((turn) => turn.id);
	const sent = [event(1, "chat.user_message", { text: "Go", turnId: "turn-1" })];
	const taken = [...sent, event(2, "chat.turn_started", { turnId: "turn-1", attempt: 1, workerEpoch: 3 })];

	it("waits from the send, through the worker taking the turn, until the agent opens it", () => {
		// Sent while the session starts: no worker has taken it yet.
		expect(pending(toSnapshot(session, sent))).toEqual(["turn-1"]);
		// Taken by a worker still checking out the project.
		expect(pending(toSnapshot(session, taken))).toEqual(["turn-1"]);
		// The agent opened the turn.
		expect(pending(toSnapshot(session, [...taken, event(3, "chat.turn_capabilities", { turnId: "turn-1", attempt: 1, steering: false })]))).toEqual([]);
		// Output alone shows an agent at work too.
		expect(pending(toSnapshot(session, [...taken, event(3, "chat.assistant_delta", { turnId: "turn-1", delta: "On it" })]))).toEqual([]);
	});

	it("waits again for the agent of a new attempt", () => {
		const retried = [
			...taken,
			event(3, "chat.turn_capabilities", { turnId: "turn-1", attempt: 1, steering: true }),
			event(4, "chat.turn_started", { turnId: "turn-1", attempt: 2, workerEpoch: 4 }),
		];
		expect(pending(toSnapshot(session, retried))).toEqual(["turn-1"]);
	});

	it("treats a turn started above the loaded events as the agent's", () => {
		const page = [event(5, "chat.assistant_delta", { turnId: "turn-1", delta: "still going" })];
		expect(pending(toSnapshot(session, page, undefined, { partial: true }))).toEqual([]);
	});

	// The worker's agent is already running: a later turn on it finds the
	// project set up, so it reads as the agent's from its start, without a
	// "Setting up project" flash before each message's capabilities arrive.
	it("does not wait again on a worker whose agent already opened a turn", () => {
		const warm = [
			event(1, "worker.connected", { workerId: "w", epoch: 3 }),
			...taken.slice(0, 1).map((e) => ({ ...e, sequence: 2 })),
			event(3, "chat.turn_started", { turnId: "turn-1", attempt: 1, workerEpoch: 3 }),
			event(4, "chat.turn_capabilities", { turnId: "turn-1", attempt: 1, steering: true }),
			event(5, "chat.turn_completed", { turnId: "turn-1", attempt: 1 }),
			event(6, "chat.user_message", { text: "Next", turnId: "turn-2" }),
		];
		const connected = { ...session, runtimeConnected: true };
		// Sent to the warm session, before the worker took it.
		expect(pending(toSnapshot(connected, warm))).toEqual([]);
		// Taken by the same worker, its capabilities not in yet.
		const takenWarm = [...warm, event(7, "chat.turn_started", { turnId: "turn-2", attempt: 1, workerEpoch: 3 })];
		expect(pending(toSnapshot(connected, takenWarm))).toEqual([]);
	});

	it("waits on a new worker (a restore or a wake) and while no worker is connected", () => {
		const before = [
			event(1, "worker.connected", { workerId: "w", epoch: 3 }),
			event(2, "chat.user_message", { text: "Go", turnId: "turn-1" }),
			event(3, "chat.turn_started", { turnId: "turn-1", attempt: 1, workerEpoch: 3 }),
			event(4, "chat.turn_capabilities", { turnId: "turn-1", attempt: 1, steering: true }),
			event(5, "chat.turn_completed", { turnId: "turn-1", attempt: 1 }),
			event(6, "chat.user_message", { text: "Next", turnId: "turn-2" }),
		];
		// The worker paused or ended: the next message waits for a new one.
		expect(pending(toSnapshot({ ...session, runtimeConnected: false }, before))).toEqual(["turn-2"]);
		// A new worker took it: its agent starts first.
		const rewoken = [...before,
			event(7, "worker.connected", { workerId: "w2", epoch: 4 }),
			event(8, "chat.turn_started", { turnId: "turn-2", attempt: 1, workerEpoch: 4 })];
		expect(pending(toSnapshot({ ...session, runtimeConnected: true }, rewoken))).toEqual(["turn-2"]);
		expect(pending(toSnapshot({ ...session, runtimeConnected: true },
			[...rewoken, event(9, "chat.turn_capabilities", { turnId: "turn-2", attempt: 1, steering: true })]))).toEqual([]);
	});

	it("leaves a worker that never reports capabilities as running from its start", () => {
		const older = [
			event(1, "chat.user_message", { text: "First", turnId: "turn-0" }),
			event(2, "chat.turn_started", { turnId: "turn-0", attempt: 1 }),
			event(3, "chat.turn_completed", { turnId: "turn-0", attempt: 1 }),
			event(4, "chat.user_message", { text: "Second", turnId: "turn-1" }),
			event(5, "chat.turn_started", { turnId: "turn-1", attempt: 1 }),
		];
		expect(pending(toSnapshot(session, older))).toEqual([]);
	});

	// An older worker that never reported capabilities says nothing about the
	// newer worker that replaced it: that one's first turn still waits for its
	// agent, while a turn the older worker took still reads as running.
	it("goes by worker when an older one never reported capabilities", () => {
		const olderWorker = [
			event(1, "chat.user_message", { text: "First", turnId: "turn-0" }),
			event(2, "chat.turn_started", { turnId: "turn-0", attempt: 1, workerEpoch: 3 }),
			event(3, "chat.turn_completed", { turnId: "turn-0", attempt: 1 }),
		];
		const sameWorker = [...olderWorker,
			event(4, "chat.user_message", { text: "Second", turnId: "turn-1" }),
			event(5, "chat.turn_started", { turnId: "turn-1", attempt: 1, workerEpoch: 3 })];
		expect(pending(toSnapshot(session, sameWorker))).toEqual([]);
		const newerWorker = [...olderWorker,
			event(4, "worker.connected", { workerId: "w2", epoch: 4 }),
			event(5, "chat.user_message", { text: "Second", turnId: "turn-1" }),
			event(6, "chat.turn_started", { turnId: "turn-1", attempt: 1, workerEpoch: 4 })];
		expect(pending(toSnapshot(session, newerWorker))).toEqual(["turn-1"]);
	});

	// A page that begins after the worker connected still knows the current
	// worker from the turns it took: its next turn goes straight to the agent.
	it("knows the current worker from its turns when its connection is above the page", () => {
		const page = [
			event(10, "chat.turn_started", { turnId: "turn-1", attempt: 1, workerEpoch: 3 }),
			event(11, "chat.turn_capabilities", { turnId: "turn-1", attempt: 1, steering: false }),
			event(12, "chat.turn_completed", { turnId: "turn-1", attempt: 1 }),
			event(13, "chat.user_message", { text: "Next", turnId: "turn-2" }),
		];
		expect(pending(toSnapshot({ ...session, runtimeConnected: true }, page, undefined, { partial: true }))).toEqual([]);
		// A newer worker that connected since keeps its own epoch.
		const rewoken = [...page.slice(0, 3), event(13, "worker.connected", { workerId: "w2", epoch: 4 }),
			event(14, "chat.user_message", { text: "Next", turnId: "turn-2" })];
		expect(pending(toSnapshot({ ...session, runtimeConnected: true }, rewoken, undefined, { partial: true }))).toEqual(["turn-2"]);
	});
});

describe("toSnapshot artifacts", () => {
	const base = (sequence: number, type: string, payload: Record<string, unknown>) => ({ sessionId: session.id, sequence, type, payload, createdAt: session.updatedAt });

	it("gives a turn the artifacts its agent created or edited, as local Chat's turn artifacts", () => {
		const events = [
			base(1, "chat.user_message", { text: "Write it up", turnId: "turn-1" }),
			base(2, "chat.turn_started", { turnId: "turn-1" }),
			base(3, "artifact.changed", { agent: true, changed: ["report.md", "site/index.html"], added: ["report.md"], deleted: [] }),
			base(4, "artifact.changed", { agent: true, changed: ["report.md"], added: [], deleted: [] }),
			// A person's own edit is not the turn's.
			base(5, "artifact.changed", { changed: ["mine.md"], deleted: [] }),
			base(6, "chat.turn_completed", { turnId: "turn-1" }),
			// The worker syncs a file written as the turn ends just after it: still the turn's.
			base(7, "artifact.changed", { agent: true, changed: ["late.md"], added: ["late.md"], deleted: [] }),
			base(8, "chat.user_message", { text: "Again", turnId: "turn-2" }),
			base(9, "chat.turn_started", { turnId: "turn-2" }),
			// Once the next turn starts, a change is that turn's.
			base(10, "artifact.changed", { agent: true, changed: ["next.md"], added: ["next.md"], deleted: [] }),
		] as CloudCpClientEvent[];
		const turns = toSnapshot(session, events).turns;
		expect(turns.find((turn) => turn.id === "turn-1")?.artifacts).toEqual([
			{ path: "report.md", status: "added" },
			{ path: "site/index.html", status: "modified" },
			{ path: "late.md", status: "added" },
		]);
		expect(turns.find((turn) => turn.id === "turn-2")?.artifacts).toEqual([{ path: "next.md", status: "added" }]);
	});

	// A page of history can begin inside a turn, without its chat.turn_started.
	it("gives a turn whose start is outside the page the changes its agent made", () => {
		const events = [
			base(40, "chat.assistant_delta", { turnId: "turn-1", itemId: "a", text: "Writing" }),
			base(41, "artifact.changed", { agent: true, changed: ["report.md"], added: ["report.md"], deleted: [] }),
			base(42, "chat.turn_completed", { turnId: "turn-1" }),
		] as CloudCpClientEvent[];
		expect(toSnapshot(session, events, undefined, { partial: true }).turns.find((turn) => turn.id === "turn-1")?.artifacts)
			.toEqual([{ path: "report.md", status: "added" }]);
	});

	// No control plane draws a worker's reported page any more (structured
	// reports moved to ao-control-plane#389), so a system row naming one is
	// not drawn: the turn's artifact card lists the page.
	it("draws no row for a system activity naming a page", () => {
		const events = [base(1, "chat.turn_started", { turnId: "turn-1" }), base(2, "chat.activity", { turnId: "turn-1", activity: {
			id: "artifact:site/index.html", kind: "system", status: "completed", summary: "index.html", detail: { event: "artifact", artifact: { path: "site/index.html", name: "index.html" } },
		} })] as CloudCpClientEvent[];
		expect(toSnapshot(session, events).items.filter((item) => item.kind === "activity" && item.detail?.event === "artifact")).toEqual([]);
	});
});

describe("Cloud side chats", () => {
	const sideChat = { id: "side-1", sessionId: session.id, label: "Side chat 1", manualLabel: false, state: "draft", contextMode: "fresh", hasWork: false, createdAt: session.updatedAt, updatedAt: session.updatedAt };
	beforeEach(() => {
		cloudSetup.meUserId = "user-1";
		cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
		cloudMocks.sendSessionMessage.mockReset().mockResolvedValue({ event: {} });
		cloudMocks.listSideChats.mockReset().mockResolvedValue({ sideChats: [] });
		cloudMocks.createSideChat.mockReset().mockResolvedValue({ sideChat });
		cloudMocks.listSideChatEvents.mockReset().mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		cloudMocks.sendSideChatMessage.mockReset().mockResolvedValue({ turn: { id: "turn-1", sideChatId: "side-1", clientMessageId: "btw-1", state: "queued", createdAt: session.updatedAt }, event: {} });
		cloudMocks.chatProps.mockClear();
		useUiStore.setState({ inspectorSessions: {} });
	});
	const renderSurface = (sideChats?: { available: boolean }, options: { shared?: boolean; onSideChatsChange?: (state: SideChatsState) => void } = {}) => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const container = document.createElement("div");
		const cloudSession = { ...session, cloud: { orgId: "org-1", createdByUserId: "user-1", ...(options.shared ? { shared: true } : {}), ...(sideChats ? { sideChats } : {}) } } as WorkspaceSession;
		return render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={cloudSession} sideChatContainer={container} onSideChatsChange={options.onSideChatsChange} /></QueryClientProvider>);
	};

	it("tells the inspector to hide its Side chat tab while this person cannot compose", async () => {
		const reported = vi.fn();
		// A shared session gives no role until the server names it, so its reader cannot compose yet.
		renderSurface({ available: true }, { shared: true, onSideChatsChange: reported });
		await waitFor(() => expect(reported).toHaveBeenCalledWith({ present: false, creating: false, unavailable: true }));
		expect(cloudMocks.chatProps.mock.lastCall?.[0].onAddToSideChat).toBeUndefined();
	});

	it("does not report the previous session's side chats to the next session's inspector", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const container = document.createElement("div");
		const cloudSession = (id: string) => ({ ...session, id, cloud: { orgId: "org-1", createdByUserId: "user-1", sideChats: { available: true } } }) as WorkspaceSession;
		const surface = (id: string, report: (state: SideChatsState) => void) =>
			<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={cloudSession(id)} sideChatContainer={container} onSideChatsChange={report} /></QueryClientProvider>;
		const reportA = vi.fn();
		const view = render(surface("session-a", reportA));
		await waitFor(() => expect(reportA).toHaveBeenCalledWith({ present: false, creating: false }));
		let listB!: (value: { sideChats: unknown[] }) => void;
		cloudMocks.listSideChats.mockImplementation(() => new Promise((resolve) => { listB = resolve; }));
		const reportB = vi.fn();
		view.rerender(surface("session-b", reportB));
		await waitFor(() => expect(listB).toBeTypeOf("function"));
		expect(reportB).not.toHaveBeenCalledWith(expect.objectContaining({ present: false }));
		await act(async () => { listB({ sideChats: [{ ...sideChat, sessionId: "session-b" }] }); });
		await waitFor(() => expect(reportB).toHaveBeenCalledWith({ present: true, creating: false }));
		expect(reportB).not.toHaveBeenCalledWith(expect.objectContaining({ present: false }));
	});

	const keptSetup = () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		// As SessionView does, each session's panel has its own container.
		const container = document.body.appendChild(document.createElement("div"));
		const otherContainer = document.createElement("div");
		onTestFinished(() => container.remove());
		HTMLElement.prototype.scrollTo = vi.fn();
		const cloudSession = (id: string) => ({ ...session, id, cloud: { orgId: "org-1", createdByUserId: "user-1", sideChats: { available: true } } }) as WorkspaceSession;
		const surface = (id: string) =>
			<QueryClientProvider client={queryClient}><TooltipProvider><CloudSessionChatSurface session={cloudSession(id)} sideChatContainer={id === "session-a" ? container : otherContainer} /></TooltipProvider></QueryClientProvider>;
		const sides = ["one", "two"].map((name) => ({ ...sideChat, id: `side-${name}`, sessionId: "session-a", label: `Side ${name}`, state: "ready" }));
		const reply = (sideId: string, sequence: number, text: string) => ({ sessionId: "session-a", sequence, type: "side_chat.user_message", createdAt: session.updatedAt, payload: { sideChatId: sideId, sideTurnId: `turn-${sequence}`, clientMessageId: `c-${sequence}`, text } });
		cloudMocks.listSideChats.mockImplementation(async (_org: string, id: string) => ({ sideChats: id === "session-a" ? sides : [] }));
		cloudMocks.listSideChatEvents.mockImplementation(async (_org: string, _id: string, sideId: string) => ({ events: [reply(sideId, 1, `Question in ${sideId}`)], hasMore: false, nextAfter: 1 }));
		return { queryClient, container, surface, sides, reply };
	};

	it.each(["another Cloud session", "a page without this surface"])("shows the chosen side chat at once on return from %s, then what is new", async (away) => {
		const { container, surface, sides, reply } = keptSetup();
		let view = render(surface("session-a"));
		await userEvent.click(await within(container).findByRole("tab", { name: /Side one/ }));
		await within(container).findByText("Question in side-one");
		if (away === "another Cloud session") {
			view.rerender(surface("session-b"));
			await waitFor(() => expect(cloudMocks.listSideChats).toHaveBeenLastCalledWith("org-1", "session-b"));
			expect(within(container).queryByText("Question in side-one")).toBeNull();
		} else view.unmount();
		let list!: (value: unknown) => void;
		let events!: (value: unknown) => void;
		cloudMocks.listSideChats.mockImplementation(() => new Promise((resolve) => { list = resolve; }));
		cloudMocks.listSideChatEvents.mockReset().mockImplementation(() => new Promise((resolve) => { events = resolve; }));
		if (away === "another Cloud session") view.rerender(surface("session-a"));
		else view = render(surface("session-a"));
		expect(within(container).getByText("Question in side-one")).toBeInTheDocument();
		expect(within(container).getByRole("tab", { name: /Side one/ })).toHaveAttribute("aria-selected", "true");
		await waitFor(() => expect(cloudMocks.listSideChatEvents).toHaveBeenCalledWith("org-1", "session-a", "side-one", { after: 1, limit: 500 }));
		await act(async () => { events({ events: [reply("side-one", 2, "Asked while away")], hasMore: false, nextAfter: 2 }); });
		await within(container).findByText("Asked while away");
		await act(async () => { list({ sideChats: [sides[0]] }); });
		await waitFor(() => expect(within(container).queryByRole("tab", { name: /Side two/ })).toBeNull());
	});

	it("keeps side chats for an hour after leaving, and none past sign-out", async () => {
		const { queryClient, container, surface } = keptSetup();
		const key = cloudSideChatsKey("org-1", "session-a");
		const view = render(surface("session-a"));
		await within(container).findByText("Question in side-two");
		expect(queryClient.getQueryCache().find({ queryKey: key })?.gcTime).toBe(60 * 60_000);
		vi.useFakeTimers();
		onTestFinished(() => { vi.useRealTimers(); });
		view.unmount();
		vi.advanceTimersByTime(59 * 60_000);
		expect(queryClient.getQueryData(key)).toBeDefined();
		vi.advanceTimersByTime(2 * 60_000);
		expect(queryClient.getQueryData(key)).toBeUndefined();
		vi.useRealTimers();
		const again = render(surface("session-a"));
		await within(container).findByText("Question in side-two");
		again.unmount();
		clearCloudChatCaches(queryClient);
		cloudMocks.listSideChats.mockImplementation(() => new Promise(() => {}));
		render(surface("session-a"));
		expect(within(container).queryByText("Question in side-two")).toBeNull();
	});

	it("reports its side chats to the inspector for a person who can compose", async () => {
		const reported = vi.fn();
		renderSurface({ available: true }, { onSideChatsChange: reported });
		await waitFor(() => expect(reported).toHaveBeenCalledWith({ present: false, creating: false }));
		expect(reported).not.toHaveBeenCalledWith(expect.objectContaining({ unavailable: true }));
	});

	it("opens /btw as a side chat in the session's sandbox, not as a message to its agent", async () => {
		renderSurface({ available: true });
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].onAddToSideChat).toBeTypeOf("function"));
		expect(cloudMocks.chatProps.mock.lastCall?.[0].skills).toEqual([expect.objectContaining({ name: "btw" })]);
		let result: unknown;
		await act(async () => { result = await cloudMocks.chatProps.mock.lastCall?.[0].onSend("/btw what does main.go do?", undefined, "btw-1"); });
		expect(result).toBe(SENT_OUTSIDE_TRANSCRIPT);
		expect(cloudMocks.createSideChat).toHaveBeenCalledWith("org-1", session.id, {}, { idempotencyKey: "btw-1" });
		expect(cloudMocks.sendSideChatMessage).toHaveBeenCalledWith("org-1", session.id, "side-1", { text: "what does main.go do?" }, { idempotencyKey: "btw-1" });
		expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
		expect(useUiStore.getState().inspectorSessions[sessionUiKey(session.id)]?.view).toBe("sideChat");
	});

	it("sends a /btw's files and file selections with its question", async () => {
		renderSurface({ available: true });
		await waitFor(() => expect(cloudMocks.chatProps.mock.lastCall?.[0].onAddToSideChat).toBeTypeOf("function"));
		const file = cloudAttachmentReference({ id: "9b1c2f0e-0000-4000-8000-000000000001", fileName: "log.txt" });
		const display = `/btw why?\n\nAttached files (read these files in the workspace):\n- ${file}`;
		const reference = captureFileReference({ path: "src/main.go", side: "file", line: 1, endLine: 1, lines: [{ kind: "context", oldNo: 1, newNo: 1, text: "package main" }] }, session.id);
		await act(async () => { await cloudMocks.chatProps.mock.lastCall?.[0].onSend(display + formatCapturedFileReferences("", [reference]), undefined, "btw-2", undefined, [reference], display); });
		const body = cloudMocks.sendSideChatMessage.mock.lastCall?.[3];
		expect(body.attachmentIds).toEqual(["9b1c2f0e-0000-4000-8000-000000000001"]);
		expect(body.displayText).toBe("why?");
		expect(body.text).toContain("package main");
		expect(body.content).toEqual([expect.objectContaining({ type: "file_reference" })]);
		expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
	});

	it("offers no side chats where the control plane does not, so /btw reaches the agent as typed", async () => {
		renderSurface();
		await waitFor(() => expect(cloudMocks.chatProps).toHaveBeenCalled());
		expect(cloudMocks.chatProps.mock.lastCall?.[0].onAddToSideChat).toBeUndefined();
		expect(cloudMocks.chatProps.mock.lastCall?.[0].skills ?? []).not.toContainEqual(expect.objectContaining({ name: "btw" }));
		await act(async () => { await cloudMocks.chatProps.mock.lastCall?.[0].onSend("/btw hello", undefined, "plain-1"); });
		expect(cloudMocks.createSideChat).not.toHaveBeenCalled();
		expect(cloudMocks.listSideChats).not.toHaveBeenCalled();
		expect(cloudMocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({ text: "/btw hello" });
	});
});

for (const harness of ["claude-code", "codex", "opencode"] as const) {
	for (const replay of cloudConversationReplayCases) {
		it(`shared Cloud replay: ${harness}: ${replay.name}`, () => {
			const snapshot = toSnapshot({ ...session, id: "shared-chat", provider: harness }, replay.events);
			expect(snapshot.items.flatMap((item) => (item.kind === "message" && item.role === "assistant" ? [item.text] : []))).toEqual(replay.texts);
			if ("itemCount" in replay && replay.itemCount !== undefined) expect(snapshot.items).toHaveLength(replay.itemCount);
			if (replay.activity) {
				const activity = snapshot.items.find((item) => item.kind === "activity" && item.providerItemId);
				expect(activity).toMatchObject({ status: replay.activity.status });
				if ("text" in replay.activity) expect(activity?.kind === "activity" && activity.detail?.text).toBe(replay.activity.text);
			}
		});
	}
}

it("preserves valid native file details for renamed and whole-file changes", () => {
	const event = (sequence: number, type: string, payload: unknown): CloudCpClientEvent => ({ sessionId: session.id, sequence, type, payload, createdAt: "2026-12-28T00:00:00Z" });
	const files = [
		{
			path: "renamed.ts",
			oldPath: "old.ts",
			status: "renamed",
			additions: 1,
			deletions: 1,
			oldText: "before",
			newText: "after",
			patch: "after",
			wholeFile: true,
			patchTruncated: true,
		},
	];
	const snapshot = toSnapshot(session, [
		event(1, "chat.turn_started", { turnId: "t" }),
		event(2, "chat.activity", { turnId: "t", activity: { id: "edit", kind: "file_change", status: "completed", detail: { files } } }),
	]);
	expect(snapshot.items).toContainEqual(expect.objectContaining({ activityKind: "file_change", detail: expect.objectContaining({ files }) }));
});
