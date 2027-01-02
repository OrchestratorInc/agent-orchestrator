import type { PreparedSend } from "../../lib/cloud-sent-messages";
import type { ChatDraftExcerptReference } from "../../lib/chat-drafts";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatConfigOption, ChatModel, ConversationMessage, ConversationSnapshot, TurnSettings } from "../../types/conversation";
import type { WorkspaceSession } from "../../types/workspace";
import { useUiStore } from "../../stores/ui-store";
import { workspaceQueryKey } from "../../hooks/useWorkspaceQuery";
import { agentReadinessQueryKey } from "../../hooks/useAgentReadinessQuery";
import type { AgentSwitchProps } from "./AgentSwitchPicker";
import type { ConnectorRestart } from "./ConnectorProposalDock";
import { useConversationConfigOptions, useConversationModels, useConversationSkills } from "../../hooks/useConversation";

// Background-task queries have their own hook/component and browser coverage.
// Keep model-picker API fixtures scoped to the model-picker behavior here.
vi.mock("../BackgroundTasks", () => ({ SessionBackgroundTasks: () => null }));

const LINK = "http://localhost:5173";
const REPORT_LINK = "reports/new-report.html";

function snapshotFor(sessionId: string): ConversationSnapshot & { capabilities: string[] } {
	return {
		activeBranchId: "branch-root",
		branchPoints: [],
		capabilities: [],
		conversationId: `conv-${sessionId}`,
		sessionId,
		harness: "codex",
		mode: "chat",
		controller: { state: "ready" },
		items: [],
		turns: [],
		settings: {},
		mcpServers: [],
		oldestSequence: 0,
		latestSequence: 0,
		hasMoreBefore: false,
	};
}

const {
	catalogObserverState,
	clearCatalogsMock,
	getMock,
	invalidateCatalogsMock,
	postMock,
	providerSwitchMock,
	workspacePathsState,
	conversationState,
	conversationCommandState,
} = vi.hoisted(() => ({
	catalogObserverState: { enabled: [] as boolean[] },
	clearCatalogsMock: vi.fn(),
	getMock: vi.fn(),
	invalidateCatalogsMock: vi.fn(),
	postMock: vi.fn(),
	providerSwitchMock: vi.fn(),
	workspacePathsState: { paths: [] as string[] },
	conversationCommandState: {
		resolve: vi.fn(),
		resolveInput: vi.fn(),
		busy: false,
		resumingAgent: false,
		send: vi.fn(),
		restartAgent: vi.fn(),
		chooseSettings: vi.fn(),
		pendingAcceptedTurnId: undefined as string | undefined,
		pendingAcceptedRequestId: undefined as string | undefined,
		localEchos: undefined as { clientMessageId: string; turnId: string; text: string; createdAt: string }[] | undefined,
		acknowledgeAcceptedTurn: vi.fn(),
		acknowledgeLocalEcho: vi.fn(),
		echoBeforeSend: vi.fn(),
		previewSend: vi.fn(),
		dropEcho: vi.fn(),
		rollback: vi.fn(),
		switchAndContinue: vi.fn().mockResolvedValue({ status: "ok" }),
		switchAndContinuePending: false,
		switchAndContinueError: undefined as string | undefined,
		resetSwitchAndContinueError: vi.fn(),
		promoteQueuedTurn: vi.fn(),
	},
	conversationState: {
		models: [] as ChatModel[],
		snapshot: { capabilities: [] } as
			| (Partial<ConversationSnapshot> & { capabilities: string[] })
			| undefined,
		savedSnapshot: undefined as ConversationSnapshot | undefined,
		isLoading: false,
		unavailable: undefined as { message: string } | undefined,
		error: undefined as string | undefined,
		refreshError: undefined as string | undefined,
		hasOlder: false,
		isLoadingOlder: false,
		loadOlder: vi.fn(),
	},
}));

const switchFailure = vi.hoisted(() => ({
	ProviderSwitchFailed: class ProviderSwitchFailed extends Error {
		constructor(readonly reason: unknown) {
			super("switch failed");
		}
	},
}));

const configState = vi.hoisted(() => ({
	options: [] as ChatConfigOption[], loaded: false, error: undefined as string | undefined, clearError: vi.fn(),
}));

const sideMocks = vi.hoisted(() => ({
	create: vi.fn(),
	send: vi.fn(),
	show: vi.fn(),
	addReference: vi.fn(),
	sides: [] as { id: string; hasWork: boolean }[],
	loaded: false,
	pending: false,
	activeId: "existing-side" as string | undefined,
	attach: undefined as undefined | ((excerpt: ChatDraftExcerptReference) => Promise<void>),
	agentSwitch: undefined as AgentSwitchProps | undefined,
	chooseSettings: undefined as ((settings: TurnSettings) => void) | undefined,
	retryControl: undefined as { resumeOn?: string; resumeOnPick?: (turnId: string) => Promise<unknown>; retry: (turnId: string) => unknown } | undefined,
	stageAttachments: undefined as unknown,
	settingsReady: undefined as boolean | undefined,
	shownSettings: undefined as unknown,
	connectorRestart: undefined as ConnectorRestart | undefined,
	connectorsMenu: undefined as ((fullscreenSurface: HTMLElement | null) => ReactNode) | undefined,
	rollback: undefined as unknown,
	promoteQueuedTurn: undefined as unknown,
	workspaceSend: undefined as
		| undefined
		| ((text: string, attachments: undefined, clientMessageId: string) => Promise<unknown>),
	prepareSend: undefined as undefined | ((clientMessageId: string, preview: PreparedSend) => (() => void) | undefined),
	sentOutsideTranscript: Symbol("chat.sentOutsideTranscript"),
}));
const stageAttachmentsMock = vi.hoisted(() => vi.fn());
// A plain function, not a vi.fn(): mock resets must not leave the lease
// renewal without a promise to chain on.
const updateAttachmentLeasesMock = vi.hoisted(() => async (): Promise<string[]> => []);
const goalState = vi.hoisted(() => ({
	supported: false,
	unsupported: false,
	setStatus: { mutateAsync: vi.fn(), isPending: false },
}));
vi.mock("../../hooks/useConversationGoal", () => ({
	useConversationGoal: () => ({
		supported: goalState.supported,
		unsupported: goalState.unsupported,
		goal: undefined,
		start: { mutateAsync: vi.fn(), isPending: false },
		setStatus: goalState.setStatus,
		clear: { mutateAsync: vi.fn(), isPending: false },
		pending: false,
		error: null,
		reset: vi.fn(),
	}),
}));

vi.mock("./IndependentSideChats", () => ({
	useIndependentSideChats: () => ({ ...sideMocks, panel: null }),
}));

vi.mock("../../lib/api-client", () => ({
	apiClient: { GET: getMock, POST: postMock },
	getApiBaseUrl: () => "",
	hasTrustedApiBaseUrl: () => true,
	subscribeApiBaseUrl: () => () => {},
	apiErrorMessage: (_error: unknown, fallback: string) => fallback,
	apiErrorCode: (error: unknown) => (error as { code?: string } | null)?.code,
}));

// Every agent's permission modes are known, as once the daemon has answered, unless a test says not.
const permissionModesState = vi.hoisted(() => ({ known: true, failure: undefined as string | undefined }));
const conversationCommandArgs = vi.hoisted(() => [] as unknown[][]);
vi.mock("../../hooks/useChatPermissionModes", () => ({
	useChatPermissionModes: (_hostId: string | undefined, harness: string | undefined) =>
		!harness ? undefined
			: permissionModesState.failure ? { modes: new Map(), unavailable: new Map([[harness, permissionModesState.failure]]) }
			: permissionModesState.known ? { modes: new Map([[harness, ["default", "accept-edits", "bypass-permissions"]]]), unavailable: new Map() } : undefined,
}));

vi.mock("../../hooks/useConversation", () => ({
	ProviderSwitchFailed: switchFailure.ProviderSwitchFailed,
	clearConversationProviderCatalogs: clearCatalogsMock,
	conversationQueryKey: (sessionId: string) => ["conversation", sessionId],
	invalidateConversationProviderCatalogs: invalidateCatalogsMock,
	useConversation: (sessionId: string) => ({
		...conversationState,
		snapshot: conversationState.snapshot
			? { ...snapshotFor(sessionId), ...conversationState.snapshot }
			: undefined,
	}),
	useConversationCommands: (...args: unknown[]) => {
		conversationCommandArgs.push(args);
		return conversationCommandState;
	},
	useProviderSwitchCommand: () => ({
		mutateAsync: providerSwitchMock,
		isPending: false,
		error: null,
		reset: vi.fn(),
	}),
	useConversationConfigOptions: vi.fn((_sessionId: string, enabled: boolean) => {
		catalogObserverState.enabled.push(enabled);
		return configState;
	}),
	useConversationModels: vi.fn(() => ({ models: conversationState.models, loaded: true })),
	useConversationSkills: vi.fn(() => ({ skills: [] })),
	useStageAttachments: () => stageAttachmentsMock,
	useAttachmentLeases: () => updateAttachmentLeasesMock,
	useWorkspaceFilePaths: () => ({ paths: workspacePathsState.paths, truncated: false }),
}));

vi.mock("./ChatWorkspace", async () => {
	const { useState } = await vi.importActual<typeof import("react")>("react");
	const { TurnSettingsBar } = await vi.importActual<typeof import("./TurnSettingsBar")>("./TurnSettingsBar");
	return {
		CONTINUE_STOPPED_TURN_PROMPT: "Continue from where you stopped.",
		SENT_OUTSIDE_TRANSCRIPT: sideMocks.sentOutsideTranscript,
		continuableTurnId: (snapshot: ConversationSnapshot) => snapshot.continueTurnId ?? "",
		ChatWorkspace: ({
			agentSwitch,
			retryControl,
			agentInputDisabled,
			annotationNavigationRequest,
			headerActions,
			sessionTabAction,
			newWorkDisabled,
			onLinkOpen,
			onRememberPermissions,
			onChooseSettings,
			onContinueTurn,
			session,
			configOptionError,
			configOptions,
			models,
			promptSuggestion,
			snapshot,
			shellTarget,
			onAddToSideChat,
			onSend,
			onPrepareSend,
			onStageAttachments,
			settingsReady,
			connectorDock,
			connectorsMenu,
			composerNotice,
			importBlock,
			findRequest,
			onFindRequestHandled,
			welcomeHeading,
			onRollback,
			onPromoteQueuedTurn,
			hostAway,
			sendBlockedReason,
			composerLockedPlaceholder,
			onDecide,
			onResolveInput,
		}: {
			onDecide?: unknown;
			onResolveInput?: unknown;
			sendBlockedReason?: string;
			composerLockedPlaceholder?: string;
			hostAway?: boolean;
			connectorsMenu?: (fullscreenSurface: HTMLElement | null) => ReactNode;
			connectorDock?: ReactElement<{ restart?: ConnectorRestart }>;
			welcomeHeading?: string;
			onRollback?: unknown;
			onPromoteQueuedTurn?: unknown;
			importBlock?: string;
			onSend: typeof sideMocks.workspaceSend;
			onPrepareSend?: typeof sideMocks.prepareSend;
			onStageAttachments?: unknown;
			settingsReady?: boolean;
			onAddToSideChat?: typeof sideMocks.attach;
			composerNotice?: ReactNode;
			findRequest?: { id: string; query: string; messageId?: string };
			onFindRequestHandled?: (id: string) => void;
			agentSwitch?: AgentSwitchProps;
			retryControl?: typeof sideMocks.retryControl;
			annotationNavigationRequest?: { id: string; text: string; messageId?: string };
			agentInputDisabled?: boolean;
			headerActions?: ReactNode;
			sessionTabAction?: ReactNode;
			newWorkDisabled?: boolean;
			onLinkOpen?: (url: string) => void;
			onRememberPermissions?: unknown;
			onChooseSettings?: typeof sideMocks.chooseSettings;
			onContinueTurn?: () => Promise<unknown> | void;
			session?: WorkspaceSession;
			configOptionError?: string;
			configOptions?: ChatConfigOption[];
			models: ChatModel[];
			promptSuggestion?: { id: string; text: string };
			snapshot: Pick<ConversationSnapshot, "conversationId" | "sessionId" | "harness" | "settings">;
			shellTarget?: { handleId: string };
		}) => {
			sideMocks.workspaceSend = onSend;
			sideMocks.prepareSend = onPrepareSend;
			sideMocks.stageAttachments = onStageAttachments;
			sideMocks.settingsReady = settingsReady;
			sideMocks.shownSettings = snapshot.settings;
			sideMocks.connectorRestart = connectorDock?.props.restart;
			sideMocks.connectorsMenu = connectorsMenu;
			sideMocks.attach = onAddToSideChat;
			sideMocks.agentSwitch = agentSwitch;
			sideMocks.chooseSettings = onChooseSettings;
			sideMocks.retryControl = retryControl;
			sideMocks.rollback = onRollback;
			sideMocks.promoteQueuedTurn = onPromoteQueuedTurn;
			const [mountedSessionId] = useState(snapshot.sessionId);
			return (
				<div>
					<div data-testid="model-list">{models.map((model) => model.id).join(",")}</div>
					<div
						data-testid="chat-agent-input"
						data-disabled={agentInputDisabled ? "true" : "false"}
					/>
					<div
						data-testid="chat-new-work"
						data-disabled={newWorkDisabled ? "true" : "false"}
					/>
					{snapshot.sessionId ? <div>Mounted {mountedSessionId}</div> : null}
					{snapshot.sessionId ? <div>Rendered {snapshot.sessionId}</div> : null}
					{composerNotice}
					{importBlock ? <div>Blocked {importBlock}</div> : null}
					<div data-testid="remember-available">{String(Boolean(onRememberPermissions))}</div>
					<div data-testid="turn-settings-available">{String(Boolean(onChooseSettings))}</div>
					<div data-testid="config-option-error">{configOptionError}</div>
					{configOptions?.map((option) => (
						<div key={option.id} data-testid={`config-option-${option.id}`}>
							{option.choices.map((choice) => choice.value).join(",")}
						</div>
					))}
					{(snapshot.harness === "claude-code" || session?.kind === "orchestrator") && (
						<TurnSettingsBar
							agentSwitch={session?.kind === "orchestrator" ? agentSwitch : undefined}
							models={models}
							settings={snapshot.settings}
							harness={snapshot.harness}
							configOptions={configOptions}
							onChange={session?.kind === "orchestrator" ? () => {} : undefined}
							onChangeConfigOption={() => {}}
						/>
					)}
					<div data-testid="prompt-suggestion">{promptSuggestion?.text}</div>
					<div data-testid="welcome-heading">{welcomeHeading}</div>
					<div data-testid="conversation-id">{snapshot.conversationId}</div>
					<div data-testid="find-request" data-request-id={findRequest?.id ?? ""}>{findRequest ? `${findRequest.query}@${findRequest.messageId ?? ""}` : ""}</div>
					<button type="button" onClick={() => { if (findRequest) onFindRequestHandled?.(findRequest.id); }}>Apply find request</button>
					<div data-testid="annotation-request">{annotationNavigationRequest?.messageId ?? ""}</div>
					<div data-testid="annotation-text">{annotationNavigationRequest?.text ?? ""}</div>
					<button type="button" onClick={() => { void Promise.resolve(onContinueTurn?.()).catch(() => {}); }}>Continue test turn</button>
					{headerActions}
					{sessionTabAction}
					<button type="button" onClick={() => onLinkOpen?.(LINK)}>
						Open chat link
					</button>
					<button type="button" onClick={() => onLinkOpen?.(REPORT_LINK)}>
						Open report link
					</button>
					{shellTarget ? <div data-testid="shell-target">{shellTarget.handleId}</div> : null}
					<div data-testid="send-blocked">{sendBlockedReason}</div>
					<div data-testid="composer-locked">{composerLockedPlaceholder}</div>
					<div data-testid="can-answer">{`${Boolean(onDecide)} ${Boolean(onResolveInput)}`}</div>
					<div data-testid="host-away">{String(Boolean(hostAway))}</div>
				</div>
			);
		},
	};
});

import { sessionUiKey } from "../../lib/hosts";
import { ShellProvider, type ShellContextValue } from "../../lib/shell-context";
import { publishSavedRemoteHosts } from "../../lib/saved-remote-hosts";
import type { RemoteHost } from "../../hooks/useRemoteHosts";
import { ReportChatSetUp, STALLED_SETUP_MS } from "./ChatTimelineItems";
import { SessionChatSurface } from "./SessionChatSurface";
import { rememberLaunchSettings } from "./LaunchSettingsBar";
import {
	peekSessionSearchReveal,
	requestSessionSearchReveal,
	resetSessionSearchReveals,
} from "../../lib/session-search-reveal";

const session = {
	id: "sess-1",
	workspaceId: "proj-1",
	workspaceName: "my-app",
	title: "chat worker",
	provider: "codex",
	kind: "worker",
	mode: "chat",
	status: "working",
	updatedAt: "2026-08-08T00:00:00Z",
	prs: [],
} satisfies WorkspaceSession;

function Wrapper({ client, children }: { client: QueryClient; children: ReactNode }) {
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeEach(() => {
	resetSessionSearchReveals();
	workspacePathsState.paths = [];
	configState.options = [];
	configState.loaded = false;
	configState.error = undefined;
	permissionModesState.known = true;
	permissionModesState.failure = undefined;
	getMock.mockReset().mockImplementation(async () => ({
		data: {},
		error: undefined,
		response: { status: 200 },
	}));
	postMock.mockReset().mockResolvedValue({ data: {}, error: undefined });
	providerSwitchMock.mockReset().mockResolvedValue({});
	sideMocks.agentSwitch = undefined;
	sideMocks.retryControl = undefined;
	sideMocks.activeId = "existing-side";
	sideMocks.attach = undefined;
	sideMocks.stageAttachments = undefined;
	sideMocks.settingsReady = undefined;
	clearCatalogsMock.mockReset();
	invalidateCatalogsMock.mockReset();
	conversationState.models = [];
	conversationState.snapshot = { capabilities: [] };
	conversationState.savedSnapshot = undefined;
	conversationState.isLoading = false;
	conversationState.unavailable = undefined;
	conversationState.error = undefined;
	conversationState.refreshError = undefined;
	conversationState.hasOlder = false;
	conversationState.isLoadingOlder = false;
	conversationState.loadOlder = vi.fn();
	conversationCommandState.send = vi.fn().mockResolvedValue({});
	conversationCommandState.switchAndContinue = vi.fn().mockResolvedValue({ status: "ok" });
	conversationCommandState.switchAndContinuePending = false;
	conversationCommandState.switchAndContinueError = undefined;
	conversationCommandState.resetSwitchAndContinueError = vi.fn();
	conversationCommandState.restartAgent = vi.fn().mockResolvedValue(undefined);
	conversationCommandState.busy = false;
	conversationCommandState.resumingAgent = false;
	conversationCommandState.pendingAcceptedTurnId = undefined;
	conversationCommandState.pendingAcceptedRequestId = undefined;
	conversationCommandState.localEchos = undefined;
	conversationCommandState.acknowledgeAcceptedTurn.mockReset();
	conversationCommandState.echoBeforeSend.mockReset();
	conversationCommandState.previewSend.mockReset();
	conversationCommandState.dropEcho.mockReset();
	conversationCommandArgs.length = 0;
	goalState.supported = false;
	goalState.unsupported = false;
	goalState.setStatus.mutateAsync = vi.fn().mockResolvedValue({ supported: true });
	catalogObserverState.enabled = [];
	useUiStore.setState({ inspectorSessions: {}, developerMode: false });
});

afterEach(() => {
	vi.useRealTimers();
});

// The skills hook also takes the remembered list; these tests are about gating.
const catalogCall = (hook: unknown) => (hook as ReturnType<typeof vi.fn>).mock.lastCall?.slice(0, 3);

describe("SessionChatSurface recovery", () => {
	it.each<[string, WorkspaceSession, boolean]>([
		["a live session", session, false],
		["a terminated session", { ...session, isTerminated: true }, true],
		["a session read as terminated", { ...session, status: "terminated" }, true],
	])("tells the commands whether %s can only be restored", (_name, target, terminated) => {
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={target} /></Wrapper>);
		expect(conversationCommandArgs.at(-1)).toEqual([target.id, undefined, terminated, false, undefined]);
	});

	it("takes files in an archived session once the restore its message runs is under way", () => {
		const client = new QueryClient();
		const archived = { ...session, isTerminated: true };
		const view = render(<Wrapper client={client}><SessionChatSurface session={archived} /></Wrapper>);
		expect(sideMocks.stageAttachments).toBeUndefined();
		conversationCommandState.resumingAgent = true;
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...archived }} /></Wrapper>);
		expect(sideMocks.stageAttachments).toEqual(expect.any(Function));
		conversationCommandState.resumingAgent = false;
		view.rerender(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);
		expect(sideMocks.stageAttachments).toEqual(expect.any(Function));
	});

	it("shows a stopped chat's saved settings, archived or not", () => {
		conversationState.snapshot = { ...snapshotFor(session.id), controller: { state: "stopped" }, settings: { model: "gpt-5" } };
		const client = new QueryClient();
		const view = render(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);
		expect(sideMocks.settingsReady).toBe(true);
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...session, isTerminated: true }} /></Wrapper>);
		expect(sideMocks.settingsReady).toBe(true);
	});

	it("tells the commands which turn is active", () => {
		conversationState.snapshot = {
			capabilities: [],
			turns: [{ id: "turn-1", state: "running", requestedAt: "2026-11-16T00:00:00Z" }],
		};
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		expect(conversationCommandArgs.at(-1)).toEqual([session.id, undefined, false, true, "turn-1"]);
	});
});

describe("SessionChatSurface on a host that missed its checks", () => {
	const view = (client: QueryClient, missedCheck?: RemoteHost["missedCheck"]) => {
		const hosts: RemoteHost[] = [{ hostId: "h_air", label: "Air", url: "https://air.example.test", status: "connected", ...(missedCheck ? { missedCheck } : {}) }];
		act(() => publishSavedRemoteHosts(hosts));
		return (
			<Wrapper client={client}>
				<ShellProvider value={{ remoteHosts: hosts, remoteHostsSettled: true } as unknown as ShellContextValue}>
					<SessionChatSurface session={session} hostId="h_air" daemonReady />
				</ShellProvider>
			</Wrapper>
		);
	};
	afterEach(() => { publishSavedRemoteHosts([]); });

	it("says the host is reconnecting instead of showing the failed read, until the host answers again", () => {
		conversationState.snapshot = snapshotFor(session.id);
		conversationState.refreshError = "Could not load this remote conversation.";
		const client = new QueryClient();
		const { rerender } = render(view(client, "silent"));
		expect(screen.queryByText("Could not load this remote conversation.")).toBeNull();
		expect(screen.getByTestId("host-away")).toHaveTextContent("true");
		rerender(view(client));
		expect(screen.getByText("Could not load this remote conversation.")).toBeVisible();
		expect(screen.getByTestId("host-away")).toHaveTextContent("false");
	});

	it("keeps the chat, says the host is away and holds sends only while its connection is silent", () => {
		conversationState.snapshot = snapshotFor(session.id);
		const client = new QueryClient();
		const { rerender } = render(view(client, "silent"));
		expect(screen.getByTestId("host-away")).toHaveTextContent("true");
		expect(screen.getByTestId("send-blocked")).toHaveTextContent("Your message stays here");
		expect(screen.getByText(`Rendered ${session.id}`)).toBeVisible();
		rerender(view(client, "answering"));
		expect(screen.getByTestId("host-away")).toHaveTextContent("true");
		expect(screen.getByTestId("send-blocked")).toBeEmptyDOMElement();
		rerender(view(client));
		expect(screen.getByTestId("send-blocked")).toBeEmptyDOMElement();
	});

	it("shows the reconnecting page, not an error, for a chat with nothing kept", () => {
		conversationState.snapshot = undefined;
		conversationState.error = "Failed to fetch";
		render(view(new QueryClient(), "silent"));
		expect(screen.getByRole("heading", { name: "Reconnecting to Air…" })).toBeVisible();
		expect(screen.queryByText("Failed to fetch")).toBeNull();
	});
});

describe("SessionChatSurface rollback", () => {
	// The undo control is drawn only when ChatWorkspace gets a callback, so an
	// agent that cannot discard history must not get one.
	it("offers no undo for an agent that cannot discard history", () => {
		conversationState.snapshot = { ...snapshotFor(session.id), harness: "agy", capabilities: ["streaming"] };
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		expect(sideMocks.rollback).toBeUndefined();
	});

	it("offers the undo when the agent advertises rollback", () => {
		conversationState.snapshot = { ...snapshotFor(session.id), capabilities: ["rollback"] };
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		expect(sideMocks.rollback).toBe(conversationCommandState.rollback);
	});
});

describe("SessionChatSurface queued messages", () => {
	// Sending an idle queue is an ordinary send, so it does not wait on steering.
	it("lets a queue be started for an agent that cannot steer", () => {
		conversationState.snapshot = { ...snapshotFor(session.id), capabilities: ["streaming"] };
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		expect(sideMocks.promoteQueuedTurn).toBe(conversationCommandState.promoteQueuedTurn);
	});
});

describe("SessionChatSurface connector restart", () => {
	beforeEach(() => useUiStore.setState({ developerMode: true }));

	it("keeps the connector request dock available but hides the menu with Developer mode off", () => {
		useUiStore.setState({ developerMode: false });
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		expect(sideMocks.connectorRestart).toBeDefined();
		expect(sideMocks.connectorsMenu).toBeUndefined();
	});

	it("restarts the agent, tells it the connector is ready, and drops the notice once the agent has the connector", async () => {
		const client = new QueryClient();
		const view = render(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);
		expect(sideMocks.connectorRestart?.ready).toBeUndefined();
		act(() => sideMocks.connectorRestart?.offer({ key: "hf", name: "Hugging Face" }));
		expect(sideMocks.connectorRestart?.ready).toBe("Hugging Face");
		view.unmount();
		const again = render(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);
		expect(sideMocks.connectorRestart?.ready).toBe("Hugging Face");
		await act(async () => { await sideMocks.connectorRestart?.restart(); });
		expect(conversationCommandState.send).toHaveBeenCalledWith("The hf connector is ready. Continue.");
		expect(conversationCommandState.restartAgent.mock.invocationCallOrder[0]).toBeLessThan(conversationCommandState.send.mock.invocationCallOrder[0] as number);
		expect(sideMocks.connectorRestart?.ready).toBeUndefined();
		act(() => sideMocks.connectorRestart?.offer({ key: "hf", name: "Hugging Face" }));
		expect(sideMocks.connectorRestart?.ready).toBe("Hugging Face");
		conversationState.snapshot = { capabilities: [], mcpServers: [{ name: "hf", status: "ready" }] };
		again.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...session }} /></Wrapper>);
		expect(sideMocks.connectorRestart?.ready).toBeUndefined();
		act(() => sideMocks.connectorRestart?.offer());
	});

	it("ends the offer after the restart also when the message is refused, so the button cannot restart the agent again", async () => {
		conversationCommandState.send = vi.fn().mockRejectedValue(new Error("The agent is still starting."));
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		act(() => sideMocks.connectorRestart?.offer({ key: "hf", name: "hf" }));
		await act(async () => { await sideMocks.connectorRestart?.restart(); });
		expect(conversationCommandState.restartAgent).toHaveBeenCalledTimes(1);
		expect(sideMocks.connectorRestart?.ready).toBeUndefined();
		expect(useUiStore.getState().globalToast).toMatchObject({ title: "The message was not sent after the restart", tone: "error" });
	});

	it("sends nothing when the restart fails", async () => {
		conversationCommandState.restartAgent = vi.fn().mockRejectedValue(new Error("Another app still has this chat open."));
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		act(() => sideMocks.connectorRestart?.offer({ key: "hf", name: "hf" }));
		await expect(sideMocks.connectorRestart?.restart()).rejects.toThrow("Another app still has this chat open.");
		expect(conversationCommandState.send).not.toHaveBeenCalled();
		act(() => sideMocks.connectorRestart?.offer());
	});
});

describe("SessionChatSurface /goal", () => {
	it("sends /goal to the goal route while a Codex chat's goal support is still unknown", async () => {
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			await sideMocks.workspaceSend?.("/goal pause", undefined, "goal-message");
		});
		expect(goalState.setStatus.mutateAsync).toHaveBeenCalledWith("paused");
		expect(conversationCommandState.send).not.toHaveBeenCalled();
	});

	it("passes /goal to the agent as typed once it said it has no goals", async () => {
		goalState.unsupported = true;
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			await sideMocks.workspaceSend?.("/goal pause", undefined, "goal-message");
		});
		expect(goalState.setStatus.mutateAsync).not.toHaveBeenCalled();
		expect(conversationCommandState.send).toHaveBeenCalledWith(expect.objectContaining({ text: "/goal pause" }));
	});
});

describe("SessionChatSurface Ultracode", () => {
	it("stays on for a task started with it on the new chat page", async () => {
		conversationState.snapshot = { ...snapshotFor(session.id), harness: "claude-code" };
		const client = new QueryClient();
		rememberLaunchSettings(client, session.id, undefined, { harness: "claude-code", projectId: "p", models: [], settings: {}, ultracode: true });
		render(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);
		expect(sideMocks.agentSwitch?.ultracode?.on).toBe(true);
		await act(async () => {
			await sideMocks.workspaceSend?.("And the tests.", undefined, "next-message");
		});
		expect(conversationCommandState.send).toHaveBeenCalledWith(expect.objectContaining({ text: "Ultracode:\nAnd the tests." }));
	});

	it("starts off otherwise", () => {
		conversationState.snapshot = { ...snapshotFor(session.id), harness: "claude-code" };
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		expect(sideMocks.agentSwitch?.ultracode?.on).toBe(false);
	});
});

describe("SessionChatSurface pending switch effort", () => {
	it.each([
		{ harness: "codex", effort: undefined, shownEffort: "low", expected: "low" },
		{ harness: "codex", effort: "high", shownEffort: "low", expected: "high" },
		{ harness: "cursor", effort: undefined, shownEffort: "high", expected: undefined },
	])("sends $harness effort $expected from the pending picker", async ({ harness, effort, shownEffort, expected }) => {
		conversationState.snapshot = { ...snapshotFor(session.id), harness: "claude-code" };
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness, model: "chosen-model", effort, shownEffort });
		});
		await act(async () => {
			await sideMocks.workspaceSend?.("Recall the code word.", undefined, "switch-message");
		});
		// The switch and the message go out in one request.
		expect(conversationCommandState.send).toHaveBeenCalledWith(expect.objectContaining({
			text: "Recall the code word.",
			clientMessageId: "switch-message",
			providerSwitch: expect.objectContaining({ targetHarness: harness, effort: expected }),
		}));
		expect(providerSwitchMock).not.toHaveBeenCalled();
	});

	it("drops a picked agent when another tab of the session comes to the front", async () => {
		conversationState.snapshot = { ...snapshotFor(session.id), harness: "claude-code" };
		const client = new QueryClient();
		const view = render(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "codex" });
		});
		expect(sideMocks.agentSwitch?.pending).toEqual({ harness: "codex" });
		view.rerender(<Wrapper client={client}><SessionChatSurface session={session} shellTarget={{ kind: "shell", handleId: "shell-1", generation: "generation-1", title: "Shell" }} /></Wrapper>);
		view.rerender(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);
		expect(sideMocks.agentSwitch?.pending).toBeUndefined();
	});

	it("keeps a pick when Developer Mode is toggled", async () => {
		conversationState.snapshot = { ...snapshotFor(session.id), harness: "claude-code" };
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "codex" });
		});
		expect(sideMocks.agentSwitch?.pending).toEqual({ harness: "codex" });
		await act(async () => {
			useUiStore.setState({ developerMode: true });
		});
		expect(sideMocks.agentSwitch?.pending).toEqual({ harness: "codex" });
	});

	it("keeps the sent Sol High selection visible until the orchestrator snapshot catches up", async () => {
		const orchestrator = { ...session, kind: "orchestrator", provider: "claude-code" } satisfies WorkspaceSession;
		conversationState.snapshot = {
			...snapshotFor(orchestrator.id),
			harness: "claude-code",
			settings: { model: "claude-opus-5-5" },
		};
		configState.options = [{
			id: "model", name: "Model", category: "model", type: "select", currentValue: "claude-opus-5-5",
			choices: [{ value: "claude-opus-5-5", name: "Opus 5.5" }],
		}];
		configState.loaded = true;
		const sol: ChatModel = { id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", default: true, efforts: ["low", "high"] };
		const client = new QueryClient();
		const view = render(<Wrapper client={client}><SessionChatSurface session={orchestrator} /></Wrapper>);
		const modelPicker = () => screen.getByRole("button", { name: "Agent, model and reasoning effort for the next message" });
		expect(modelPicker()).toHaveTextContent("Opus 5.5");
		const solPick = { harness: "codex", model: sol.id, modelLabel: sol.displayName, shownEffort: "low" };
		await act(async () => { sideMocks.agentSwitch?.onPendingChange(solPick); });
		expect(modelPicker()).toHaveTextContent("Low");
		await act(async () => { sideMocks.agentSwitch?.onPendingChange({ ...solPick, effort: "high" }); });
		expect(modelPicker()).toHaveTextContent("High");
		await act(async () => {
			await sideMocks.workspaceSend?.("Start the task.", undefined, "switch-message");
		});
		expect(conversationCommandState.send).toHaveBeenCalledWith(expect.objectContaining({
			providerSwitch: expect.objectContaining({ targetHarness: "codex", model: sol.id, effort: "high" }),
		}));
		// The send has succeeded, but the conversation still reports the outgoing Claude Code agent.
		expect(modelPicker()).toHaveTextContent("GPT-6.2-Sol");
		expect(modelPicker()).toHaveTextContent("High");
		// The permission chip keeps the modes of the agent being started, not the chat's.
		expect(sideMocks.agentSwitch?.pendingPermissionModes).toEqual(["default", "accept-edits", "bypass-permissions"]);
		await act(async () => {
			await sideMocks.workspaceSend?.("Follow up.", undefined, "follow-up-message");
		});
		expect(conversationCommandState.send).toHaveBeenLastCalledWith(expect.objectContaining({ clientMessageId: "follow-up-message" }));
		expect(conversationCommandState.send.mock.lastCall?.[0]).not.toHaveProperty("providerSwitch");

		configState.options = [];
		conversationState.models = [sol];
		conversationState.snapshot = {
			...snapshotFor(orchestrator.id),
			harness: "codex",
			settings: { model: sol.id, reasoningEffort: "high" },
		};
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...orchestrator, provider: "codex" }} /></Wrapper>);
		expect(sideMocks.agentSwitch?.pending).toBeUndefined();
		expect(modelPicker()).toHaveTextContent("GPT-6.2-Sol");
		expect(modelPicker()).toHaveTextContent("High");
	});

	it.each([false, true])("shows the current agent when another window reverses a switch before the snapshot catches up (marker paged out: %s)", async (markerPagedOut) => {
		const orchestrator = { ...session, kind: "orchestrator", provider: "claude-code" } satisfies WorkspaceSession;
		const switchMarker = (sequence: number, sourceHarness: string, targetHarness: string): ConversationSnapshot["items"][number] => ({
			kind: "activity", id: `switch-${sequence}`, sequence, revision: 0, activityKind: "system", status: "completed",
			createdAt: "2026-11-27T00:00:00Z", summary: "Switched provider",
			detail: { event: "provider_switch", sourceHarness, targetHarness },
		});
		const sourceSnapshot: ConversationSnapshot & { capabilities: string[] } = {
			...snapshotFor(orchestrator.id), harness: "claude-code", settings: { model: "claude-opus-5-5" },
			latestSequence: 1, items: [switchMarker(1, "codex", "claude-code")],
		};
		conversationCommandState.send.mockResolvedValueOnce({
			duplicate: false,
			providerSwitchState: { harness: "codex", conversationId: sourceSnapshot.conversationId, activeBranchId: "codex-branch", latestSequence: 4 },
		});
		conversationState.snapshot = sourceSnapshot;
		configState.options = [{
			id: "model", name: "Model", category: "model", type: "select", currentValue: "claude-opus-5-5",
			choices: [{ value: "claude-opus-5-5", name: "Opus 5.5" }],
		}];
		configState.loaded = true;
		const client = new QueryClient();
		const view = render(<Wrapper client={client}><SessionChatSurface session={orchestrator} /></Wrapper>);
		const modelPicker = () => screen.getByRole("button", { name: "Agent, model and reasoning effort for the next message" });
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "codex", model: "gpt-6.2-sol", modelLabel: "GPT-6.2-Sol", effort: "high" });
		});
		await act(async () => {
			await sideMocks.workspaceSend?.("Start the task.", undefined, "switch-message");
		});
		expect(modelPicker()).toHaveTextContent("GPT-6.2-Sol");
		expect(modelPicker()).toHaveTextContent("High");
		expect(sideMocks.agentSwitch?.disabled).toBe(true);

		// A newer read that still predates the switch also keeps the Sol selection.
		conversationState.snapshot = { ...sourceSnapshot, latestSequence: 2 };
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...orchestrator }} /></Wrapper>);
		expect(modelPicker()).toHaveTextContent("GPT-6.2-Sol");

		// The first window's next read includes both switches and again reports Claude Code.
		conversationState.snapshot = {
			...sourceSnapshot, activeBranchId: "branch-after-reversal", latestSequence: markerPagedOut ? 7 : 6,
			oldestSequence: markerPagedOut ? 7 : 1, hasMoreBefore: markerPagedOut,
			items: markerPagedOut ? [] : [...sourceSnapshot.items, switchMarker(3, "claude-code", "codex"), switchMarker(6, "codex", "claude-code")],
		};
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...orchestrator }} /></Wrapper>);
		expect(modelPicker()).toHaveTextContent("Opus 5.5");
		expect(sideMocks.agentSwitch?.pending).toBeUndefined();
		expect(sideMocks.agentSwitch?.disabled).toBe(false);
	});

	it("keeps the current agent unlocked when retrying a delivered switch message after a reversal", async () => {
		const orchestrator = { ...session, kind: "orchestrator", provider: "claude-code" } satisfies WorkspaceSession;
		const claude = { ...snapshotFor(orchestrator.id), harness: "claude-code", settings: { model: "claude-opus-5-5" } };
		conversationState.snapshot = claude;
		configState.options = [{
			id: "model", name: "Model", category: "model", type: "select", currentValue: "claude-opus-5-5",
			choices: [{ value: "claude-opus-5-5", name: "Opus 5.5" }],
		}];
		configState.loaded = true;
		const duplicate = {
			duplicate: true,
			providerSwitchState: { harness: "claude-code", conversationId: claude.conversationId, activeBranchId: "branch-after-reversal", latestSequence: 6 },
		};
		conversationCommandState.send.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(duplicate);
		const client = new QueryClient();
		rememberLaunchSettings(client, orchestrator.id, undefined, { harness: "claude-code", projectId: "p", models: [], settings: {}, ultracode: true });
		const view = render(<Wrapper client={client}><SessionChatSurface session={orchestrator} /></Wrapper>);
		const modelPicker = () => screen.getByRole("button", { name: "Agent, model and reasoning effort for the next message" });
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "codex", model: "gpt-6.2-sol", modelLabel: "GPT-6.2-Sol", effort: "high" });
		});
		await act(async () => {
			await expect(sideMocks.workspaceSend?.("Start the task.", undefined, "switch-message")).rejects.toThrow("Failed to fetch");
		});
		// Another window switched back after delivery. The delivered message has paged out.
		const reversed: typeof claude = {
			...claude, activeBranchId: "branch-after-reversal", oldestSequence: 6, latestSequence: 6, hasMoreBefore: true,
			items: [{
				kind: "activity", id: "switch-back", sequence: 6, revision: 0, activityKind: "system", status: "completed",
				createdAt: "2026-11-29T00:00:00Z", summary: "Switched provider",
				detail: { event: "provider_switch", sourceHarness: "codex", targetHarness: "claude-code" },
			}],
		};
		conversationState.snapshot = reversed;
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...orchestrator }} /></Wrapper>);
		expect(modelPicker()).toHaveTextContent("GPT-6.2-Sol");
		await act(async () => {
			await expect(sideMocks.workspaceSend?.("Start the task.", undefined, "switch-message")).resolves.toEqual(duplicate);
		});
		expect(conversationCommandState.send).toHaveBeenCalledTimes(2);
		for (const [request] of conversationCommandState.send.mock.calls) {
			expect(request).toMatchObject({ clientMessageId: "switch-message", providerSwitch: { targetHarness: "codex" } });
		}

		conversationState.snapshot = { ...reversed };
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...orchestrator }} /></Wrapper>);
		expect(modelPicker()).toHaveTextContent("Opus 5.5");
		expect(sideMocks.agentSwitch?.pending).toBeUndefined();
		expect(sideMocks.agentSwitch?.disabled).toBe(false);
		expect(sideMocks.agentSwitch?.ultracode?.on).toBe(true);
	});

	it.each([
		{ earlier: "claude-code", later: "codex" as const },
		{ earlier: "claude-code", later: "claude-code" as const },
		{ earlier: "codex", later: "codex" as const },
		{ earlier: "codex", later: "claude-code" as const },
	])("keeps an accepted switch visible when its fresh read fails after an older $earlier snapshot, until a read reports $later", async ({ earlier, later }) => {
		const switchMarker = (sequence: number, sourceHarness: string, targetHarness: string): ConversationSnapshot["items"][number] => ({
			kind: "activity", id: `switch-${sequence}`, sequence, revision: 0, activityKind: "system", status: "completed",
			createdAt: "2026-11-29T00:00:00Z", summary: "Switched provider",
			detail: { event: "provider_switch", sourceHarness, targetHarness },
		});
		const orchestrator = { ...session, kind: "orchestrator", provider: "claude-code" } satisfies WorkspaceSession;
		const claude = { ...snapshotFor(orchestrator.id), harness: "claude-code", settings: { model: "claude-opus-5-5" }, latestSequence: 1 };
		conversationState.snapshot = claude;
		configState.options = [{
			id: "model", name: "Model", category: "model", type: "select", currentValue: "claude-opus-5-5",
			choices: [{ value: "claude-opus-5-5", name: "Opus 5.5" }],
		}];
		configState.loaded = true;
		// The daemon accepts the switch at sequence 8; the read after the acknowledgement fails, then a retry fails too.
		const retry = vi.fn()
			.mockResolvedValueOnce(undefined)
			.mockResolvedValueOnce(later === "codex"
				? { harness: "codex", conversationId: claude.conversationId, latestSequence: 8 }
				: { harness: "claude-code", conversationId: claude.conversationId, latestSequence: 10 });
		const accepted = { duplicate: false, providerSwitchReadback: Promise.resolve(undefined), retryProviderSwitchReadback: retry };
		const send = Promise.withResolvers<typeof accepted>();
		conversationCommandState.send.mockReturnValueOnce(send.promise).mockResolvedValue({});
		const client = new QueryClient();
		const view = render(<Wrapper client={client}><SessionChatSurface session={orchestrator} /></Wrapper>);
		const modelPicker = () => screen.getByRole("button", { name: "Agent, model and reasoning effort for the next message" });
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "codex", model: "gpt-6.2-sol", modelLabel: "GPT-6.2-Sol", effort: "high" });
		});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			let sending: Promise<unknown> | undefined;
			await act(async () => { sending = sideMocks.workspaceSend?.("Start the task.", undefined, "switch-message"); });
			// An older read lands during the send: another window's earlier switch at sequence 6, either
			// back to Claude Code or to Codex on another model and effort.
			const older = earlier === "codex"
				? { ...claude, harness: "codex", latestSequence: 6, settings: { model: "gpt-6.1", effort: "low" }, items: [switchMarker(6, "claude-code", "codex")] }
				: { ...claude, latestSequence: 6, items: [switchMarker(3, "claude-code", "codex"), switchMarker(6, "codex", "claude-code")] };
			conversationState.snapshot = older;
			view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...orchestrator }} /></Wrapper>);
			await act(async () => { send.resolve(accepted); await sending; });
			view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...orchestrator }} /></Wrapper>);
			expect(modelPicker()).toHaveTextContent("GPT-6.2-Sol");
			expect(modelPicker()).toHaveTextContent("High");
			expect(sideMocks.agentSwitch?.pending).toMatchObject({ harness: "codex", effort: "high" });

			await act(async () => { await sideMocks.workspaceSend?.("Follow up.", undefined, "next-message"); });
			expect(conversationCommandState.send).toHaveBeenCalledTimes(2);
			expect(conversationCommandState.send.mock.lastCall?.[0]).not.toHaveProperty("providerSwitch");

			// The first retry also fails; the picked agent stays, even over a snapshot naming it.
			view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...orchestrator, provider: earlier as "codex" | "claude-code" }} /></Wrapper>);
			await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
			expect(retry).toHaveBeenCalledTimes(1);
			expect(modelPicker()).toHaveTextContent("GPT-6.2-Sol");
			expect(sideMocks.agentSwitch?.pending).toMatchObject({ harness: "codex", effort: "high" });

			// The next read reports where the switch landed, and later snapshots reconcile against it.
			await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
			expect(retry).toHaveBeenCalledTimes(2);
			if (later === "codex") {
				expect(modelPicker()).toHaveTextContent("GPT-6.2-Sol");
				conversationState.snapshot = { ...claude, harness: "codex", latestSequence: 8, settings: { model: "gpt-6.2-sol" }, items: [switchMarker(8, "claude-code", "codex")] };
			} else {
				conversationState.snapshot = { ...claude, latestSequence: 10, items: [...older.items, switchMarker(8, "claude-code", "codex"), switchMarker(10, "codex", "claude-code")] };
			}
			view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...orchestrator, provider: later }} /></Wrapper>);
			expect(sideMocks.agentSwitch?.pending).toBeUndefined();
			expect(sideMocks.agentSwitch?.disabled).toBe(false);
			if (later === "claude-code") expect(modelPicker()).toHaveTextContent("Opus 5.5");
			await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
			expect(retry).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps the picked agent visible when a duplicate retry confirms it still runs", async () => {
		const orchestrator = { ...session, kind: "orchestrator", provider: "claude-code" } satisfies WorkspaceSession;
		const claude = { ...snapshotFor(orchestrator.id), harness: "claude-code", settings: { model: "claude-opus-5-5" }, latestSequence: 1 };
		conversationState.snapshot = claude;
		configState.options = [{
			id: "model", name: "Model", category: "model", type: "select", currentValue: "claude-opus-5-5",
			choices: [{ value: "claude-opus-5-5", name: "Opus 5.5" }],
		}];
		configState.loaded = true;
		const duplicate = {
			duplicate: true,
			providerSwitchState: { harness: "codex", conversationId: claude.conversationId, activeBranchId: "codex-branch", latestSequence: 4 },
		};
		conversationCommandState.send.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(duplicate).mockResolvedValue({});
		const client = new QueryClient();
		const view = render(<Wrapper client={client}><SessionChatSurface session={orchestrator} /></Wrapper>);
		const modelPicker = () => screen.getByRole("button", { name: "Agent, model and reasoning effort for the next message" });
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "codex", model: "gpt-6.2-sol", modelLabel: "GPT-6.2-Sol", effort: "high" });
		});
		await act(async () => {
			await expect(sideMocks.workspaceSend?.("Start the task.", undefined, "switch-message")).rejects.toThrow("Failed to fetch");
		});
		await act(async () => {
			await expect(sideMocks.workspaceSend?.("Start the task.", undefined, "switch-message")).resolves.toEqual(duplicate);
		});
		// The chat still shows the cached Claude snapshot while Codex runs the delivered message.
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...orchestrator }} /></Wrapper>);
		expect(modelPicker()).toHaveTextContent("GPT-6.2-Sol");
		expect(modelPicker()).toHaveTextContent("High");
		expect(sideMocks.agentSwitch?.pending).toMatchObject({ harness: "codex", effort: "high" });

		await act(async () => { await sideMocks.workspaceSend?.("Follow up.", undefined, "next-message"); });
		expect(conversationCommandState.send).toHaveBeenCalledTimes(3);
		expect(conversationCommandState.send.mock.lastCall?.[0]).not.toHaveProperty("providerSwitch");
		expect(modelPicker()).toHaveTextContent("GPT-6.2-Sol");

		// Once the chat shows Codex, the retained pick is released.
		conversationState.snapshot = { ...claude, harness: "codex", activeBranchId: "codex-branch", latestSequence: 4, settings: { model: "gpt-6.2-sol" } };
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...orchestrator, provider: "codex" }} /></Wrapper>);
		expect(sideMocks.agentSwitch?.pending).toBeUndefined();
	});

	it.each([
		{ earlierHarness: "claude-code", receipt: true },
		{ earlierHarness: "codex", receipt: true },
		{ earlierHarness: "claude-code", receipt: false },
	])("keeps an acknowledged switch visible after an earlier $earlierHarness snapshot (receipt: $receipt)", async ({ earlierHarness, receipt }) => {
		const claude = { ...snapshotFor(session.id), harness: "claude-code", latestSequence: 1 };
		conversationState.snapshot = claude;
		const state = { harness: "codex", conversationId: claude.conversationId, latestSequence: 8 };
		const readback = Promise.withResolvers<typeof state>();
		const accepted = {
			duplicate: false,
			...(receipt ? { providerSwitchState: state } : { providerSwitchReadback: readback.promise }),
		};
		const send = Promise.withResolvers<typeof accepted>();
		conversationCommandState.send.mockReturnValueOnce(send.promise);
		const client = new QueryClient();
		const view = render(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "codex", model: "gpt-6.2-sol", modelLabel: "GPT-6.2-Sol", effort: "high" });
		});
		let sending: Promise<unknown> | undefined;
		await act(async () => { sending = sideMocks.workspaceSend?.("Start.", undefined, "switch-message"); });
		conversationState.snapshot = {
			...claude, harness: earlierHarness, latestSequence: 6,
			items: [{
				kind: "activity", id: "earlier-switch-back", sequence: 6, revision: 0, activityKind: "system", status: "completed",
				createdAt: "2026-11-29T00:00:00Z", summary: "Switched provider",
				detail: { event: "provider_switch", sourceHarness: earlierHarness === "codex" ? "claude-code" : "codex", targetHarness: earlierHarness },
			}],
		};
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...session }} /></Wrapper>);
		await act(async () => { send.resolve(accepted); await sending; });
		expect(sideMocks.agentSwitch?.pending).toMatchObject({ harness: "codex", effort: "high" });
		expect(sideMocks.agentSwitch?.disabled).toBe(true);

		if (!receipt) {
			// The first fresh read after the acknowledgement can already include a later reversal.
			await act(async () => { readback.resolve({ ...state, harness: "claude-code", latestSequence: 10 }); });
			expect(sideMocks.agentSwitch?.pending).toMatchObject({ harness: "codex" });
			conversationState.snapshot = { ...claude, latestSequence: 10 };
			view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...session }} /></Wrapper>);
			expect(sideMocks.agentSwitch?.pending).toBeUndefined();
			expect(sideMocks.agentSwitch?.disabled).toBe(false);
		}
	});

	it.each([true, false])("keeps Ultracode for the Claude switch confirmed by a duplicate retry (receipt: %s)", async (receipt) => {
		const codex = snapshotFor(session.id);
		conversationState.snapshot = codex;
		const state = { harness: "claude-code", conversationId: codex.conversationId, latestSequence: 4 };
		const readback = Promise.withResolvers<typeof state>();
		conversationCommandState.send.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce({
			duplicate: true,
			...(receipt ? { providerSwitchState: state } : { providerSwitchReadback: readback.promise }),
		});
		const client = new QueryClient();
		const view = render(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => { sideMocks.agentSwitch?.onPendingChange({ harness: "claude-code", ultracode: true }); });
		await act(async () => {
			await expect(sideMocks.workspaceSend?.("Start.", undefined, "switch-message")).rejects.toThrow("Failed to fetch");
		});
		await act(async () => { await sideMocks.workspaceSend?.("Start.", undefined, "switch-message"); });
		// A receipt naming Claude Code keeps it on screen until the chat shows it.
		if (receipt) expect(sideMocks.agentSwitch?.pending).toMatchObject({ harness: "claude-code" });
		else expect(sideMocks.agentSwitch?.pending).toBeUndefined();
		conversationState.snapshot = { ...codex, harness: "claude-code", latestSequence: 4 };
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...session, provider: "claude-code" }} /></Wrapper>);
		expect(sideMocks.agentSwitch?.pending).toBeUndefined();
		if (!receipt) await act(async () => { readback.resolve(state); });
		await act(async () => { await sideMocks.workspaceSend?.("Follow up.", undefined, "next-message"); });
		expect(conversationCommandState.send).toHaveBeenLastCalledWith(expect.objectContaining({ text: "Ultracode:\nFollow up." }));
		expect(conversationCommandState.send.mock.lastCall?.[0]).not.toHaveProperty("providerSwitch");
	});

	it("carries the pick's Ultracode over once a switch that waited in the queue has run", async () => {
		const codex = snapshotFor(session.id);
		conversationState.snapshot = codex;
		conversationCommandState.send.mockResolvedValueOnce({
			turnId: "turn-for-claude", state: "queued", providerSwitchPending: true,
			providerSwitchState: { harness: "codex", conversationId: codex.conversationId, latestSequence: 0 },
		});
		const client = new QueryClient();
		const view = render(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => { sideMocks.agentSwitch?.onPendingChange({ harness: "claude-code", ultracode: true }); });
		await act(async () => { await sideMocks.workspaceSend?.("Over to Claude.", undefined, "for-claude"); });
		expect(sideMocks.agentSwitch?.pending).toMatchObject({ harness: "claude-code" });
		// The daemon switches when the message's turn comes; no answer to a send says so.
		conversationState.snapshot = { ...codex, harness: "claude-code", latestSequence: 4 };
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...session, provider: "claude-code" }} /></Wrapper>);
		expect(sideMocks.agentSwitch?.pending).toBeUndefined();
		await act(async () => { await sideMocks.workspaceSend?.("Follow up.", undefined, "next-message"); });
		expect(conversationCommandState.send).toHaveBeenLastCalledWith(expect.objectContaining({ text: "Ultracode:\nFollow up." }));
	});

	it("sends nothing with a switch until the agent's permission modes are known", async () => {
		permissionModesState.known = false;
		conversationState.snapshot = { ...snapshotFor(session.id), harness: "codex" };
		conversationCommandState.send = vi.fn().mockResolvedValue({});
	conversationCommandState.switchAndContinue = vi.fn().mockResolvedValue({ status: "ok" });
	conversationCommandState.switchAndContinuePending = false;
	conversationCommandState.switchAndContinueError = undefined;
	conversationCommandState.resetSwitchAndContinueError = vi.fn();
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "pi" });
		});
		let failure: unknown;
		await act(async () => {
			await sideMocks.workspaceSend?.("Only edit after approval", undefined, "permission-race").catch((error) => { failure = error; });
		});
		// The bar may still show the chat's mode, which Pi does not run in.
		expect(conversationCommandState.send).not.toHaveBeenCalled();
		expect(failure).toMatchObject({ code: "AGENT_SWITCH_FAILED" });
		expect(sideMocks.agentSwitch?.pending).toEqual({ harness: "pi" });
	});

	it("says why a switch cannot go when the agent's Chat check failed", async () => {
		permissionModesState.failure = "codex app-server exited during initialize";
		conversationState.snapshot = { ...snapshotFor(session.id), harness: "claude-code" };
		conversationCommandState.send = vi.fn().mockResolvedValue({});
	conversationCommandState.switchAndContinue = vi.fn().mockResolvedValue({ status: "ok" });
	conversationCommandState.switchAndContinuePending = false;
	conversationCommandState.switchAndContinueError = undefined;
	conversationCommandState.resetSwitchAndContinueError = vi.fn();
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "codex" });
		});
		let failure: unknown;
		await act(async () => {
			await sideMocks.workspaceSend?.("yo", undefined, "failed-check").catch((error) => { failure = error; });
		});
		expect(conversationCommandState.send).not.toHaveBeenCalled();
		// The notice shows this message; apiErrorMessage is stubbed in this file.
		expect(failure).toMatchObject({
			code: "AGENT_SWITCH_FAILED",
			message: "Codex can't start in Chat: codex app-server exited during initialize",
		});
		expect(await screen.findByText("Couldn't switch agent")).toBeInTheDocument();
	});

	it("reports a refused switch as a switch failure, so the draft stays editable", async () => {
		conversationState.snapshot = { ...snapshotFor(session.id), harness: "claude-code" };
		conversationCommandState.send = vi.fn().mockRejectedValue(new switchFailure.ProviderSwitchFailed({ code: "PROVIDER_SWITCH_busy" }));
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "codex", model: "chosen-model" });
		});
		let failure: unknown;
		await act(async () => {
			await sideMocks.workspaceSend?.("Recall the code word.", undefined, "switch-message").catch((error) => { failure = error; });
		});
		expect(failure).toMatchObject({ code: "AGENT_SWITCH_FAILED" });
		expect(await screen.findByText("Couldn't switch agent")).toBeInTheDocument();
		// The previous agent keeps the chat, so the composer shows it again.
		expect(sideMocks.agentSwitch?.pending).toBeUndefined();
	});

	it("drops the outgoing agent's cached models when the chat's agent changes elsewhere", async () => {
		conversationState.snapshot = { ...snapshotFor(session.id), harness: "claude-code" };
		// The chat stays open past the time the cache keeps what nothing observes.
		const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } });
		const view = render(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
		expect(clearCatalogsMock).not.toHaveBeenCalled();
		// Switched from another window: this one only sees the new agent.
		conversationState.snapshot = { ...snapshotFor(session.id), harness: "codex" };
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...session }} /></Wrapper>);
		expect(clearCatalogsMock).toHaveBeenCalledWith(client, session.id, undefined);
	});

	it("keeps the pick when a switch got no clear answer, until the chat shows its agent", async () => {
		conversationState.snapshot = { ...snapshotFor(session.id), harness: "claude-code" };
		conversationCommandState.send = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
		const client = new QueryClient();
		const view = render(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "codex" });
		});
		await act(async () => {
			await sideMocks.workspaceSend?.("Recall the code word.", undefined, "switch-message").catch(() => undefined);
		});
		// The daemon may not have switched, so a retry still asks for Codex.
		expect(sideMocks.agentSwitch?.pending).toEqual({ harness: "codex" });
		// It had: the chat now runs Codex, and the pick is done.
		// A new session object re-renders the memoized surface with the new snapshot.
		conversationState.snapshot = { ...snapshotFor(session.id), harness: "codex" };
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...session }} /></Wrapper>);
		conversationState.snapshot = { ...snapshotFor(session.id), harness: "claude-code" };
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...session }} /></Wrapper>);
		expect(sideMocks.agentSwitch?.pending).toBeUndefined();
	});

	it("sends a message with attachments and its switch in one request", async () => {
		conversationState.snapshot = { ...snapshotFor(session.id), harness: "claude-code" };
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "codex", model: "chosen-model" });
		});
		const attachments = [{ mimeType: "image/png", data: "AA==" }];
		await act(async () => {
			await (sideMocks.workspaceSend as unknown as (text: string, attachments: unknown[], id: string) => Promise<void>)?.(
				"Inspect this image.", attachments, "switch-message");
		});
		// No other switch can come between them and take the image.
		expect(conversationCommandState.send).toHaveBeenCalledWith(expect.objectContaining({
			text: "Inspect this image.",
			attachments,
			clientMessageId: "switch-message",
			providerSwitch: expect.objectContaining({ targetHarness: "codex" }),
		}));
		expect(providerSwitchMock).not.toHaveBeenCalled();
		expect(conversationCommandState.echoBeforeSend).not.toHaveBeenCalled();
	});

	it("shows a message with files at once, and takes it back when its send fails", async () => {
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		const drop = sideMocks.prepareSend?.("prepared-message", {
			text: "Look at these",
			files: [
				{ id: "upload-1", name: "shot.png", mimeType: "image/png", file: new File(["png"], "shot.png", { type: "image/png" }) },
				{ id: "staged-1", name: "notes.txt", mimeType: "text/plain", bytes: 5, stagedPath: ".ao/attachments/attachment-notes01.txt" },
			],
			steer: false,
		});
		expect(drop).toBeTypeOf("function");
		expect(conversationCommandState.previewSend).toHaveBeenCalledWith(
			"prepared-message",
			"Look at these\n\nAttached files (read these files in the workspace):\n- .ao/attachments/attachment-pending-upload-1.png (name \"shot.png\")\n- .ao/attachments/attachment-notes01.txt",
			false,
		);
		conversationCommandState.send.mockRejectedValueOnce(new Error("The daemon is not answering."));
		await act(async () => {
			await expect(sideMocks.workspaceSend?.("Look at these", undefined, "prepared-message")).rejects.toThrow("The daemon is not answering.");
		});
		expect(conversationCommandState.dropEcho).toHaveBeenCalledWith("prepared-message");
	});

	it("omits switchDisplay when switching before any message has been sent", async () => {
		conversationState.snapshot = { ...snapshotFor(session.id), harness: "claude-code", turns: [], items: [] };
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "antigravity", model: "gemini-4-neon", effort: "high" });
		});
		await act(async () => {
			await sideMocks.workspaceSend?.("hello", undefined, "first-message");
		});
		expect(conversationCommandState.send).toHaveBeenCalledWith(expect.objectContaining({
			text: "hello",
			clientMessageId: "first-message",
			providerSwitch: expect.objectContaining({ targetHarness: "antigravity", model: "gemini-4-neon", effort: "high" }),
			switchDisplay: undefined,
		}));
	});

	it("includes switchDisplay when switching after prior conversation exists", async () => {
		conversationState.snapshot = {
			...snapshotFor(session.id),
			harness: "claude-code",
			items: [{
				kind: "message",
				id: "msg-1",
				sequence: 1,
				revision: 1,
				role: "user",
				origin: "human",
				text: "earlier question",
				streaming: false,
				createdAt: "2026-08-08T00:00:00Z",
			}],
		};
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "antigravity", model: "gemini-4-neon", effort: "high" });
		});
		await act(async () => {
			await sideMocks.workspaceSend?.("follow up", undefined, "second-message");
		});
		expect(conversationCommandState.send).toHaveBeenCalledWith(expect.objectContaining({
			text: "follow up",
			clientMessageId: "second-message",
			providerSwitch: expect.objectContaining({ targetHarness: "antigravity" }),
			switchDisplay: expect.objectContaining({ sourceHarness: "claude-code", targetModel: "gemini-4-neon", targetEffort: "high" }),
		}));
	});

	it("includes switchDisplay when earlier history exists on previous pages (hasMoreBefore)", async () => {
		conversationState.snapshot = {
			...snapshotFor(session.id),
			harness: "claude-code",
			turns: [],
			items: [],
			hasMoreBefore: true,
		};
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "antigravity", model: "gemini-4-neon", effort: "high" });
		});
		await act(async () => {
			await sideMocks.workspaceSend?.("follow up", undefined, "paged-message");
		});
		expect(conversationCommandState.send).toHaveBeenCalledWith(expect.objectContaining({
			text: "follow up",
			clientMessageId: "paged-message",
			providerSwitch: expect.objectContaining({ targetHarness: "antigravity" }),
			switchDisplay: expect.objectContaining({ sourceHarness: "claude-code", targetModel: "gemini-4-neon", targetEffort: "high" }),
		}));
	});
});

describe("SessionChatSurface usage-limited chat", () => {
	const limited = { id: "turn-limited", state: "failed", requestedAt: "2026-08-25T09:00:00Z", usageLimit: { autoResume: false } } as const;
	const queued = { id: "turn-queued", state: "queued", requestedAt: "2026-08-25T09:00:01Z" } as const;
	const withTurns = (turns: unknown[]) => {
		conversationState.snapshot = { ...snapshotFor(session.id), harness: "claude-code", turns } as typeof conversationState.snapshot;
	};

	it("lets the user pick another agent while messages only wait behind the failed turn", () => {
		withTurns([limited, queued]);
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		expect(sideMocks.agentSwitch?.disabled).toBe(false);
	});

	it.each([
		["a turn is running", [{ id: "turn-running", state: "running", requestedAt: "2026-08-25T09:00:00Z" }, queued]],
		["the queue follows a completed turn", [{ id: "turn-done", state: "completed", requestedAt: "2026-08-25T09:00:00Z" }, queued]],
	])("queues a message for another agent picked while %s", async (_name, turns) => {
		withTurns(turns);
		const stillOnClaude = { harness: "claude-code", conversationId: conversationState.snapshot!.conversationId, latestSequence: 0 };
		conversationCommandState.send
			.mockResolvedValueOnce({ turnId: "turn-for-codex", state: "queued", providerSwitchPending: true, providerSwitchState: stillOnClaude })
			.mockResolvedValueOnce({ duplicate: true, providerSwitchPending: true, providerSwitchState: stillOnClaude });
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		expect(sideMocks.agentSwitch?.disabled).toBe(false);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "codex", model: "chosen-model" });
		});
		await act(async () => {
			await sideMocks.workspaceSend?.("Over to Codex", undefined, "for-codex");
		});
		// The switch comes later, so no "Switched" line is drawn with the message.
		expect(conversationCommandState.send).toHaveBeenCalledWith(expect.objectContaining({
			clientMessageId: "for-codex",
			providerSwitch: expect.objectContaining({ targetHarness: "codex", queueWhenBusy: true }),
			switchDisplay: undefined,
		}));
		// The chat has not moved yet, so the pick stands for the next message.
		expect(sideMocks.agentSwitch?.pending).toEqual(expect.objectContaining({ harness: "codex" }));
		// A retry of that message, as after a lost answer, is told the switch is still to come.
		await act(async () => {
			await sideMocks.workspaceSend?.("Over to Codex", undefined, "for-codex");
		});
		expect(sideMocks.agentSwitch?.pending).toEqual(expect.objectContaining({ harness: "codex" }));
	});

	it("applies a picker change while the first queued send awaits acknowledgement", async () => {
		withTurns([{ id: "turn-running", state: "running", requestedAt: "2026-08-25T09:00:00Z" }]);
		const send = Promise.withResolvers<{ turnId: string; state: string }>();
		conversationCommandState.send.mockReturnValueOnce(send.promise);
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			void sideMocks.workspaceSend?.("First follow-up", undefined, "follow-up");
		});
		await act(async () => sideMocks.agentSwitch?.onPendingChange({ harness: "codex", model: "latest" }));
		await act(async () => send.resolve({ turnId: "waiting", state: "queued" }));
		expect(providerSwitchMock).toHaveBeenCalledWith(expect.objectContaining({
			targetHarness: "codex", model: "latest", queueWhenBusy: true,
		}));
	});

	it("updates waiting messages when the composer changes without sending another message", async () => {
		withTurns([{ id: "turn-running", state: "running", requestedAt: "2026-08-25T09:00:00Z" }, queued]);
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => sideMocks.agentSwitch?.onPendingChange({ harness: "codex", model: "latest" }));
		expect(providerSwitchMock).toHaveBeenCalledWith(expect.objectContaining({
			targetHarness: "codex", model: "latest", queueWhenBusy: true,
		}));
		await act(async () => sideMocks.agentSwitch?.onPendingChange(undefined));
		expect(providerSwitchMock).toHaveBeenLastCalledWith(expect.objectContaining({
			targetHarness: "claude-code", queueWhenBusy: true,
		}));
		expect(conversationCommandState.send).not.toHaveBeenCalled();
	});

	it("offers immediate Resume on the selected model or agent while the original model waits for reset", async () => {
		const usageLimit = { autoResume: false, resetsAt: new Date(Date.now() + 60_000).toISOString() };
		const held = { ...limited, model: "claude-opus-4-7", usageLimit };
		conversationState.snapshot = {
			...snapshotFor(session.id), harness: "claude-code", turns: [held, queued], settings: { model: held.model },
		};
		const client = new QueryClient();
		const surface = () => <Wrapper client={client}><SessionChatSurface session={{ ...session, provider: "claude-code" }} /></Wrapper>;
		const view = render(surface());
		expect(sideMocks.retryControl?.resumeOn).toBeUndefined();
		conversationState.snapshot = { ...conversationState.snapshot, settings: { model: "claude-sonnet-4-6" } };
		view.rerender(surface());
		expect(sideMocks.retryControl?.resumeOn).toMatch(/sonnet/i);
		await act(async () => sideMocks.agentSwitch?.onPendingChange({ harness: "codex" }));
		expect(sideMocks.retryControl?.resumeOn).toBe("Codex");
	});

	it("waits for the chosen model when the limited turn ran on the agent default", () => {
		let client = new QueryClient();
		const surface = () => <Wrapper client={client}><SessionChatSurface session={{ ...session, provider: "codex" }} /></Wrapper>;
		conversationState.snapshot = { ...snapshotFor(session.id), turns: [limited] };
		const view = render(surface());
		act(() => sideMocks.chooseSettings?.({ model: "gpt-5.4-mini" }));
		act(() => sideMocks.chooseSettings?.({ model: "rejected" }));
		expect(sideMocks.retryControl?.resumeOn).toBeUndefined();
		conversationState.snapshot = { ...conversationState.snapshot, settings: { model: "gpt-5.4-mini" } };
		view.rerender(surface());
		expect(sideMocks.retryControl?.resumeOn).toMatch(/mini/i);
		view.unmount();
		client = new QueryClient();
		const reopened = render(surface());
		expect(sideMocks.retryControl?.resumeOn).toMatch(/mini/i);
		conversationState.snapshot = { ...conversationState.snapshot, turns: [{ ...limited, id: "another-turn" }] };
		reopened.rerender(surface());
		expect(sideMocks.retryControl?.resumeOn).toBeUndefined();
	});

	it.each([false, true])("offers Resume for a model picked mid-turn without a recorded model (unconfirmed at limit: %s)", async (unconfirmed) => {
		const id = `mid-turn-${unconfirmed}`;
		const running = { id, state: "running" as const, requestedAt: limited.requestedAt };
		const held = { ...limited, id, usageLimit: { autoResume: false, resetsAt: new Date(Date.now() + 60_000).toISOString() } };
		const client = new QueryClient();
		const surface = (cache = client) => <Wrapper client={cache}><SessionChatSurface session={{ ...session, provider: "codex" }} /></Wrapper>;
		conversationState.snapshot = {
			...snapshotFor(session.id), controller: { state: "busy" }, turns: [running, queued], settings: { model: "gpt-5.4" },
		};
		const view = render(surface());
		conversationState.snapshot = { ...conversationState.snapshot, settings: { model: "gpt-5.4-mini" }, settingsUnconfirmed: unconfirmed };
		view.rerender(surface());
		conversationState.snapshot = { ...conversationState.snapshot, controller: { state: "ready" }, turns: [held, queued] };
		view.rerender(surface());
		if (unconfirmed) {
			view.unmount();
			conversationState.snapshot = { ...conversationState.snapshot, settingsUnconfirmed: false };
			render(surface(new QueryClient()));
		}
		await waitFor(() => expect(sideMocks.retryControl?.resumeOn).toMatch(/mini/i));
	});

	it("detects provider model changes when the limited turn has no recorded model", () => {
		withTurns([limited, queued]);
		configState.loaded = true;
		const modelOption = (currentValue: string): ChatConfigOption => ({
			id: "model", category: "model", name: "Model", type: "select", currentValue,
			choices: [{ value: "opus", name: "Opus" }, { value: "sonnet", name: "Sonnet" }],
		});
		configState.options = [modelOption("opus")];
		const client = new QueryClient();
		const surface = () => <Wrapper client={client}><SessionChatSurface session={{ ...session, provider: "claude-code" }} /></Wrapper>;
		const view = render(surface());
		expect(sideMocks.retryControl?.resumeOn).toBeUndefined();
		configState.options = [modelOption("sonnet")];
		view.rerender(surface());
		expect(sideMocks.retryControl?.resumeOn).toMatch(/sonnet/i);
		configState.options = [modelOption("opus")];
		view.rerender(surface());
		expect(sideMocks.retryControl?.resumeOn).toBeUndefined();
	});

	it("resumes on the picked agent, switching in the same request", async () => {
		withTurns([limited]);
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		expect(sideMocks.retryControl?.resumeOnPick).toBeUndefined();
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "codex", model: "chosen-model" });
		});
		await act(async () => {
			await sideMocks.retryControl?.resumeOnPick?.("turn-limited");
		});
		// A plain message: the daemon refuses to continue a task that failed instead of stopping.
		const sent = conversationCommandState.send.mock.calls[0]![0];
		expect(sent).toEqual(expect.objectContaining({
			text: expect.stringContaining("usage limit"),
			// The limited turn is named, so the daemon hands its request to the new agent: a
			// failed turn is left out of the handoff, and the message itself only says "carry on".
			providerSwitch: expect.objectContaining({ targetHarness: "codex", model: "chosen-model", resumeTurnId: "turn-limited" }),
		}));
		expect(sent.continuation).toBeUndefined();
	});

	it("names the limited turn for each Resume, and no turn for an ordinary message with a pick", async () => {
		withTurns([limited]);
		const client = new QueryClient();
		const view = render(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "codex" });
		});
		await act(async () => {
			await sideMocks.workspaceSend?.("Use the other agent", undefined, "plain-message");
		});
		// The chat now runs the agent the message switched it to; the next pick is another one.
		conversationState.snapshot = { ...conversationState.snapshot, harness: "codex" } as typeof conversationState.snapshot;
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...session }} /></Wrapper>);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "opencode" });
		});
		await act(async () => {
			await sideMocks.retryControl?.resumeOnPick?.("turn-limited-2");
		});
		const [plain, resumed] = conversationCommandState.send.mock.calls.map(([input]) => input as { providerSwitch?: { resumeTurnId?: string } });
		expect(plain?.providerSwitch?.resumeTurnId).toBeUndefined();
		expect(resumed?.providerSwitch?.resumeTurnId).toBe("turn-limited-2");
	});

	it.each([
		{ name: "asks for Ultracode when Claude Code is picked with it on", harness: "claude-code", ultracode: true, ultra: true },
		{ name: "sends the plain prompt when Ultracode is off", harness: "claude-code", ultracode: false, ultra: false },
		{ name: "sends the plain prompt to another agent even with Ultracode on", harness: "opencode", ultracode: true, ultra: false },
	])("Resume $name", async ({ harness, ultracode, ultra }) => {
		conversationState.snapshot = { ...snapshotFor(session.id), harness: "codex", turns: [limited] } as typeof conversationState.snapshot;
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness, ultracode });
		});
		await act(async () => {
			await sideMocks.retryControl?.resumeOnPick?.("turn-limited");
		});
		const text = (conversationCommandState.send.mock.calls[0]![0] as { text: string }).text;
		expect(text.startsWith("Ultracode:\n")).toBe(ultra);
	});

	it("clears an earlier switch failure when a later Resume goes through", async () => {
		withTurns([limited]);
		conversationCommandState.send = vi.fn()
			.mockRejectedValueOnce(new switchFailure.ProviderSwitchFailed({ message: "the provider is still working" }))
			.mockResolvedValue(undefined);
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "codex" });
		});
		await act(async () => {
			await sideMocks.retryControl?.resumeOnPick?.("turn-limited").catch(() => undefined);
		});
		expect(await screen.findByText("Couldn't switch agent")).toBeInTheDocument();
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "codex" });
		});
		await act(async () => {
			await sideMocks.retryControl?.resumeOnPick?.("turn-limited");
		});
		expect(screen.queryByText("Couldn't switch agent")).toBeNull();
	});

	it("reuses one message id for a Resume whose request got no answer, and a new one for the next", async () => {
		withTurns([limited]);
		conversationCommandState.send = vi.fn().mockRejectedValueOnce(new Error("no answer")).mockResolvedValue(undefined);
		const client = new QueryClient();
		const view = render(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "codex" });
		});
		await act(async () => {
			await sideMocks.retryControl?.resumeOnPick?.("turn-limited").catch(() => undefined);
		});
		await act(async () => {
			await sideMocks.retryControl?.resumeOnPick?.("turn-limited");
		});
		const [first, second] = conversationCommandState.send.mock.calls.map(([input]) => (input as { clientMessageId: string }).clientMessageId);
		expect(first).toBeTruthy();
		expect(second).toBe(first);
		// Resolved: the chat runs the picked agent, and the next Resume, for another turn, is a new message.
		conversationState.snapshot = { ...conversationState.snapshot, harness: "codex" } as typeof conversationState.snapshot;
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...session }} /></Wrapper>);
		await act(async () => {
			sideMocks.agentSwitch?.onPendingChange({ harness: "opencode" });
		});
		await act(async () => {
			await sideMocks.retryControl?.resumeOnPick?.("turn-limited-2");
		});
		expect((conversationCommandState.send.mock.calls[2]![0] as { clientMessageId: string }).clientMessageId).not.toBe(first);
	});
});

describe("SessionChatSurface startup check", () => {
	const listed = (client: QueryClient, target: WorkspaceSession) =>
		client.setQueryData(["workspaces"], [{ id: target.workspaceId, sessions: [target] }]);
	const checking = { ...session, statusReadiness: "checking" } satisfies WorkspaceSession;
	function RemoteSessionView({ read }: { read: () => Promise<unknown> }) {
		useQuery({ queryKey: ["remote-workspaces", "h_air"], queryFn: read, refetchOnMount: false });
		return <SessionChatSurface session={checking} hostId="h_air" />;
	}
	const sendDuringCheck = async (target: WorkspaceSession, cached: WorkspaceSession = target, seed?: (client: QueryClient) => void) => {
		conversationState.snapshot = { ...snapshotFor(session.id), controller: { state: "stopped" } };
		conversationCommandState.send = vi.fn().mockResolvedValue({});
	conversationCommandState.switchAndContinue = vi.fn().mockResolvedValue({ status: "ok" });
	conversationCommandState.switchAndContinuePending = false;
	conversationCommandState.switchAndContinueError = undefined;
	conversationCommandState.resetSwitchAndContinueError = vi.fn();
		const client = new QueryClient();
		listed(client, cached);
		seed?.(client);
		const view = render(<Wrapper client={client}><SessionChatSurface session={target} /></Wrapper>);
		await act(async () => {
			await sideMocks.workspaceSend?.("go on", undefined, "held-1");
		});
		const whenReady = conversationCommandState.send.mock.calls[0]?.[1] as Promise<void> | undefined;
		let released = false;
		void whenReady?.then(() => { released = true; }, () => {});
		await act(async () => {});
		return { client, view, whenReady, released: () => released };
	};

	it("holds a message sent during the check until the check is over", async () => {
		const { client, whenReady, released } = await sendDuringCheck(checking);
		expect(whenReady).toBeInstanceOf(Promise);
		expect(released()).toBe(false);
		await act(async () => { listed(client, { ...session, statusReadiness: "ready" }); });
		expect(released()).toBe(true);
	});

	it("keeps holding after the chat view goes away, until that session's check is over", async () => {
		const { client, view, released } = await sendDuringCheck(checking);
		view.unmount();
		await act(async () => {});
		expect(released()).toBe(false);
		await act(async () => { listed(client, { ...session, statusReadiness: "ready" }); });
		expect(released()).toBe(true);
	});

	it("waits for the resume when the check finds the agent exited", async () => {
		const { client, released } = await sendDuringCheck(checking);
		await act(async () => { listed(client, { ...session, statusReadiness: "ready", activity: { state: "exited", lastActivityAt: "2026-08-08T00:00:00Z" } }); });
		expect(released()).toBe(false);
		await act(async () => { listed(client, { ...session, statusReadiness: "ready", activity: { state: "idle", lastActivityAt: "2026-08-08T00:00:00Z" } }); });
		expect(released()).toBe(true);
	});

	it("waits on the session's own lookup when the list has no row for it", async () => {
		const { client, released } = await sendDuringCheck(checking, { ...session, id: "another" }, (seeded) => seeded.setQueryData(["session", session.id], checking));
		expect(released()).toBe(false);
		await act(async () => { client.setQueryData(["session", session.id], { ...session, statusReadiness: "ready" }); });
		expect(released()).toBe(true);
	});

	it("hands the message back when a new chat takes over the session's id", async () => {
		const held = { ...checking, createdAt: "2026-11-28T00:00:00Z" };
		const { client, whenReady } = await sendDuringCheck(held);
		const outcome = whenReady?.catch((error: unknown) => error);
		await act(async () => { listed(client, { ...session, statusReadiness: "ready", createdAt: "2026-11-28T01:00:00Z" }); });
		await expect(outcome).resolves.toMatchObject({ code: "SESSION_NOT_FOUND" });
	});

	it("hands the message back when the session is deleted during the check", async () => {
		const { client, whenReady } = await sendDuringCheck(checking);
		const outcome = whenReady?.catch((error: unknown) => error);
		await act(async () => { client.setQueryData(["workspaces"], [{ id: session.workspaceId, sessions: [] }]); });
		await expect(outcome).resolves.toMatchObject({ code: "SESSION_NOT_FOUND" });
	});

	it("hands the message back when the session's own lookup finds it gone while the list is failing", async () => {
		const { client, whenReady } = await sendDuringCheck(checking, { ...session, id: "another" }, (seeded) => seeded.setQueryData(["session", session.id], checking));
		const outcome = whenReady?.catch((error: unknown) => error);
		await act(async () => {
			await client.prefetchQuery({ queryKey: ["workspaces"], retry: false, queryFn: () => Promise.reject({ code: "PROJECTS_FAILED" }) });
		});
		expect(client.getQueryState(["workspaces"])?.status).toBe("error");
		await act(async () => {
			await client.prefetchQuery({ queryKey: ["session", session.id], retry: false, queryFn: () => Promise.reject({ code: "SESSION_NOT_FOUND" }) });
		});
		await expect(outcome).resolves.toMatchObject({ code: "SESSION_NOT_FOUND" });
	});

	it("sends at once when the check is already over", async () => {
		const { released } = await sendDuringCheck(checking, { ...session, statusReadiness: "ready" });
		expect(released()).toBe(true);
	});

	it("restores an archived chat instead of holding its message", async () => {
		const { whenReady } = await sendDuringCheck({ ...session, isTerminated: true, statusReadiness: "checking" });
		expect(whenReady).toBeUndefined();
	});

	it("hands /btw back during the check instead of sending it to the main chat", async () => {
		await sendDuringCheck(checking);
		conversationCommandState.send.mockClear();
		sideMocks.create.mockReset();
		await expect(sideMocks.workspaceSend!("/btw what is this?", undefined, "side-1")).rejects.toMatchObject({ code: "CHAT_SIDE_NOT_READY" });
		expect(conversationCommandState.send).not.toHaveBeenCalled();
		expect(sideMocks.create).not.toHaveBeenCalled();
	});

	it("holds Continue during the check", async () => {
		await sendDuringCheck(checking);
		conversationCommandState.send.mockClear();
		await userEvent.click(screen.getByRole("button", { name: "Continue test turn" }));
		expect(conversationCommandState.send).toHaveBeenCalledWith(expect.objectContaining({ continuation: true }), expect.any(Promise));
	});

	it.each(["BAD_PASSWORD", "DEVICE_REVOKED"])("hands the message back when the remote host refuses this device with %s", async (code) => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			conversationState.snapshot = { ...snapshotFor(session.id), controller: { state: "stopped" } };
			conversationCommandState.send = vi.fn().mockResolvedValue({});
	conversationCommandState.switchAndContinue = vi.fn().mockResolvedValue({ status: "ok" });
	conversationCommandState.switchAndContinuePending = false;
	conversationCommandState.switchAndContinueError = undefined;
	conversationCommandState.resetSwitchAndContinueError = vi.fn();
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			let refused = false;
			const read = vi.fn(async () => {
				if (refused) throw { code, message: "This computer is no longer paired." };
				return [{ id: session.workspaceId, sessions: [checking] }];
			});
			await client.prefetchQuery({ queryKey: ["remote-workspaces", "h_air"], queryFn: read });
			render(<Wrapper client={client}><RemoteSessionView read={read} /></Wrapper>);
			await act(async () => {
				await sideMocks.workspaceSend?.("go on", undefined, "held-1");
			});
			const outcome = (conversationCommandState.send.mock.calls[0]?.[1] as Promise<void>).catch((error: unknown) => error);
			refused = true;
			await act(async () => { vi.advanceTimersByTime(1_000); });
			await expect(outcome).resolves.toMatchObject({ code: "CHAT_CONTROLLER_NOT_READY" });
			await act(async () => { vi.advanceTimersByTime(5_000); });
			expect(read).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("refreshes a remote host's sessions only while its check runs", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			conversationState.snapshot = { ...snapshotFor(session.id), controller: { state: "stopped" } };
			conversationCommandState.send = vi.fn().mockResolvedValue({});
	conversationCommandState.switchAndContinue = vi.fn().mockResolvedValue({ status: "ok" });
	conversationCommandState.switchAndContinuePending = false;
	conversationCommandState.switchAndContinueError = undefined;
	conversationCommandState.resetSwitchAndContinueError = vi.fn();
			const client = new QueryClient();
			let readiness: WorkspaceSession["statusReadiness"] = "checking";
			const read = vi.fn(async () => [{ id: session.workspaceId, sessions: [{ ...session, statusReadiness: readiness }] }]);
			await client.prefetchQuery({ queryKey: ["remote-workspaces", "h_air"], queryFn: read });
			render(<Wrapper client={client}><RemoteSessionView read={read} /></Wrapper>);
			await act(async () => {
				await sideMocks.workspaceSend?.("go on", undefined, "held-1");
			});
			const whenReady = conversationCommandState.send.mock.calls[0]?.[1] as Promise<void>;
			await act(async () => { vi.advanceTimersByTime(1_000); });
			expect(read).toHaveBeenCalledTimes(2);
			readiness = "ready";
			await act(async () => {
				vi.advanceTimersByTime(1_000);
				await whenReady;
			});
			await act(async () => { vi.advanceTimersByTime(5_000); });
			expect(read).toHaveBeenCalledTimes(3);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("SessionChatSurface search reveal", () => {
	it("forwards a search result's matched message to the timeline", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		// A palette result hands its match over before navigating here.
		requestSessionSearchReveal("sess-1", {
			messageId: "msg-1",
			text: "the flaky login test",
		});
		render(
			<Wrapper client={client}>
				<SessionChatSurface session={session} />
			</Wrapper>,
		);
		// The timeline is what scrolls to and highlights the match, so the surface
		// must pass it through rather than only rendering the session.
		await waitFor(() => expect(screen.getByTestId("annotation-request")).toHaveTextContent("msg-1"));
		expect(screen.getByTestId("annotation-text")).toHaveTextContent("the flaky login test");
		// Consumed once: remounting must not jump again.
		expect(peekSessionSearchReveal("sess-1")).toBeUndefined();
	});

	// Found in review: a session first opened from a result consumed that target
	// and never listened for the next, so picking another result in the same
	// session (navigation keeps the surface mounted) left it pending.
	it("follows a second result in the session a result opened, without remounting", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		requestSessionSearchReveal("sess-1", { messageId: "msg-1", text: "flaky" });
		render(
			<Wrapper client={client}>
				<SessionChatSurface session={session} />
			</Wrapper>,
		);
		await waitFor(() => expect(screen.getByTestId("annotation-request")).toHaveTextContent("msg-1"));

		act(() => requestSessionSearchReveal("sess-1", { messageId: "msg-2", text: "timeout" }));
		await waitFor(() => expect(screen.getByTestId("annotation-request")).toHaveTextContent("msg-2"));
		expect(screen.getByTestId("annotation-text")).toHaveTextContent("timeout");
		expect(peekSessionSearchReveal("sess-1")).toBeUndefined();
	});

	it("only brings the chat forward for a docked request, which a chat loaded earlier may not hold yet", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const onSelectChat = vi.fn();
		requestSessionSearchReveal("sess-1", { messageId: "ask-1", text: "", docked: true });
		render(
			<Wrapper client={client}>
				<SessionChatSurface session={session} onSelectChat={onSelectChat} />
			</Wrapper>,
		);
		await waitFor(() => expect(onSelectChat).toHaveBeenCalled());
		act(() => requestSessionSearchReveal("sess-1", { messageId: "msg-1", text: "flaky" }));
		await waitFor(() => expect(screen.getByTestId("annotation-request")).toHaveTextContent("msg-1"));
		act(() => requestSessionSearchReveal("sess-1", { messageId: "ask-2", text: "", docked: true }));
		expect(onSelectChat).toHaveBeenCalledTimes(3);
		expect(screen.getByTestId("annotation-request")).toHaveTextContent("msg-1");
	});

	// A match on another machine is keyed by host and id. This machine's open
	// session with the same id must not take it, and that machine's session must.
	it("takes only its own machine's search target", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const remoteKey = sessionUiKey("sess-1", "h_air");
		requestSessionSearchReveal(remoteKey, { messageId: "msg-remote", text: "flaky", find: true });
		const local = render(
			<Wrapper client={client}>
				<SessionChatSurface session={session} />
			</Wrapper>,
		);
		expect(screen.getByTestId("annotation-request")).not.toHaveTextContent("msg-remote");
		expect(peekSessionSearchReveal(remoteKey)).toMatchObject({ messageId: "msg-remote" });
		local.unmount();

		render(
			<Wrapper client={client}>
				<SessionChatSurface session={session} hostId="h_air" />
			</Wrapper>,
		);
		await waitFor(() => expect(screen.getByTestId("annotation-request")).toHaveTextContent("msg-remote"));
		expect(peekSessionSearchReveal(remoteKey)).toBeUndefined();
	});

	// Main's find in chat (useChatFind) searches the whole history; a result
	// opens it on the matched word, anchored at the opened message, so
	// Enter/Shift+Enter step through that word's other occurrences.
	it("opens find in chat on the matched word, anchored at the opened message", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		requestSessionSearchReveal("sess-1", { messageId: "msg-1", text: "flaky", find: true });
		render(
			<Wrapper client={client}>
				<SessionChatSurface session={session} />
			</Wrapper>,
		);
		await waitFor(() => expect(screen.getByTestId("find-request")).toHaveTextContent("flaky@msg-1"));
		expect(screen.getByTestId("annotation-request")).toHaveTextContent("msg-1");
	});

	it("sends a new find request for every result, even with the same word", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		requestSessionSearchReveal("sess-1", { messageId: "msg-1", text: "flaky", find: true });
		render(
			<Wrapper client={client}>
				<SessionChatSurface session={session} />
			</Wrapper>,
		);
		await waitFor(() => expect(screen.getByTestId("find-request")).toHaveTextContent("flaky@msg-1"));
		const first = screen.getByTestId("find-request").dataset.requestId;

		act(() => requestSessionSearchReveal("sess-1", { messageId: "msg-2", text: "flaky", find: true }));
		await waitFor(() => expect(screen.getByTestId("find-request")).toHaveTextContent("flaky@msg-2"));
		expect(screen.getByTestId("find-request").dataset.requestId).not.toBe(first);
	});

	// Found in review: an orchestrator with nothing cached first renders a
	// placeholder conversation whose id is the session's. Find opened on it
	// closed when the real conversation replaced it, and the unchanged request
	// never opened it again. The match is held until its conversation is shown.
	it("holds an orchestrator result's match until its conversation has loaded", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const orchestrator = { ...session, kind: "orchestrator" } satisfies WorkspaceSession;
		const loaded = conversationState.snapshot;
		conversationState.snapshot = undefined;
		conversationState.isLoading = true;
		try {
			requestSessionSearchReveal("sess-1", { messageId: "msg-1", text: "flaky", find: true });
			const tree = () => <Wrapper client={client}><SessionChatSurface session={orchestrator} /></Wrapper>;
			const view = render(tree());
			// The placeholder is on screen, and the match is not handed to it.
			expect(screen.getByTestId("conversation-id")).toHaveTextContent("sess-1");
			expect(screen.getByTestId("find-request")).toBeEmptyDOMElement();
			expect(screen.getByTestId("annotation-request")).toBeEmptyDOMElement();
			// Taken from the hand-off all the same: a later visit must not replay it.
			expect(peekSessionSearchReveal("sess-1")).toBeUndefined();

			conversationState.snapshot = loaded;
			conversationState.isLoading = false;
			view.rerender(tree());
			await waitFor(() => expect(screen.getByTestId("find-request")).toHaveTextContent("flaky@msg-1"));
			expect(screen.getByTestId("conversation-id")).toHaveTextContent("conv-sess-1");
			expect(screen.getByTestId("annotation-request")).toHaveTextContent("msg-1");
		} finally {
			conversationState.snapshot = loaded;
			conversationState.isLoading = false;
		}
	});

	it("drops the find request once the chat has applied it", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		requestSessionSearchReveal("sess-1", { messageId: "msg-1", text: "flaky", find: true });
		render(
			<Wrapper client={client}>
				<SessionChatSurface session={session} />
			</Wrapper>,
		);
		await waitFor(() => expect(screen.getByTestId("find-request")).toHaveTextContent("flaky@msg-1"));
		await userEvent.click(screen.getByRole("button", { name: "Apply find request" }));
		expect(screen.getByTestId("find-request")).toBeEmptyDOMElement();
	});

	// Find in chat searches user and assistant text only; a word matched in a
	// command's output would open it on "No results".
	it("opens no find for a match outside the message's words", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		requestSessionSearchReveal("sess-1", { messageId: "msg-1", text: "ECONNRESET" });
		render(
			<Wrapper client={client}>
				<SessionChatSurface session={session} />
			</Wrapper>,
		);
		await waitFor(() => expect(screen.getByTestId("annotation-request")).toHaveTextContent("msg-1"));
		expect(screen.getByTestId("find-request")).toBeEmptyDOMElement();
	});

	it("opens no find for a match without text", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		requestSessionSearchReveal("sess-1", { messageId: "msg-1", text: "  ", find: true });
		render(
			<Wrapper client={client}>
				<SessionChatSurface session={session} />
			</Wrapper>,
		);
		await waitFor(() => expect(screen.getByTestId("annotation-request")).toHaveTextContent("msg-1"));
		expect(screen.getByTestId("find-request")).toBeEmptyDOMElement();
	});
});

describe("SessionChatSurface prompt suggestions", () => {
	function settleConversation() {
		conversationState.snapshot = {
			...snapshotFor(session.id),
			turns: [{ id: "turn-1", state: "completed", requestedAt: "2026-10-12T00:00:00Z" }],
		};
		postMock.mockResolvedValue({ data: { turnId: "turn-1", prompt: "Explain the fix." } });
	}

	it("forwards a settled conversation suggestion and hides it while new work is fenced", async () => {
		settleConversation();
		const client = new QueryClient();
		const tree = (newWorkDisabled = false) =>
			<Wrapper client={client}><SessionChatSurface session={session} newWorkDisabled={newWorkDisabled} /></Wrapper>;
		const view = render(tree());
		await waitFor(() => expect(screen.getByTestId("prompt-suggestion")).toHaveTextContent("Explain the fix."));
		view.rerender(tree(true));
		expect(screen.getByTestId("prompt-suggestion")).toBeEmptyDOMElement();
		view.rerender(tree());
		expect(screen.getByTestId("prompt-suggestion")).toHaveTextContent("Explain the fix.");
		expect(postMock).toHaveBeenCalledOnce();
	});

	it("waits for the target controller to become ready even when its last turn is completed", async () => {
		settleConversation();
		conversationState.snapshot = { ...conversationState.snapshot, capabilities: [], controller: { state: "connecting" } };
		const client = new QueryClient();
		const tree = () => <Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>;
		const view = render(tree());
		expect(postMock).not.toHaveBeenCalled();
		conversationState.snapshot = { ...conversationState.snapshot, capabilities: [], controller: { state: "ready" } };
		view.rerender(tree());
		await waitFor(() => expect(postMock).toHaveBeenCalledOnce());
	});

	it("keeps an in-flight suggestion while a file pane temporarily hides the composer", async () => {
		settleConversation();
		let signal: AbortSignal | undefined;
		let resolve!: (value: unknown) => void;
		postMock.mockImplementation((_path, options: { signal: AbortSignal }) => {
			signal = options.signal;
			return new Promise((complete) => { resolve = complete; });
		});
		const client = new QueryClient();
		const tree = (workspaceFileActive = false) => <Wrapper client={client}><SessionChatSurface session={session} workspaceFileActive={workspaceFileActive} /></Wrapper>;
		const view = render(tree());
		await waitFor(() => expect(postMock).toHaveBeenCalledOnce());
		view.rerender(tree(true));
		expect(signal?.aborted).toBe(false);
		expect(screen.getByTestId("prompt-suggestion")).toBeEmptyDOMElement();
		await act(async () => resolve({ data: { turnId: "turn-1", prompt: "Explain the fix." } }));
		view.rerender(tree());
		await waitFor(() => expect(screen.getByTestId("prompt-suggestion")).toHaveTextContent("Explain the fix."));
		expect(postMock).toHaveBeenCalledOnce();
	});

	it.each([
		{ workspaceFileActive: true },
		{ workspaceActiveTabKey: "file:README.md" },
		{ reviewerChatSelected: true },
		{ reviewerTarget: { kind: "reviewer" as const, handleId: "review-1", harness: "codex", sessionId: session.id } },
		{ shellTarget: { kind: "shell" as const, handleId: "shell-1", generation: "generation-1", title: "Shell" } },
		{ controllerTransitioning: true },
		{ agentResuming: true },
	])("does not generate while the primary chat is inactive or blocked %#", (props) => {
		settleConversation();
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} {...props} /></Wrapper>);
		expect(postMock).not.toHaveBeenCalled();
		expect(screen.getByTestId("prompt-suggestion")).toBeEmptyDOMElement();
	});
});

describe("SessionChatSurface link routing", () => {
	it.each(["a saved page", "no saved page"])("holds only sending while the conversation loads over %s", (page) => {
		conversationState.snapshot = undefined;
		conversationState.savedSnapshot = page === "a saved page" ? snapshotFor(session.id) : undefined;
		conversationState.isLoading = true;
		const tree = <Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>;
		const view = render(tree);
		const mounted = screen.getByText(`Mounted ${session.id}`);
		expect(mounted.closest("[inert]")).toBeNull();
		expect(screen.getByTestId("composer-locked")).toBeEmptyDOMElement();
		expect(screen.getByTestId("send-blocked")).not.toBeEmptyDOMElement();
		expect(screen.getByRole("status")).toHaveTextContent("Loading conversation");
		if (page === "a saved page") expect(screen.getByTestId("can-answer")).toHaveTextContent("false false");

		conversationState.snapshot = snapshotFor(session.id);
		conversationState.isLoading = false;
		view.rerender(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		expect(screen.getByText(`Mounted ${session.id}`)).toBe(mounted);
		expect(screen.getByTestId("send-blocked")).toBeEmptyDOMElement();
		expect(screen.getByTestId("can-answer")).toHaveTextContent("true true");
	});

	it.each([
		["its saved page", { model: "gpt-saved", reasoningEffort: "high" }, { model: "gpt-saved", reasoningEffort: "high" }, "gpt-listed"],
		["the session list", undefined, { model: "gpt-listed", reasoningEffort: "high" }, "gpt-listed"],
		["the agent's default", undefined, { model: undefined, reasoningEffort: "high" }, undefined],
	])("names the agent, model and effort from %s while the conversation loads", (_source, saved, shown, listed) => {
		conversationState.snapshot = undefined;
		conversationState.savedSnapshot = saved ? { ...snapshotFor(session.id), settings: saved } : undefined;
		conversationState.isLoading = true;
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={{ ...session, model: listed, effort: "high" }} /></Wrapper>);
		expect(sideMocks.settingsReady).toBe(true);
		expect(sideMocks.agentSwitch).toBeDefined();
		expect(sideMocks.shownSettings).toEqual(shown);
	});

	it("keeps orchestrator chat mounted until its conversation and provisioning are ready", () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const orchestrator = { ...session, kind: "orchestrator" as const, provisionState: "provisioning" as const };
		useUiStore.getState().setProjectProvisioning(session.workspaceId, true);
		conversationState.snapshot = undefined;
		conversationState.isLoading = true;
		const tree = (provisionState: "provisioning" | "ready" = "provisioning") =>
			<Wrapper client={queryClient}><SessionChatSurface session={{ ...orchestrator, provisionState }} /></Wrapper>;
		const view = render(tree());
		const mounted = screen.getByText(`Mounted ${session.id}`);
		expect(screen.queryByText("Loading conversation")).not.toBeInTheDocument();
		view.rerender(tree("ready"));
		expect(useUiStore.getState().provisioningProjectIds.has(session.workspaceId)).toBe(true);
		conversationState.snapshot = snapshotFor(session.id);
		conversationState.isLoading = false;
		view.rerender(tree());
		expect(useUiStore.getState().provisioningProjectIds.has(session.workspaceId)).toBe(true);
		view.rerender(tree("ready"));
		expect(screen.getByText(`Mounted ${session.id}`)).toBe(mounted);
		expect(useUiStore.getState().provisioningProjectIds.has(session.workspaceId)).toBe(false);
	});

	it("asks an orchestrator for the project's first task until the project shows a worker", () => {
		const orchestrator = { ...session, id: "proj-1-orchestrator", kind: "orchestrator" as const };
		const project = (sessions: WorkspaceSession[]) => [{ id: session.workspaceId, name: "proj", kind: "single_repo", path: "/tmp/proj", type: "main", sessions }];
		const headingWith = (projects: ReturnType<typeof project> | undefined, chat: WorkspaceSession = orchestrator) => {
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			if (projects) queryClient.setQueryData(workspaceQueryKey, projects);
			conversationState.snapshot = snapshotFor(chat.id);
			const view = render(<Wrapper client={queryClient}><SessionChatSurface session={chat} /></Wrapper>);
			const text = screen.getByTestId("welcome-heading").textContent;
			view.unmount();
			return text;
		};
		// The project list hasn't loaded: "first task", so a new project never switches heading.
		expect(headingWith(undefined)).toBe("Give your orchestrator its first task");
		expect(headingWith(project([orchestrator]))).toBe("Give your orchestrator its first task");
		// Once the project has a worker, the chat's usual orchestrator heading.
		expect(headingWith(project([orchestrator, session]))).toBe("");
		// A worker's chat keeps the chat's own heading.
		expect(headingWith(project([orchestrator, session]), session)).toBe("");
	});

	it("releases project loading to show a failed orchestrator's retry UI", () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		useUiStore.getState().setProjectProvisioning(session.workspaceId, true);
		conversationState.snapshot = snapshotFor(session.id);
		render(<Wrapper client={queryClient}><SessionChatSurface session={{ ...session, kind: "orchestrator", provisionState: "failed", provisionError: "branch already checked out" }} /></Wrapper>);
		expect(useUiStore.getState().provisioningProjectIds.has(session.workspaceId)).toBe(false);
	});

	it("keeps OpenCode approvals writable when its provider supplies Build/Plan mode", () => {
		conversationState.snapshot = { capabilities: ["config_options"], harness: "opencode" };
		configState.options = [{
			id: "mode",
			name: "Mode",
			category: "mode",
			type: "select",
			currentValue: "build",
			choices: [{ value: "build", name: "Build" }, { value: "plan", name: "Plan" }],
		}];
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });

		render(<Wrapper client={queryClient}><SessionChatSurface session={{ ...session, provider: "opencode" }} /></Wrapper>);

		expect(screen.getByTestId("turn-settings-available")).toHaveTextContent("true");
	});

	it("leaves switched-off models out of a provider's model option, keeping its current value", async () => {
		conversationState.snapshot = { capabilities: ["config_options"], harness: "opencode" };
		configState.loaded = true;
		configState.options = [
			{
				id: "model", name: "Model", category: "model", type: "select", currentValue: "model-c",
				choices: [{ value: "model-a", name: "A" }, { value: "model-b", name: "B" }, { value: "model-c", name: "C" }],
			},
			{
				id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "build",
				choices: [{ value: "build", name: "Build" }, { value: "plan", name: "Plan" }],
			},
		];
		getMock.mockImplementation(async (path: string) => path === "/api/v1/settings"
			? { data: { defaultSessionMode: "chat", chatHarnesses: [], harnessDefaults: { opencode: { disabledModels: ["model-b", "model-c"] } } }, error: undefined, response: { status: 200 } }
			: { data: {}, error: undefined, response: { status: 200 } });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });

		render(<Wrapper client={queryClient}><SessionChatSurface session={{ ...session, provider: "opencode" }} /></Wrapper>);

		await waitFor(() => expect(screen.getByTestId("config-option-model")).toHaveTextContent("model-a,model-c"));
		expect(screen.getByTestId("config-option-mode")).toHaveTextContent("build,plan");
	});

	it.each(["binding", "list"])("hides device choices while refreshing a stale local %s", async (read) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
		const binding = ["agent-accounts", "session", session.id];
		const key = read === "binding" ? binding : ["agent-accounts"];
		client.setQueryData(binding, { claude: "a" });
		const accounts = [{ provider: "claude", id: "a", device: true, default: true, signedIn: true }];
		client.setQueryData(["agent-accounts"], accounts);
		await client.invalidateQueries({ queryKey: key, exact: true });
		client.setQueryData(["agent-models", "claude-code", ""], { models: [{ id: "device-only", label: "Device" }] });
		conversationState.snapshot = { capabilities: [], harness: "claude-code" };
		conversationState.models = [{ id: "live", displayName: "Live", default: true }];
		const pending = Promise.withResolvers<unknown>();
		const endpoint = read === "binding" ? "/api/v1/agents/accounts/sessions/{sessionId}" : "/api/v1/agents/accounts";
		getMock.mockImplementation(async (path: string) => path === endpoint ? pending.promise : { data: {} });
		render(<Wrapper client={client}><SessionChatSurface session={{ ...session, provider: "claude-code" }} /></Wrapper>);
		await waitFor(() => expect(client.isFetching({ queryKey: key, exact: true })).toBe(1));
		expect(screen.getByTestId("model-list")).toHaveTextContent(/^live$/);
		await act(async () => pending.resolve({ data: read === "binding" ? { claude: "a" } : { accounts } }));
		await waitFor(() => expect(screen.getByTestId("model-list")).toHaveTextContent(/^device-only$/));
	});

	it("drops a late device fallback after a local chat switches logins and keeps its controller's list", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
		const device = { provider: "claude", id: "a", device: true, default: true, signedIn: true };
		const key = ["agent-accounts", "session", session.id];
		client.setQueryData(["agent-accounts"], [device]);
		client.setQueryData(key, { claude: "a" });
		conversationState.snapshot = { capabilities: [], harness: "claude-code" };
		conversationState.models = [{ id: "live", displayName: "Live", default: true }];
		const pending = Promise.withResolvers<unknown>();
		const catalog = vi.fn(() => pending.promise);
		getMock.mockImplementation(async (path: string) => path === "/api/v1/agents/{agent}/models" ? catalog() : { data: {} });
		render(<Wrapper client={client}><SessionChatSurface session={{ ...session, provider: "claude-code" }} /></Wrapper>);
		await waitFor(() => expect(catalog).toHaveBeenCalledOnce());
		await act(async () => {
			client.setQueryData(["agent-accounts"], [device, { ...device, id: "b", device: false, default: false }]);
			client.setQueryData(key, { claude: "b" });
		});
		await waitFor(() => expect(sideMocks.agentSwitch?.account?.value).toBe("b"));
		await act(async () => pending.resolve({ data: { agentId: "claude-code", models: [{ id: "device-only", label: "Device" }] } }));
		await waitFor(() => expect(client.isFetching()).toBe(0));
		await act(async () => { client.setQueryData(["agent-models", "claude-code", ""], { models: [{ id: "device-only", label: "Device" }] }); });
		await waitFor(() => expect(screen.getByTestId("model-list")).toHaveTextContent(/^live$/));
		expect(catalog).toHaveBeenCalledOnce();
	});

	it("matches Claude's family aliases to the catalog models switched off in Settings", async () => {
		conversationState.snapshot = { capabilities: ["config_options"], harness: "claude-code" };
		configState.loaded = true;
		configState.options = [{
			id: "model", name: "Model", category: "model", type: "select", currentValue: "default",
			choices: [{ value: "default", name: "Default" }, { value: "opus", name: "Opus" }, { value: "sonnet", name: "Sonnet" }, { value: "haiku", name: "Haiku" }],
		}];
		getMock.mockImplementation(async (path: string) => path === "/api/v1/settings"
			? { data: { defaultSessionMode: "chat", chatHarnesses: [], harnessDefaults: { "claude-code": { disabledModels: ["claude-opus-5-5"] } } }, error: undefined, response: { status: 200 } }
			: path === "/api/v1/agents/{agent}/models"
				? { data: { agentId: "claude-code", models: [
					{ id: "claude-opus-5-5", label: "Claude Opus 5.5" },
					{ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
					{ id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
				] }, error: undefined, response: { status: 200 } }
				: { data: {}, error: undefined, response: { status: 200 } });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });

		queryClient.setQueryData(["agent-accounts"], [{ id: "cli", provider: "claude", device: true, default: true, signedIn: true }]);
		queryClient.setQueryData(["agent-accounts", "session", session.id], { claude: "cli" });
		queryClient.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
		render(<Wrapper client={queryClient}><SessionChatSurface session={{ ...session, provider: "claude-code" }} /></Wrapper>);

		await waitFor(() => expect(screen.getByTestId("config-option-model")).toHaveTextContent("default,sonnet,haiku"));
	});

	it.each(["opus", undefined])("keeps the current Claude alias label when its concrete model is disabled (snapshot model %s)", async (snapshotModel) => {
		conversationState.snapshot = { capabilities: ["config_options"], harness: "claude-code", settings: { model: snapshotModel } };
		configState.loaded = true;
		configState.options = [{
			id: "model", name: "Model", category: "model", type: "select", currentValue: "opus",
			choices: [{ value: "opus", name: "Opus" }, { value: "sonnet", name: "Sonnet" }],
		}];
		getMock.mockImplementation(async (path: string) => path === "/api/v1/settings"
			? { data: { defaultSessionMode: "chat", chatHarnesses: [], harnessDefaults: { "claude-code": { disabledModels: ["claude-opus-5-5"] } } }, error: undefined, response: { status: 200 } }
			: path === "/api/v1/agents/{agent}/models"
				? { data: { agentId: "claude-code", models: [
					{ id: "claude-opus-5-5", label: "Claude Opus 5.5" },
					{ id: "claude-opus-4-9", label: "Claude Opus 4.9" },
					{ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
				] }, error: undefined, response: { status: 200 } }
				: { data: {}, error: undefined, response: { status: 200 } });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });

		queryClient.setQueryData(["agent-accounts"], [{ id: "cli", provider: "claude", device: true, default: true, signedIn: true }]);
		queryClient.setQueryData(["agent-accounts", "session", session.id], { claude: "cli" });
		queryClient.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
		render(<Wrapper client={queryClient}><SessionChatSurface session={{ ...session, provider: "claude-code" }} /></Wrapper>);

		await waitFor(() => expect(queryClient.isFetching()).toBe(0));
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Opus 5.5"));
		expect(screen.getByTestId("config-option-model")).toHaveTextContent("opus,sonnet");
	});

	it("does not report idle work before the conversation snapshot loads", () => {
		conversationState.snapshot = undefined;
		conversationState.isLoading = true;
		const onConversationWorkChange = vi.fn();
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});

		render(
			<Wrapper client={queryClient}>
				<SessionChatSurface
					session={session}
					onConversationWorkChange={onConversationWorkChange}
				/>
			</Wrapper>,
		);

		expect(onConversationWorkChange).not.toHaveBeenCalled();
	});

	it("does not attribute a previous session snapshot's work to the destination", () => {
		conversationState.snapshot = {
			...snapshotFor("sess-previous"),
			controller: { state: "busy" },
			turns: [
				{
					id: "turn-previous",
					state: "running",
					requestedAt: "2026-08-25T09:00:00Z",
				},
			],
		};
		const onConversationWorkChange = vi.fn();
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});

		render(
			<Wrapper client={queryClient}>
				<SessionChatSurface
					session={session}
					onConversationWorkChange={onConversationWorkChange}
				/>
			</Wrapper>,
		);

		expect(onConversationWorkChange).not.toHaveBeenCalled();
	});

	it("reports live and queued Chat work to the interface-switch owner", async () => {
		conversationState.snapshot = {
			capabilities: [],
			controller: { state: "busy" },
			turns: [
				{ id: "turn-running", state: "running", requestedAt: "2026-08-25T09:00:00Z" },
				{ id: "turn-queued", state: "queued", requestedAt: "2026-08-25T09:00:01Z" },
			],
		};
		const onConversationWorkChange = vi.fn();
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});

		render(
			<Wrapper client={queryClient}>
				<SessionChatSurface
					session={session}
					onConversationWorkChange={onConversationWorkChange}
				/>
			</Wrapper>,
		);

		await waitFor(() => {
			expect(onConversationWorkChange).toHaveBeenLastCalledWith({
				controllerBusy: true,
				hasRunningTurn: true,
				queuedTurnCount: 1,
			});
		});
	});

	it("reports pending local work while the cached conversation snapshot is idle", async () => {
		conversationState.snapshot = {
			capabilities: [],
			controller: { state: "ready" },
			turns: [],
		};
		conversationCommandState.busy = true;
		const onConversationWorkChange = vi.fn();
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});

		render(
			<Wrapper client={queryClient}>
				<SessionChatSurface
					session={session}
					onConversationWorkChange={onConversationWorkChange}
				/>
			</Wrapper>,
		);

		await waitFor(() => {
			expect(onConversationWorkChange).toHaveBeenLastCalledWith({
				controllerBusy: true,
				hasRunningTurn: false,
				queuedTurnCount: 0,
			});
		});
	});

	it("takes a reaction that joined running work as delivered", async () => {
		conversationState.snapshot = {
			capabilities: [],
			controller: { state: "ready" },
			turns: [],
			items: [{ kind: "activity", id: "reaction", turnId: "wake", sequence: 2, revision: 0, activityKind: "system", status: "completed", summary: "Steered: 👍", createdAt: "2026-08-11T10:01:00Z",
				detail: { event: "steer", origin: "human", text: "👍", clientMessageId: "c1", content: [{ type: "excerpt", excerpt: { reference: { id: "bot-reaction:1" } } }] } }],
		};
		conversationCommandState.pendingAcceptedTurnId = "turn-reaction";
		conversationCommandState.pendingAcceptedRequestId = "c1";
		conversationCommandState.localEchos = [{ clientMessageId: "c1", turnId: "turn-reaction", text: "👍", createdAt: "2026-08-11T10:01:00Z" }];
		render(<Wrapper client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}><SessionChatSurface session={session} /></Wrapper>);

		await waitFor(() => expect(conversationCommandState.acknowledgeAcceptedTurn).toHaveBeenCalledWith("turn-reaction"));
		expect(conversationCommandState.acknowledgeLocalEcho).toHaveBeenCalledWith("turn-reaction");
	});

	it("reports an accepted local turn while the conversation snapshot is still stale", async () => {
		conversationState.snapshot = {
			capabilities: [],
			controller: { state: "ready" },
			turns: [],
		};
		conversationCommandState.pendingAcceptedTurnId = "turn-accepted";
		const onConversationWorkChange = vi.fn();
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});

		render(
			<Wrapper client={queryClient}>
				<SessionChatSurface
					session={session}
					onConversationWorkChange={onConversationWorkChange}
				/>
			</Wrapper>,
		);

		await waitFor(() => {
			expect(onConversationWorkChange).toHaveBeenLastCalledWith({
				controllerBusy: true,
				hasRunningTurn: false,
				queuedTurnCount: 0,
			});
		});
	});

	it("returns to idle after the accepted turn appears in the conversation snapshot", async () => {
		conversationState.snapshot = {
			capabilities: [],
			controller: { state: "ready" },
			turns: [
				{
					id: "turn-accepted",
					state: "completed",
					requestedAt: "2026-08-25T09:00:00Z",
				},
			],
		};
		conversationCommandState.pendingAcceptedTurnId = "turn-accepted";
		const onConversationWorkChange = vi.fn();
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});

		render(
			<Wrapper client={queryClient}>
				<SessionChatSurface
					session={session}
					onConversationWorkChange={onConversationWorkChange}
				/>
			</Wrapper>,
		);

		await waitFor(() => {
			expect(conversationCommandState.acknowledgeAcceptedTurn).toHaveBeenCalledWith(
				"turn-accepted",
			);
			expect(onConversationWorkChange).toHaveBeenLastCalledWith({
				controllerBusy: false,
				hasRunningTurn: false,
				queuedTurnCount: 0,
			});
		});
	});

	it("opens a plain Chat link in the active worker AO Browser", async () => {
		const user = userEvent.setup();
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const invalidate = vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue(undefined);

		render(
			<Wrapper client={queryClient}>
				<SessionChatSurface session={session} />
			</Wrapper>,
		);
		await user.click(screen.getByRole("button", { name: "Open chat link" }));

		expect(useUiStore.getState().inspectorSessions[session.id]).toMatchObject({
			isOpen: true,
			view: "browser",
		});
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/preview", {
			params: { path: { sessionId: session.id } },
			body: { url: LINK },
		});
		await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: workspaceQueryKey }));
	});

	it("asks the confined preview resolver to open a report that Files has not indexed yet", async () => {
		const user = userEvent.setup();
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});

		render(
			<Wrapper client={queryClient}>
				<SessionChatSurface session={session} onOpenLinkInBrowser={vi.fn()} />
			</Wrapper>,
		);
		await user.click(screen.getByRole("button", { name: "Open report link" }));

		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/preview", {
			params: { path: { sessionId: session.id } },
			body: { url: REPORT_LINK, requireWorkspaceFile: true },
		});
	});

	it("opens a plain Chat link from an active orchestrator in its Browser panel", async () => {
		const user = userEvent.setup();
		const openInNewTab = vi.fn().mockResolvedValue(undefined);
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const orchestratorSession = {
			...session,
			id: "proj-1-orchestrator",
			title: "orchestrator",
			kind: "orchestrator",
		} satisfies WorkspaceSession;

		try {
			render(
				<Wrapper client={queryClient}>
					<SessionChatSurface session={orchestratorSession} onOpenLinkInBrowser={openInNewTab} />
				</Wrapper>,
			);
			await user.click(screen.getByRole("button", { name: "Open chat link" }));

			expect(useUiStore.getState().inspectorSessions[orchestratorSession.id]).toMatchObject({ isOpen: true, view: "browser" });
			expect(openInNewTab).toHaveBeenCalledWith(LINK);
			expect(postMock).not.toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/preview", expect.anything());
		} finally {
			queryClient.clear();
		}
	});

	it("never opens or reveals Browser from a finished agent reply's links, but a click still opens them", async () => {
		// The app must not guess from reply text: agents open Browser explicitly
		// with `ao preview` or `ao browser open`.
		workspacePathsState.paths = ["test-ui.html"];
		const user = userEvent.setup();
		const localSession = { ...session, id: "session-reply-links" };
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const openInBrowser = vi.fn().mockResolvedValue(undefined);
		const userMessage = {
			kind: "message", id: "user-1", sequence: 1, revision: 1, role: "user", origin: "human",
			text: "Build the page", streaming: false, createdAt: "2026-08-08T00:00:01Z",
		} satisfies ConversationMessage;
		const reply = (streaming: boolean, revision: number) => ({
			kind: "message", id: "assistant-1", sequence: 2, revision, role: "assistant", origin: "provider",
			text: "Done: https://example.com/result and [`test-ui.html`](/tmp/worktree/test-ui.html)",
			streaming, createdAt: "2026-08-08T00:00:02Z",
		}) satisfies ConversationMessage;
		const renderSurface = () => (
			<Wrapper client={queryClient}><SessionChatSurface session={localSession} onOpenLinkInBrowser={openInBrowser} /></Wrapper>
		);

		// A reply already finished when the chat mounts, then one that finishes while it is open.
		conversationState.snapshot = { capabilities: [], items: [userMessage, reply(false, 1)], latestSequence: 2 };
		const view = render(renderSurface());
		conversationState.snapshot = { capabilities: [], items: [userMessage, reply(true, 2)], latestSequence: 2 };
		view.rerender(renderSurface());
		conversationState.snapshot = { capabilities: [], items: [userMessage, reply(false, 3)], latestSequence: 2 };
		view.rerender(renderSurface());
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(openInBrowser).not.toHaveBeenCalled();
		expect(postMock).not.toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/preview", expect.anything());
		expect(getMock).not.toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/workspace/resolve", expect.anything());
		expect(useUiStore.getState().inspectorSessions[localSession.id]).toBeUndefined();

		await user.click(screen.getByRole("button", { name: "Open chat link" }));
		expect(openInBrowser).toHaveBeenCalledWith(LINK);
		expect(useUiStore.getState().inspectorSessions[localSession.id]).toMatchObject({ isOpen: true, view: "browser" });
	});

	it("opens each plain Chat link in a new AO Browser tab", async () => {
		const user = userEvent.setup();
		const openInNewTab = vi.fn().mockResolvedValue(undefined);
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});

		render(
			<Wrapper client={queryClient}>
				<SessionChatSurface session={session} onOpenLinkInBrowser={openInNewTab} />
			</Wrapper>,
		);
		await user.click(screen.getByRole("button", { name: "Open chat link" }));

		expect(openInNewTab).toHaveBeenCalledWith(LINK);
		expect(postMock).not.toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/preview", expect.anything());
	});

	it("forwards session tab actions into the chat workspace", () => {
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		render(
			<Wrapper client={queryClient}>
				<SessionChatSurface
					session={session}
					sessionTabAction={<button type="button">Session actions</button>}
				/>
			</Wrapper>,
		);

		expect(screen.getByRole("button", { name: "Session actions" })).toBeInTheDocument();
	});

	it("fences new work without applying the decision-blocking agent lock", () => {
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		render(
			<Wrapper client={queryClient}>
				<SessionChatSurface session={session} newWorkDisabled />
			</Wrapper>,
		);

		expect(screen.getByTestId("chat-agent-input")).toHaveAttribute("data-disabled", "false");
		expect(screen.getByTestId("chat-new-work")).toHaveAttribute("data-disabled", "true");
	});

	it("keeps a selected shell renderable when the conversation is unavailable", () => {
		conversationState.snapshot = undefined;
		conversationState.unavailable = { message: "Controller is unavailable" };
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});

		render(
			<Wrapper client={queryClient}>
				<SessionChatSurface
					session={session}
					shellTarget={{
						kind: "shell",
						handleId: "shell-1",
						sessionId: session.id,
						title: "shell",
						generation: "2026-08-16T00:00:00Z",
					}}
				/>
			</Wrapper>,
		);

		expect(screen.getByTestId("shell-target")).toHaveTextContent("shell-1");
		expect(screen.queryByText("Conversation unavailable")).not.toBeInTheDocument();
	});

	it("offers the interface switch when the conversation is unavailable", () => {
		conversationState.snapshot = undefined;
		conversationState.unavailable = { message: "Controller is unavailable" };
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		render(
			<Wrapper client={queryClient}>
				<SessionChatSurface session={session} interfaceSwitch={{ control: <button type="button">Switch to terminal UI</button> }} />
			</Wrapper>,
		);
		expect(screen.getByText("Conversation unavailable")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Switch to terminal UI" })).toBeInTheDocument();
	});

	it("offers the interface switch when the conversation cannot be loaded", () => {
		vi.useFakeTimers();
		const reportSetUp = vi.fn();
		conversationState.snapshot = undefined;
		conversationState.error = "Could not load this conversation.";
		render(
			<Wrapper client={new QueryClient()}>
				<ReportChatSetUp.Provider value={reportSetUp}>
					<SessionChatSurface session={session} interfaceSwitch={{ control: <button type="button">Switch to terminal UI</button> }} />
				</ReportChatSetUp.Provider>
			</Wrapper>,
		);
		// A loader over this screen is cleared after a wait, so the error can be read.
		expect(reportSetUp).not.toHaveBeenCalled();
		act(() => vi.advanceTimersByTime(STALLED_SETUP_MS));
		expect(reportSetUp).toHaveBeenCalledTimes(1);
		vi.useRealTimers();
		expect(screen.getByText("Could not load this conversation.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Switch to terminal UI" })).toBeInTheDocument();
	});

	it("remounts the chat workspace when switching between chat sessions", () => {
		const first = { ...session, id: "proj-orchestrator-1", kind: "orchestrator" as const };
		const second = { ...session, id: "proj-orchestrator-2", kind: "orchestrator" as const };
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		conversationState.snapshot = snapshotFor(first.id);

		const view = render(
			<Wrapper client={queryClient}>
				<SessionChatSurface session={first} />
			</Wrapper>,
		);

		expect(screen.getByText("Mounted proj-orchestrator-1")).toBeInTheDocument();
		expect(screen.getByText("Rendered proj-orchestrator-1")).toBeInTheDocument();

		conversationState.snapshot = snapshotFor(second.id);
		view.rerender(
			<Wrapper client={queryClient}>
				<SessionChatSurface session={second} />
			</Wrapper>,
		);

		expect(screen.getByText("Mounted proj-orchestrator-2")).toBeInTheDocument();
		expect(screen.getByText("Rendered proj-orchestrator-2")).toBeInTheDocument();
		expect(screen.queryByText("Mounted proj-orchestrator-1")).not.toBeInTheDocument();
	});
});


describe("controller catalogs during an interface handoff", () => {
	it("hides a stale catalog error while a hibernated controller is offline", () => {
		configState.error = "the agent controller for this session is not running";
		conversationState.snapshot = { capabilities: ["config_options"], controller: { state: "hibernated" } };
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		expect(screen.getByTestId("config-option-error")).toBeEmptyDOMElement();
	});

	it.each(["stopped", "connecting", "ready"] as const)("waits through handoff with a %s snapshot, then loads catalogs", (state) => {
		conversationState.snapshot = { capabilities: ["config_options"], controller: { state } };
		const client = new QueryClient();
		const { rerender } = render(<Wrapper client={client}><SessionChatSurface session={session} controllerTransitioning /></Wrapper>);
		for (const hook of [useConversationConfigOptions, useConversationModels, useConversationSkills]) {
			expect(catalogCall(hook)).toEqual([session.id, false, undefined]);
		}

		conversationState.snapshot = { capabilities: ["config_options"], controller: { state: "ready" } };
		rerender(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);
		for (const hook of [useConversationConfigOptions, useConversationModels, useConversationSkills]) {
			expect(catalogCall(hook)).toEqual([session.id, true, undefined]);
		}
	});

	it("blocks an imported chat whose agent is signed out", async () => {
		const client = new QueryClient();
		client.setQueryData(agentReadinessQueryKey, { agents: [{ id: "codex", installation: { state: "installed" }, authentication: { state: "unauthorized" } }] });
		render(<Wrapper client={client}><SessionChatSurface session={{ ...session, needsResume: true }} /></Wrapper>);
		expect(await screen.findByText("Blocked signed_out")).toBeInTheDocument();
	});

	it("waits for a ready controller during native and imported resumes", () => {
		conversationState.snapshot = { capabilities: ["config_options"], controller: { state: "connecting" } };
		const client = new QueryClient();
		const { rerender } = render(<Wrapper client={client}><SessionChatSurface session={session} agentResuming /></Wrapper>);
		for (const hook of [useConversationConfigOptions, useConversationModels, useConversationSkills]) {
			expect(catalogCall(hook)).toEqual([session.id, false, undefined]);
		}

		rerender(<Wrapper client={client}><SessionChatSurface session={{ ...session, needsResume: true }} agentResuming /></Wrapper>);
		for (const hook of [useConversationConfigOptions, useConversationModels, useConversationSkills]) {
			expect(catalogCall(hook)).toEqual([session.id, false, undefined]);
		}

		conversationState.snapshot = { capabilities: ["config_options"], controller: { state: "ready" } };
		rerender(<Wrapper client={client}><SessionChatSurface session={{ ...session, needsResume: true }} agentResuming /></Wrapper>);
		for (const hook of [useConversationConfigOptions, useConversationModels, useConversationSkills]) {
			expect(catalogCall(hook)).toEqual([session.id, true, undefined]);
		}
	});

	it("does not poll an unavailable controller after a failed handoff", () => {
		conversationState.snapshot = { capabilities: ["config_options"], controller: { state: "stopped" } };
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		for (const hook of [useConversationConfigOptions, useConversationModels, useConversationSkills]) {
			expect(catalogCall(hook)).toEqual([session.id, false, undefined]);
		}
	});
});

describe("project remembering waits for provider permissions", () => {
	it("does not offer to remember an approval mode until the save is confirmed", () => {
		conversationState.snapshot = { capabilities: [], settings: { approvalMode: "auto" }, settingsUnconfirmed: true };
		const client = new QueryClient();
		const surface = () => <Wrapper client={client}><SessionChatSurface session={{ ...session }} /></Wrapper>;
		const view = render(surface());
		expect(screen.getByTestId("remember-available")).toHaveTextContent("false");
		conversationState.snapshot = { ...conversationState.snapshot, settingsUnconfirmed: false };
		view.rerender(surface());
		expect(screen.getByTestId("remember-available")).toHaveTextContent("true");
	});

	it.each([undefined, "Catalog unavailable"])("withholds Remember when provider catalog is not known (%s)", (error) => {
		conversationState.snapshot = { capabilities: ["config_options"] };
		configState.error = error;
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		expect(screen.getByTestId("remember-available")).toHaveTextContent("false");
	});

	it("allows remembering after a model-only catalog successfully loads", () => {
		conversationState.snapshot = { capabilities: ["config_options"] };
		const client = new QueryClient();
		const { rerender } = render(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);
		expect(screen.getByTestId("remember-available")).toHaveTextContent("false");
		configState.loaded = true;
		configState.options = [{ id: "model", name: "Model", category: "model", type: "select", choices: [] }];
		// The real query observer schedules this component when catalog data lands.
		// The lightweight hook mock has no subscription, so change the parent
		// session identity to model that notification through the memo boundary.
		rerender(<Wrapper client={client}><SessionChatSurface session={{ ...session }} /></Wrapper>);
		expect(screen.getByTestId("remember-available")).toHaveTextContent("true");
	});
});


describe("SessionChatSurface continuation identity", () => {
	it("starts a fresh intent when undo makes a previously continued stop eligible again", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		conversationState.snapshot = { ...snapshotFor(session.id), continueTurnId: "stopped-1", latestSequence: 1 };
		const view = render(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);
		await userEvent.click(screen.getByRole("button", { name: "Continue test turn" }));
		const originalId = conversationCommandState.send.mock.calls[0]![0].clientMessageId;
		conversationState.snapshot = { ...snapshotFor(session.id), continueTurnId: "", latestSequence: 2 };
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...session }} /></Wrapper>);
		conversationState.snapshot = { ...snapshotFor(session.id), continueTurnId: "stopped-1", latestSequence: 2 };
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...session }} /></Wrapper>);
		await userEvent.click(screen.getByRole("button", { name: "Continue test turn" }));
		expect(conversationCommandState.send.mock.calls[1]![0].clientMessageId).not.toBe(originalId);
	});

	it("reuses an intent id after an ambiguous failure and changes it for a new stopped turn", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		conversationState.snapshot = { ...snapshotFor(session.id), continueTurnId: "stopped-1" };
		conversationCommandState.send.mockRejectedValueOnce(new Error("response lost"));
		const view = render(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);
		await userEvent.click(screen.getByRole("button", { name: "Continue test turn" }));
		await userEvent.click(screen.getByRole("button", { name: "Continue test turn" }));
		const first = conversationCommandState.send.mock.calls[0]![0];
		const second = conversationCommandState.send.mock.calls[1]![0];
		expect(first.clientMessageId).toBeTruthy();
		expect(second.clientMessageId).toBe(first.clientMessageId);
		expect(first).toMatchObject({ text: "Continue from where you stopped.", continuation: true });
		conversationState.snapshot = { ...snapshotFor(session.id), continueTurnId: "stopped-2" };
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...session }} /></Wrapper>);
		await userEvent.click(screen.getByRole("button", { name: "Continue test turn" }));
		expect(conversationCommandState.send.mock.calls[2]![0].clientMessageId).not.toBe(first.clientMessageId);
	});
});

describe("side command routing", () => {
	beforeEach(() => {
		// Developer mode stays off: side chats do not depend on it.
		useUiStore.setState({ developerMode: false });
		conversationState.snapshot = { ...conversationState.snapshot, capabilities: ["resume"] };
	});

	it.each([
		["the harness cannot resume", [], undefined],
		["the session is on another machine", ["resume"], "h_air"],
	] as const)("sends /btw to the main chat when %s", async (_case, capabilities, hostId) => {
		conversationState.snapshot = { ...conversationState.snapshot, capabilities: [...capabilities] };
		sideMocks.create.mockReset();
		const mainSend = conversationCommandState.send;
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<Wrapper client={queryClient}>
				<SessionChatSurface session={{ ...session, provider: "codex" }} hostId={hostId} />
			</Wrapper>,
		);
		await act(async () => {
			await sideMocks.workspaceSend!("/btw what is this?", undefined, "submission-main");
		});
		expect(sideMocks.create).not.toHaveBeenCalled();
		expect(mainSend).toHaveBeenCalledWith(expect.objectContaining({ text: "/btw what is this?", clientMessageId: "submission-main" }));
	});

	it("reports whether the session has side chats, and is creating one, only once their list has loaded", () => {
		const onSideChatsChange = vi.fn();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const surface = () => (
			<Wrapper client={queryClient}>
				{/* A fresh session object rerenders the memoized surface. */}
				<SessionChatSurface session={{ ...session }} onSideChatsChange={onSideChatsChange} />
			</Wrapper>
		);
		try {
			const view = render(surface());
			expect(onSideChatsChange).not.toHaveBeenCalled();
			sideMocks.loaded = true;
			view.rerender(surface());
			expect(onSideChatsChange).toHaveBeenLastCalledWith({ present: false, creating: false });
			sideMocks.pending = true;
			view.rerender(surface());
			expect(onSideChatsChange).toHaveBeenLastCalledWith({ present: false, creating: true });
			sideMocks.pending = false;
			sideMocks.sides = [{ id: "side-1", hasWork: false }];
			view.rerender(surface());
			expect(onSideChatsChange).toHaveBeenLastCalledWith({ present: true, creating: false });
		} finally {
			sideMocks.loaded = false;
			sideMocks.pending = false;
			sideMocks.sides = [];
		}
	});

	it(
		"/btw creates a new side for every new submission and reuses a retry key",
		async () => {
			sideMocks.create.mockReset().mockImplementation(async (_excerpt, _force, key) => ({ id: `side-${key}` }));
			sideMocks.send.mockReset().mockResolvedValue(undefined);
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			render(
				<Wrapper client={queryClient}>
					<SessionChatSurface session={session} />
				</Wrapper>,
			);
			const results: unknown[] = [];
			await act(async () => {
				results.push(await sideMocks.workspaceSend!("/btw first", undefined, "submission-1"));
				results.push(await sideMocks.workspaceSend!("/btw second", undefined, "submission-2"));
				results.push(await sideMocks.workspaceSend!("/btw second", undefined, "submission-2"));
			});
			// None went to the main transcript, so none moves its reader to the end.
			expect(results).toEqual([sideMocks.sentOutsideTranscript, sideMocks.sentOutsideTranscript, sideMocks.sentOutsideTranscript]);
			expect(sideMocks.create.mock.calls).toEqual([
				[undefined, true, "submission-1"],
				[undefined, true, "submission-2"],
				[undefined, true, "submission-2"],
			]);
			expect(sideMocks.send).toHaveBeenNthCalledWith(
				1,
				"side-submission-1",
				"first",
				undefined,
				undefined,
				true,
				"submission-1",
			);
			expect(sideMocks.send).toHaveBeenNthCalledWith(
				2,
				"side-submission-2",
				"second",
				undefined,
				undefined,
				true,
				"submission-2",
			);
		},
	);
	it("hands /btw back where the chat has no Side chat tab, without making a side chat or sending to the agent", async () => {
		sideMocks.create.mockReset();
		const mainSend = vi.fn().mockResolvedValue(undefined);
		(conversationCommandState as { send?: unknown }).send = mainSend;
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} sideChatsHosted={false} /></Wrapper>);
		await expect(sideMocks.workspaceSend!("/btw what is this?", undefined, "panel-1")).rejects.toMatchObject({ code: "CHAT_SIDE_NEEDS_SESSION_PAGE" });
		expect(sideMocks.create).not.toHaveBeenCalled();
		expect(mainSend).not.toHaveBeenCalled();
		delete (conversationCommandState as { send?: unknown }).send;
	});
	it.each(["/side", "/side question"])("sends literal %s to the main agent even when side creation is available", async text => {
		sideMocks.create.mockReset();
		const mainSend=vi.fn().mockResolvedValue(undefined);
		(conversationCommandState as {send?:unknown}).send=mainSend;
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session}/></Wrapper>);
		let result: unknown;
		await act(async()=>{result=await sideMocks.workspaceSend!(text,undefined,"literal-side");});
		expect(result).not.toBe(sideMocks.sentOutsideTranscript);
		expect(sideMocks.create).not.toHaveBeenCalled();
		expect(mainSend).toHaveBeenCalledWith(expect.objectContaining({text}));
		delete (conversationCommandState as {send?:unknown}).send;
	});
	it.each(["btw", "side"])("preserves provider /%s when resume is unavailable", async (command) => {
		conversationState.snapshot = { ...conversationState.snapshot, capabilities: [] };
		sideMocks.create.mockReset();
		const mainSend = vi.fn().mockResolvedValue(undefined);
		(conversationCommandState as { send?: unknown }).send = mainSend;
		render(<Wrapper client={new QueryClient()}><SessionChatSurface session={session} /></Wrapper>);
		await act(async () => { await sideMocks.workspaceSend!(`/${command} question`, undefined, "provider-command"); });
		expect(sideMocks.create).not.toHaveBeenCalled();
		expect(mainSend).toHaveBeenCalledWith(expect.objectContaining({ text: `/${command} question` }));
		delete (conversationCommandState as { send?: unknown }).send;
	});
});

describe("SessionChatSurface startup recovery", () => {
	function conversationRefreshes(invalidate: { mock: { calls: unknown[][] } }) {
		return invalidate.mock.calls.filter(([filters]) =>
			JSON.stringify((filters as { queryKey?: unknown }).queryKey) === JSON.stringify(["conversation", session.id])).length;
	}

	it("refreshes the controller state when the daemon's recovery check settles", () => {
		const queryClient = new QueryClient();
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		const tree = (statusReadiness: "checking" | "unavailable" | "ready") =>
			<Wrapper client={queryClient}><SessionChatSurface session={{ ...session, statusReadiness }} /></Wrapper>;
		const view = render(tree("unavailable"));
		view.rerender(tree("checking"));
		expect(conversationRefreshes(invalidate)).toBe(0);
		view.rerender(tree("ready"));
		expect(conversationRefreshes(invalidate)).toBe(1);
		view.rerender(tree("ready"));
		expect(conversationRefreshes(invalidate)).toBe(1);
	});

	it("leaves a session that was ready from the start alone", () => {
		const queryClient = new QueryClient();
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		const view = render(<Wrapper client={queryClient}><SessionChatSurface session={{ ...session, statusReadiness: "ready" }} /></Wrapper>);
		view.rerender(<Wrapper client={queryClient}><SessionChatSurface session={{ ...session, statusReadiness: "ready" }} /></Wrapper>);
		expect(conversationRefreshes(invalidate)).toBe(0);
	});
});


describe("selection side-chat operation ownership", () => {
	const excerpt: ChatDraftExcerptReference = { id: "selection-operation", conversationId: "conv-sess-1", messageId: "message", revision: 1, text: "selected text", role: "assistant" };
	function mount() {
		conversationState.snapshot = { ...snapshotFor(session.id), capabilities:["resume"] };
		sideMocks.create.mockReset(); sideMocks.addReference.mockReset(); sideMocks.show.mockReset();
		sideMocks.activeId = undefined; sideMocks.sides = [];
		const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
		const view = render(<Wrapper client={client}><SessionChatSurface session={{...session}} /></Wrapper>);
		return { ...view, advance() {
			conversationState.snapshot = { ...snapshotFor(session.id), capabilities:["resume"], latestSequence:42 };
			view.rerender(<Wrapper client={client}><SessionChatSurface session={{...session}} /></Wrapper>);
		} };
	}
	it("follows the current destination on a new click after a lost creation reply", async () => {
		const view = mount();
		sideMocks.create.mockRejectedValueOnce(new Error("Reply lost")).mockResolvedValueOnce({id:"original-side"});
		await act(async()=>{ await expect(sideMocks.attach!(excerpt)).rejects.toThrow("Reply lost"); });
		sideMocks.activeId = "unrelated-side"; sideMocks.sides = [{id:"unrelated-side",hasWork:false}]; view.advance();
		await act(async()=>{ await sideMocks.attach!(excerpt); });
		expect(sideMocks.create).toHaveBeenCalledTimes(1);
		expect(sideMocks.addReference).toHaveBeenCalledWith("unrelated-side", excerpt);
		expect(sideMocks.show).toHaveBeenCalledWith("unrelated-side");
	});
	it("coalesces reselected text while processing and releases confirmed creation identities", async () => {
		mount(); let resolve!: (side:{id:string})=>void;
		sideMocks.create.mockImplementationOnce(()=>new Promise(done=>{resolve=done;})).mockResolvedValue({id:"next"});
		let first!: Promise<void>; let second!: Promise<void>;
		act(()=>{ first = sideMocks.attach!(excerpt); second = sideMocks.attach!({...excerpt,id:"reselected"}); });
		await waitFor(()=>expect(sideMocks.create).toHaveBeenCalledTimes(1));
		await act(async()=>{ resolve({id:"original"}); await Promise.all([first,second]); });
		await act(async()=>{ await sideMocks.attach!({...excerpt,id:"next-selection"}); });
		expect(sideMocks.create.mock.calls[1][2]).not.toBe(sideMocks.create.mock.calls[0][2]);
	});
	it("recovers a lost creation reply after the parent advances and text is reselected", async () => {
		const view = mount();
		const creations = new Map<string, string>();
		sideMocks.create.mockImplementation(async (_excerpt, _forceNew, key) => {
			const existed = creations.has(key);
			if (!existed) creations.set(key, `side-${creations.size + 1}`);
			if (!existed) throw new Error("Reply lost");
			return { id: creations.get(key) };
		});
		await act(async()=>{await expect(sideMocks.attach!(excerpt)).rejects.toThrow("Reply lost");});
		view.advance();
		await act(async()=>{await sideMocks.attach!({...excerpt,id:"reselected"});});
		expect(sideMocks.create).toHaveBeenCalledTimes(2);
		expect(sideMocks.create.mock.calls[1].slice(0,3)).toEqual(sideMocks.create.mock.calls[0].slice(0,3));
		expect(creations.size).toBe(1);
	});
	it("keeps an unanswered creation receipt when a later click attaches to another side", async () => {
		const view = mount();
		sideMocks.create.mockRejectedValueOnce(new Error("Reply lost")).mockResolvedValue({id:"recovered"});
		await act(async()=>{await expect(sideMocks.attach!(excerpt)).rejects.toThrow("Reply lost");});
		sideMocks.activeId="other";sideMocks.sides=[{id:"other",hasWork:false}];view.advance();
		await act(async()=>{await sideMocks.attach!({...excerpt,id:"another-range"});});
		expect(sideMocks.addReference).toHaveBeenCalledWith("other",expect.objectContaining({text:excerpt.text}));
		sideMocks.activeId=undefined;sideMocks.sides=[];view.advance();
		await act(async()=>{await sideMocks.attach!(excerpt);});
		expect(sideMocks.create.mock.calls[1][2]).toBe(sideMocks.create.mock.calls[0][2]);
	});
	it.each(["text", "messageId", "revision", "conversationId"] as const)("keeps changed %s selections independent of an unanswered creation", async (field) => {
		mount();
		sideMocks.create.mockRejectedValueOnce(new Error("Reply lost")).mockResolvedValue({id:"next"});
		await act(async()=>{await expect(sideMocks.attach!(excerpt)).rejects.toThrow("Reply lost");});
		const changed = {...excerpt, [field]:field === "revision" ? 2 : "changed"};
		await act(async()=>{await sideMocks.attach!(changed);});
		expect(sideMocks.create.mock.calls[1][2]).not.toBe(sideMocks.create.mock.calls[0][2]);
	});
	it("retains rejected creation receipts without leaving processing locked", async () => {
		mount();
		sideMocks.create.mockRejectedValueOnce({code:"CHAT_EXCERPT_INVALID"}).mockResolvedValue({id:"next"});
		await act(async()=>{await expect(sideMocks.attach!(excerpt)).rejects.toEqual({code:"CHAT_EXCERPT_INVALID"});});
		await act(async()=>{await sideMocks.attach!(excerpt);});
		expect(sideMocks.create.mock.calls[1][2]).toBe(sideMocks.create.mock.calls[0][2]);
	});
	it("retires a definitively closed creation receipt before the next deliberate Add", async () => {
		const view = mount();
		const closed = {code:"CHAT_SIDE_CLOSED", message:"Side chat is closed"};
		sideMocks.create.mockRejectedValueOnce(new Error("Reply lost")).mockRejectedValueOnce(closed).mockResolvedValue({id:"new"});
		await act(async()=>{await expect(sideMocks.attach!(excerpt)).rejects.toThrow("Reply lost");});
		const originalKey = sideMocks.create.mock.calls[0][2];
		// Polling discovers the original destination, which the user then closes.
		sideMocks.activeId="original";sideMocks.sides=[{id:"original",hasWork:false}];view.advance();
		sideMocks.activeId=undefined;sideMocks.sides=[];view.advance();
		await act(async()=>{await expect(sideMocks.attach!({...excerpt,id:"reselected"})).rejects.toEqual(closed);});
		expect(sideMocks.create).toHaveBeenCalledTimes(2);
		expect(sideMocks.create.mock.calls[1][2]).toBe(originalKey);
		await act(async()=>{await sideMocks.attach!(excerpt);});
		expect(sideMocks.create).toHaveBeenCalledTimes(3);
		expect(sideMocks.create.mock.calls[2][2]).not.toBe(originalKey);
	});
	it("discards an unanswered creation when its session surface is replaced", async () => {
		const first = mount();
		sideMocks.create.mockRejectedValueOnce(new Error("Reply lost"));
		await act(async()=>{await expect(sideMocks.attach!(excerpt)).rejects.toThrow("Reply lost");});
		const key = sideMocks.create.mock.calls[0][2]; first.unmount();
		mount(); sideMocks.create.mockResolvedValue({id:"new"});
		await act(async()=>{await sideMocks.attach!(excerpt);});
		expect(sideMocks.create.mock.calls[0][2]).not.toBe(key);
	});
	it("keeps an in-flight creation scoped to its original activation when the active tab changes", async () => {
		const view=mount();let resolve!:(side:{id:string})=>void;
		sideMocks.create.mockImplementationOnce(()=>new Promise(done=>{resolve=done;}));
		let first!:Promise<void>;act(()=>{first=sideMocks.attach!(excerpt);});
		await waitFor(()=>expect(sideMocks.create).toHaveBeenCalledTimes(1));
		sideMocks.activeId="other";sideMocks.sides=[{id:"other",hasWork:false}];view.advance();
		await act(async()=>{
			const repeated=sideMocks.attach!(excerpt);
			expect(sideMocks.create).toHaveBeenCalledTimes(1);
			expect(sideMocks.addReference).not.toHaveBeenCalled();
			resolve({id:"original"});await Promise.all([first,repeated]);
		});
		await act(async()=>{await sideMocks.attach!(excerpt);});
		expect(sideMocks.addReference).toHaveBeenCalledWith("other",excerpt);
	});
	it("follows the active tab on a new click after attachment fails", async () => {
		const view = mount();sideMocks.activeId="original";sideMocks.sides=[{id:"original",hasWork:false},{id:"other",hasWork:false}];view.advance();
		sideMocks.addReference.mockImplementationOnce(()=>{throw new Error("Failed");});
		await act(async()=>{ await expect(sideMocks.attach!(excerpt)).rejects.toThrow("Failed"); });
		sideMocks.activeId="other";view.advance();
		await act(async()=>{await sideMocks.attach!(excerpt);});
		expect(sideMocks.addReference.mock.calls.map(call=>call[0])).toEqual(["original","other"]);
		expect(sideMocks.create).not.toHaveBeenCalled();
	});
	it("ignores a late creation completion after the source surface is disposed", async () => {
		const view=mount();let resolve!:(side:{id:string})=>void;
		sideMocks.create.mockImplementation(()=>new Promise(done=>{resolve=done;}));
		let request!:Promise<void>;act(()=>{request=sideMocks.attach!(excerpt);});
		await waitFor(()=>expect(sideMocks.create).toHaveBeenCalledTimes(1));
		view.unmount();
		await act(async()=>{resolve({id:"old-side"});await expect(request).rejects.toThrow("no longer active");});
		expect(sideMocks.show).not.toHaveBeenCalled();
	});
});

describe("SessionChatSurface switch and continue", () => {
	it("renders switch & continue notice when model changes mid-turn, reuses idempotency key, blocks on pending approval, and cancels cleanly", async () => {
		conversationState.models = [
			{ id: "gpt-5.3", displayName: "GPT-5.3", default: true, efforts: ["medium"] },
			{ id: "gpt-5.4", displayName: "GPT-5.4", default: false, efforts: ["high"] },
		];
		conversationState.snapshot = {
			...snapshotFor(session.id),
			harness: "codex",
			controller: { state: "busy" },
			settings: { model: "gpt-5.4", approvalMode: "auto" },
			turns: [
				{ id: "t-run", state: "running", model: "gpt-5.3", requestedAt: "2026-08-02T10:00:00Z" },
				{ id: "t-queued", state: "queued", requestedAt: "2026-08-02T10:00:01Z" },
			],
			capabilities: ["approvals"],
		};
		const user = userEvent.setup();
		const client = new QueryClient();
		const view = render(<Wrapper client={client}><SessionChatSurface session={session} /></Wrapper>);

		expect(screen.getByText("Running on GPT-5.3 · Next: GPT-5.4")).toBeInTheDocument();
		expect(screen.getByText("Preserves 1 queued messages")).toBeInTheDocument();

		const switchBtn = screen.getByRole("button", { name: "Switch & continue" });
		await user.click(switchBtn);
		await user.click(switchBtn);
		expect(conversationCommandState.switchAndContinue).toHaveBeenCalledTimes(2);
		const firstCall = conversationCommandState.switchAndContinue.mock.calls[0]?.[0];
		const secondCall = conversationCommandState.switchAndContinue.mock.calls[1]?.[0];
		expect(firstCall).toEqual(expect.objectContaining({ expectedTurnId: "t-run", model: "gpt-5.4" }));
		expect(firstCall.idempotencyKey).toBeTruthy();
		expect(secondCall.idempotencyKey).toBe(firstCall.idempotencyKey);

		await user.click(screen.getByRole("button", { name: "Cancel" }));
		expect(conversationCommandState.chooseSettings).toHaveBeenCalledWith(expect.objectContaining({ model: "gpt-5.3" }));

		// Pending approval blocks Switch & continue safely.
		conversationState.snapshot = {
			...conversationState.snapshot,
			items: [{
				kind: "activity",
				id: "act-approval",
				sequence: 1,
				revision: 1,
				turnId: "t-run",
				activityKind: "approval",
				status: "pending",
				summary: "Approve command",
				createdAt: "2026-08-02T10:00:00Z",
			}],
		};
		view.rerender(<Wrapper client={client}><SessionChatSurface session={{ ...session }} /></Wrapper>);
		expect(screen.getByText("Answer pending approval or input first")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Switch & continue" })).toBeDisabled();
	});
});
