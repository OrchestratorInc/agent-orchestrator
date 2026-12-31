import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => {
	const interfaceSwitch = () => ({
		status: { supported: true } as { supported?: boolean } | undefined,
		transition: undefined as Record<string, unknown> | undefined,
		loading: false,
		starting: false,
		cancelling: false,
		acknowledgingNotice: false,
		error: undefined as string | undefined,
		acknowledgeNoticeError: undefined as string | undefined,
		fetchFailed: false,
		start: vi.fn(async () => {}),
		adopt: vi.fn(),
		cancel: vi.fn(async () => {}),
		acknowledgeNotice: vi.fn(async (_id: string) => {}),
		refresh: vi.fn(async (): Promise<unknown> => undefined),
	});
	const conversation = () => ({
		snapshot: {
			title: "Fix the bug",
			harness: "claude-code",
			turns: [] as unknown[],
			items: [] as unknown[],
			controller: { state: "running" } as { state: string; error?: string },
		},
		saved: false,
		shownReplyAt: undefined as string | undefined,
		loading: false,
		error: undefined as string | undefined,
		unavailable: undefined,
		pendingActions: [] as string[],
		pendingSends: [] as unknown[],
		actionCodes: {},
		actionErrors: {},
		actionError: undefined,
		loadingOlder: false,
		skills: [],
		configOptions: [],
		models: [],
		refresh: vi.fn(async () => true),
		send: vi.fn(async (..._args: unknown[]) => "sent-id"),
		loadTurnOptions: vi.fn(async () => {}),
		syncTurnSettings: vi.fn(),
		rollback: vi.fn(async () => 0),
		editMessage: vi.fn(async () => {}),
	});
	return {
		contentShown: vi.fn(),
		interfaceSwitch: interfaceSwitch(),
		freshInterfaceSwitch: interfaceSwitch,
		conversation: conversation(),
		freshConversation: conversation,
		refreshBoard: vi.fn(async () => {}),
		boardRows: [] as unknown[],
		presentation: undefined as Record<string, unknown> | undefined,
		orchestratorMode: "v1",
		v2On: false,
		ensureChat: vi.fn(async (_config: unknown, _projectId: string) => ({ state: "ready" })),
		setWorkerRead: vi.fn(async (..._args: unknown[]) => {}),
		refreshHost: vi.fn(async (_hostId: string) => {}),
		link: { unreachable: false, health: "ok" },
		agentSwitchMenu: vi.fn((_args: { enabled: boolean }) => undefined as unknown),
		navigation: { setOptions: vi.fn(), addListener: vi.fn(() => () => {}) },
		agentAccounts: { accounts: [] as unknown[], current: undefined as string | undefined, reload: vi.fn(async () => undefined) },
		moveAccount: vi.fn(async (): Promise<unknown> => undefined),
		router: { push: vi.fn(), back: vi.fn(), replace: vi.fn(), canGoBack: () => true },
	};
});

// A stand-in that renders as a named host element, so tests read its props.
const host = vi.hoisted(() => async (name: string) => {
	const React = await import("react");
	return ({ children, ...props }: { children?: import("react").ReactNode }) => React.createElement(name, props, children);
});

vi.mock("../useForeground", () => ({ useForeground: () => true }));
vi.mock("react-native", async () => ({
	Alert: { alert: vi.fn() },
	Keyboard: { addListener: () => ({ remove: () => {} }), dismiss: vi.fn() },
	Platform: { OS: "ios", Version: "18.0", select: (options: Record<string, unknown>) => options.ios ?? options.default },
	StyleSheet: { create: (styles: object) => styles, absoluteFill: {}, hairlineWidth: 1 },
	View: await host("View"),
	Text: await host("Text"),
}));
vi.mock("expo-router", async () => {
	const Toolbar = Object.assign(await host("StackToolbar"), { Button: await host("StackToolbarButton") });
	return { Stack: { Toolbar }, useIsFocused: () => true, useNavigation: () => fixtures.navigation, useRouter: () => fixtures.router };
});
vi.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 0 }));
vi.mock("react-native-reanimated", () => ({ useSharedValue: <T,>(value: T) => ({ value }), useAnimatedReaction: () => {}, runOnJS: <F,>(fn: F) => fn }));
vi.mock("react-native-worklets", () => ({ scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args) }));
vi.mock("react-native-keyboard-controller", async () => ({ KeyboardAvoidingView: await host("KeyboardAvoidingView"), KeyboardGestureArea: await host("KeyboardGestureArea"), useKeyboardHandler: () => {}, useReanimatedFocusedInput: () => ({ input: { value: null } }) }));
vi.mock("../api", () => ({ ensureOrchestratorChat: fixtures.ensureChat, ApiError: class ApiError extends Error {}, apiRequest: vi.fn(() => new Promise(() => {})), mobileReachablePreviewURL: () => undefined, restoreSession: vi.fn(), resumeSessionAgent: vi.fn(), getChatPermissionModes: vi.fn(async () => new Map()) }));
vi.mock("../agentAccounts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../agentAccounts")>()),
	useAgentAccounts: () => fixtures.agentAccounts,
	moveSessionAgentAccount: fixtures.moveAccount,
}));
vi.mock("../AccountUsageAvatar", () => ({ AccountUsageAvatar: "AccountUsageAvatar" }));
vi.mock("../AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("react-native-gesture-handler", async () => ({ Pressable: await host("Pressable") }));
vi.mock("../haptics", () => ({ haptics: { tap: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));
vi.mock("../openGitHub", () => ({ openGitHub: vi.fn() }));
vi.mock("../InlineBanner", async () => ({ InlineBanner: await host("InlineBanner") }));
const machineState = vi.hoisted(() => ({ current: null as null | { kind: string; text: string }, hostIds: [] as (string | undefined)[] }));
vi.mock("./useComposerMachineState", () => ({ useComposerMachineState: (hostId: string | undefined) => { machineState.hostIds.push(hostId); return machineState.current; } }));
vi.mock("../store", () => {
	const snapshot = () => ({
		config: { host: "dev.local" },
		machine: "machine-1",
		currentHostId: "host-1",
		connection: "open",
		unreachable: fixtures.link.unreachable,
		linkHealth: fixtures.link.health,
		projects: [],
		sessions: fixtures.boardRows,
		refresh: fixtures.refreshBoard,
		refreshHost: fixtures.refreshHost,
		setWorkerPinned: vi.fn(),
		setWorkerRead: fixtures.setWorkerRead,
		kill: vi.fn(),
		waitForConnection: vi.fn(),
	});
	return {
		useApp: snapshot,
		useAppSelector: <T,>(selector: (state: ReturnType<typeof snapshot>) => T) => selector(snapshot()),
		useAppSnapshot: () => snapshot,
	};
});
vi.mock("../session/useInterfaceTransition", async () => ({
	...(await vi.importActual<typeof import("../session/interfaceTransition")>("../session/interfaceTransition")),
	useInterfaceTransition: () => fixtures.interfaceSwitch,
}));
vi.mock("../session/InterfaceSwitchCard", async () => ({ InterfaceSwitchCard: await host("InterfaceSwitchCard") }));
vi.mock("../frost", async () => ({ Frost: await host("Frost"), FROST_TAIL: 0, frostStops: () => [], pillFrostStops: () => [] }));
vi.mock("../headerPill", async () => ({ HeaderPill: await host("HeaderPill"), HeaderPillButton: await host("HeaderPillButton"), pillBackOptions: () => ({}) }));
vi.mock("../stackScreenOptions", () => ({ stackScreenOptions: () => ({}), SYSTEM_GLASS_HEADER: false }));
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: (_target, key) => `#${String(key)}` });
	return { useTheme: () => theme, useThemeState: () => ({ theme, scheme: "dark" }), useThemedStyles: (factory: (value: unknown) => unknown) => factory(theme) };
});
vi.mock("../orchestrator/useWorkerOwners", () => { const none = () => undefined; return { useWorkerOwners: () => none }; });
vi.mock("../experiments/store", () => ({ useExperiment: () => fixtures.v2On }));
vi.mock("../orchestratorMode", () => ({ useOrchestratorMode: () => fixtures.orchestratorMode, useOrchestratorModes: () => () => fixtures.orchestratorMode }));
vi.mock("../orchestrator/useOrchestratorPresentation", async (importOriginal) => ({ ...(await importOriginal<typeof import("../orchestrator/useOrchestratorPresentation")>()), useOrchestratorPresentation: (_hostId: unknown, name: string) => fixtures.presentation ?? { kind: "project", name } }));
vi.mock("./api", () => ({
	getWorkspacePaths: vi.fn(),
	openSessionShell: vi.fn(),
	prewarmChatAgent: vi.fn(async () => {}),
	// The screen asks whether its turns can be forked.
	getForkOptions: () => Promise.resolve({ allowed: false }),
	forkSession: () => Promise.resolve(undefined),
}));
vi.mock("./requestDockModel", () => ({ requestDockModel: () => undefined }));
vi.mock("./useConnectorRequests", () => ({ useConnectorRequests: () => ({ model: null, actions: {}, dismissed: false, dismiss: () => {}, restore: () => {} }) }));
vi.mock("./ConnectorRequestCard", async () => ({ ConnectorRequestCard: await host("ConnectorRequestCard") }));
vi.mock("./ChatComposer", async () => ({ ChatComposer: await host("ChatComposer") }));
vi.mock("./KeyboardFollower", async () => ({ KeyboardFollower: await host("KeyboardFollower") }));
vi.mock("./ChatMarkdown", async () => ({ ChatLinkProvider: await host("ChatLinkProvider") }));
vi.mock("./ChatTimeline", async () => {
	const { createElement, useContext } = await import("react");
	const { MessageActionsContext } = await import("./messageActions");
	const { orchestratorChatItems } = await import("./orchestratorChat");
	const { useOrchestratorChat } = await import("./orchestratorChatContext");
	return { ChatTimeline: (props: { snapshot: import("./types").ConversationSnapshot }) => {
		const chat = useOrchestratorChat();
		return createElement("ChatTimeline", { ...props, chat, shown: orchestratorChatItems(props.snapshot.items, props.snapshot, chat), messageActions: useContext(MessageActionsContext) });
	} };
});
// The transcript's one-frame deferral is not under test here.
vi.mock("../useAfterPush", () => ({ useAfterPush: () => true }));
vi.mock("./ProviderSwitchMarker", async () => ({ ProviderSwitchLine: await host("ProviderSwitchLine") }));
vi.mock("./useChatKeyboard", () => ({
	useChatKeyboard: () => ({ keyboardVisible: false, rootStyle: {}, behavior: "padding", keyboardVerticalOffset: 0, composerLift: 0, restingInset: 0, dockRiseOverride: undefined }),
}));
vi.mock("./ConversationTitle", async () => ({ ConversationTitle: await host("ConversationTitle") }));
vi.mock("./chatSheetRegistry", () => ({ chatSheetRoute: () => "/sheet" }));
vi.mock("./conversationMenuModel", () => ({ conversationMenuGroups: () => [] }));
vi.mock("./conversationChrome", () => ({ quotaWarning: () => undefined, contextReadout: () => undefined }));
vi.mock("./autoResume", () => ({ shouldAutoResume: () => false }));
vi.mock("./conversationBanners", () => ({
	controllerStoppedBanner: () => ({ key: "stopped", title: "The agent stopped" }),
	errorBanner: () => undefined,
	reauthBanner: () => undefined,
	rolledBackBanner: () => undefined,
	threadBanner: () => undefined,
}));
vi.mock("./conversationErrors", () => ({ conversationActionError: () => undefined, conversationActionUnsupported: () => false }));
// The real busy tests: the agent menu's disabled state reads them.
vi.mock("./types", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./types")>();
	return {
		activeTurn: actual.activeTurn,
		can: () => false,
		queueHeldByFailure: actual.queueHeldByFailure,
		sendWaitsInQueue: actual.sendWaitsInQueue,
	};
});
vi.mock("./useConversation", () => ({ useMobileConversation: () => fixtures.conversation, clientMessageId: () => "send-1" }));
vi.mock("./useAgentSwitchMenu", () => ({ useAgentSwitchMenu: fixtures.agentSwitchMenu }));
// Whether the chat says its content is on screen, for session-open timing.
vi.mock("../telemetry/useSessionSurface", () => ({ useSessionContentShown: fixtures.contentShown }));
vi.mock("../useLastVerifiedConfig", () => ({ useLastVerifiedConfig: () => undefined }));
vi.mock("../orchestrator/SettingUpPage", () => ({ SettingUpPage: () => null }));
vi.mock("./SessionStartup", async () => ({ SessionStartupStatus: await host("SessionStartupStatus") }));
vi.mock("../session/sessionStartup", () => ({ sessionStartupView: () => undefined, startupVisible: () => false }));
vi.mock("../session/serialPoll", () => ({ startSerialPoll: () => () => {} }));
vi.mock("../session/startupPoll", () => ({ STARTUP_POLL_MS: 1_000 }));
vi.mock("../session/useStartupSession", () => ({ useStartupSession: (_config: unknown, session: unknown) => session }));
vi.mock("../session/useSessionPreview", () => ({ useSessionPreview: () => false }));
vi.mock("../useSessionDevice", () => ({ useSessionDevice: () => null }));
vi.mock("../toolbarIcon", () => ({ toolbarIcon: (name: string) => name }));
vi.mock("./useChatViewLease", () => ({ useChatViewLease: () => true }));
vi.mock("../pageNavigation", () => ({ useOpenPage: () => vi.fn() }));
vi.mock("../usePRSummaries", () => ({ usePRSummaries: () => ({ summaryFor: () => undefined }) }));
vi.mock("../reviewView", () => ({ reviewRouteForPR: vi.fn(), reviewRouteForSession: vi.fn(), sessionPRReadyForReview: () => undefined }));
vi.mock("../tokens", () => ({ space: { md: 12, xl: 20 } }));
vi.mock("../ui", async () => ({ Button: await host("Button"), EmptyState: await host("EmptyState") }));
vi.mock("../backNavigation", () => ({ backOr: vi.fn() }));
vi.mock("../files/navigation", async () => {
	const React = await import("react");
	return { changedPathCount: () => 0, fileRoute: vi.fn(), filesRoute: vi.fn(), FilesNavigationContext: React.createContext(null) };
});
vi.mock("../files/useChangeSummary", () => ({ useChangeSummary: () => undefined }));
vi.mock("./TurnArtifacts", async () => {
	const React = await import("react");
	return { TurnArtifactsContext: React.createContext(null), useTurnArtifactSourceFor: () => null };
});
// A named host for the recovery context, so tests read the Resume the notice calls.
vi.mock("./UsageLimitNotice", async () => ({ TurnRecoveryContext: { Provider: await host("TurnRecoveryProvider") } }));
vi.mock("./automationMessages", async (original) => ({ ...(await original<typeof import("./automationMessages")>()), sessionLink: () => undefined }));
vi.mock("./sessionLookup", () => ({ readSession: vi.fn(async () => undefined) }));

import { Alert } from "react-native";
import { UnreachableError } from "../connectionError";
import { ChatSessionScreen, UNANSWERED_LOAD_RETRY_MS } from "./ChatSessionScreen";
import { resumeSessionAgent } from "../api";
import { MOVE_READ_RETRY_MS } from "./useChatAccountSwitch";
import { INTERFACE_HANDOFF_WAIT_MS } from "../session/useInterfaceHandoff";

const session = { id: "worker-1", projectId: "project-1", displayName: "Fix the bug", status: "working", activity: "idle", mode: "chat" } as never;
let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.interfaceSwitch = fixtures.freshInterfaceSwitch();
	fixtures.conversation = fixtures.freshConversation();
	fixtures.link = { unreachable: false, health: "ok" };
	fixtures.refreshBoard.mockReset().mockResolvedValue(undefined);
	fixtures.boardRows = [];
	fixtures.presentation = undefined;
	fixtures.orchestratorMode = "v1";
	fixtures.v2On = false;
	fixtures.ensureChat.mockClear();
	fixtures.setWorkerRead.mockReset().mockResolvedValue(undefined);
	fixtures.refreshHost.mockReset().mockResolvedValue(undefined);
	fixtures.agentAccounts = { accounts: [], current: undefined, reload: vi.fn(async () => undefined) };
	fixtures.moveAccount.mockReset().mockResolvedValue(undefined);
	fixtures.agentSwitchMenu.mockReset().mockReturnValue(undefined);
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
});

afterEach(async () => {
	if (renderer) await act(async () => renderer?.unmount());
	renderer = undefined;
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function mount(shown: never = session) {
	await act(async () => {
		renderer = create(<ChatSessionScreen session={shown} />);
	});
}
async function rerender() {
	await act(async () => renderer!.update(<ChatSessionScreen session={session} />));
}
const find = (type: string) => renderer!.root.findAllByType(type as never);
const card = () => find("InterfaceSwitchCard")[0];
const bannerTitles = () => find("InlineBanner").map((banner) => banner.props.title);
const composer = () => find("ChatComposer")[0];

it("replaces Retry and Discard with progress while Send checks the same failed message", async () => {
	fixtures.conversation.pendingSends = [{ id: "uncertain", state: "failed", restored: true, hasAttachments: true }];
	await mount();
	expect(find("InlineBanner")[0].props).toMatchObject({ action: "Retry", secondary: "Discard" });
	Object.assign(fixtures.conversation, { resolvingSendId: "uncertain" });
	await rerender();
	const [progress] = find("InlineBanner");
	expect(progress.props.title).toBe("Checking message delivery…");
	expect(progress.props.onPress).toBeUndefined();
	expect(progress.props.onSecondary).toBeUndefined();
	const failed = fixtures.conversation.pendingSends;
	fixtures.conversation.pendingSends = [{ id: "uncertain", state: "sending", restored: true, hasAttachments: true }];
	await rerender();
	expect(composer().props.resolvingSend).toBe(true);
	const [retry] = find("InlineBanner");
	fixtures.conversation.pendingSends.push({ id: "other", state: "failed", restored: true, hasAttachments: false });
	await rerender();
	expect(find("InlineBanner")).toHaveLength(1);
	expect(retry.props.icon).toBe("busy");
	expect(retry.props.onPress).toBeUndefined();
	expect(retry.props.onSecondary).toBeUndefined();
	fixtures.conversation.pendingSends = [];
	await rerender();
	expect(composer().props.resolvingSend).toBe(true);
	expect(find("InlineBanner")[0]?.props.icon).toBe("busy");
	fixtures.conversation.pendingSends = failed;
	Object.assign(fixtures.conversation, { resolvingSendId: undefined, completedRetry: { id: "other", draftText: "Other" } });
	await rerender();
	expect(find("InlineBanner")).toHaveLength(0);
	Object.assign(fixtures.conversation, { completedRetry: undefined });
	await rerender();
	expect(find("InlineBanner")[0].props).toMatchObject({ action: "Retry", secondary: "Discard" });
});

describe("Chat while it switches to Terminal", () => {
	it("keeps the conversation readable behind a banner while the turn drains", async () => {
		fixtures.interfaceSwitch.transition = { id: "t-1", phase: "draining", targetMode: "tui" };
		await mount();
		expect(find("InterfaceSwitchCard")).toHaveLength(0);
		expect(find("ChatTimeline")).toHaveLength(1);
		expect(fixtures.contentShown).toHaveBeenLastCalledWith(true);
		const [banner] = find("InlineBanner");
		expect(banner.props).toMatchObject({ title: "Switching to Terminal UI · finishing current work", action: "Cancel" });
		await act(async () => (banner.props.onPress as () => void)());
		expect(fixtures.interfaceSwitch.cancel).toHaveBeenCalledTimes(1);
		expect(composer().props.disabled).toBe(true);
	});

	it("covers the conversation with the card once the Chat controller stops", async () => {
		fixtures.interfaceSwitch.transition = { id: "t-1", phase: "draining", targetMode: "tui" };
		await mount();
		fixtures.interfaceSwitch.transition = { id: "t-1", phase: "source_stopping", targetMode: "tui" };
		// The stop the switch asked for, not something to Resume.
		fixtures.conversation.snapshot.controller = { state: "stopped" };
		await rerender();
		expect(card().props).toMatchObject({ title: "Switching to Terminal", message: "Stopping the Chat controller before the terminal starts.", cancellable: false });
		expect(bannerTitles()).toEqual([]);
		expect(composer().props.disabled).toBe(true);
		// The card covers the messages: a session opened now has not shown them yet.
		expect(fixtures.contentShown).toHaveBeenLastCalledWith(false);
	});

	it("holds the card through the gap before the route swaps to Terminal, then offers Retry", async () => {
		vi.useFakeTimers();
		fixtures.interfaceSwitch.transition = { id: "t-1", phase: "activating", targetMode: "tui" };
		await mount();
		fixtures.interfaceSwitch.transition = { id: "t-1", phase: "completed", targetMode: "tui" };
		fixtures.conversation.snapshot.controller = { state: "stopped" };
		await rerender();
		expect(card().props).toMatchObject({ title: "Switching to Terminal", message: "Terminal UI is ready. Opening it now." });
		expect(bannerTitles()).toEqual([]);
		expect(composer().props.disabled).toBe(true);

		await act(async () => { vi.advanceTimersByTime(INTERFACE_HANDOFF_WAIT_MS); });
		expect(card().props).toMatchObject({ title: "Terminal UI is ready", ready: true, retryable: true });
		await act(async () => (card().props.onRetry as () => void)());
		expect(fixtures.refreshBoard).toHaveBeenCalledTimes(1);
	});

	it("takes its header title with it when the route swaps to Terminal", async () => {
		fixtures.navigation.setOptions.mockClear();
		fixtures.interfaceSwitch.transition = { id: "t-1", phase: "activating", targetMode: "tui" };
		await mount();
		fixtures.interfaceSwitch.transition = { id: "t-1", phase: "completed", targetMode: "tui" };
		fixtures.conversation.snapshot.controller = { state: "stopped" };
		await rerender();
		// The stack merges each call into the route's options, and the route keeps
		// them when it swaps Chat for Terminal, which sets only `title`. A
		// `headerTitle` left behind outranks that title and froze the bar on the
		// stopped Chat controller while the board said Idle (#8283).
		const merged = () => Object.assign({}, ...fixtures.navigation.setOptions.mock.calls.map(([options]) => options as object)) as { headerTitle?: () => { props: { state?: string } } };
		expect(merged().headerTitle?.().props.state).toBe("stopped");
		await act(async () => renderer!.unmount());
		renderer = undefined;
		expect(merged().headerTitle).toBeUndefined();
	});

	it("shows the stopped controller as before for a switch that completed before this visit", async () => {
		fixtures.interfaceSwitch.transition = { id: "t-0", phase: "completed", targetMode: "tui" };
		fixtures.conversation.snapshot.controller = { state: "stopped" };
		await mount();
		expect(find("InterfaceSwitchCard")).toHaveLength(0);
		expect(bannerTitles()).toEqual(["The agent stopped"]);
		expect(composer().props.disabled).toBe(false);
	});
});

// After the phone closed the app, a chat opens on the page saved on the phone
// until the first live read replaces it (see savedConversations.ts).
describe("A chat showing its page saved on the phone", () => {
	const timeline = () => find("ChatTimeline")[0];

	it("offers no edit or rollback until the live read lands", async () => {
		fixtures.conversation.saved = true;
		await mount();
		expect(timeline().props.onEditMessage).toBeUndefined();
		expect(timeline().props.onRollback).toBeUndefined();
		expect(timeline().props.onFork).toBeUndefined();

		fixtures.conversation = { ...fixtures.conversation, saved: false, snapshot: { ...fixtures.conversation.snapshot } };
		await rerender();
		expect(timeline().props.onEditMessage).toBe(fixtures.conversation.editMessage);
		expect(timeline().props.onRollback).toBe(fixtures.conversation.rollback);
	});

	it("loads the model catalog from the live read, not from the saved page", async () => {
		// The saved page shows the agent ready, but the provider may not be up:
		// a load made then could come back empty, and the live read reporting
		// ready too would never ask again.
		fixtures.conversation.saved = true;
		fixtures.conversation.snapshot.controller = { state: "ready" };
		await mount();
		expect(fixtures.conversation.loadTurnOptions).not.toHaveBeenCalled();

		fixtures.conversation = { ...fixtures.conversation, saved: false, snapshot: { ...fixtures.conversation.snapshot, controller: { state: "ready" } } };
		await rerender();
		expect(fixtures.conversation.loadTurnOptions).toHaveBeenCalledTimes(1);
	});
});

describe("Switching the chat's agent", () => {
	const menu = { agents: [{ id: "codex", label: "Codex" }], models: {} };
	// The board lists a project's orchestrator as a link of its own, not a worker.
	const orchestrator = { id: "orch-1", projectId: "project-1", projectName: "Project", harness: "claude-code", status: "exited", mode: "chat", hasRuntime: true } as never;
	const lastEnabled = () => fixtures.agentSwitchMenu.mock.calls.at(-1)?.[0].enabled;

	it("offers a worker's other agents", async () => {
		fixtures.agentSwitchMenu.mockReturnValue(menu);
		await mount();
		expect(lastEnabled()).toBe(true);
		expect(composer().props.otherAgents).toMatchObject({ agents: menu.agents, disabled: false });
	});

	it("offers an orchestrator's other agents, as desktop does", async () => {
		fixtures.agentSwitchMenu.mockReturnValue(menu);
		await mount(orchestrator);
		expect(lastEnabled()).toBe(true);
		expect(composer().props.otherAgents).toMatchObject({ agents: menu.agents, disabled: false });
	});

	it("still offers them once the orchestrator's agent stopped at a usage limit", async () => {
		fixtures.agentSwitchMenu.mockReturnValue(menu);
		fixtures.conversation.snapshot.controller = { state: "stopped", error: "You've hit your weekly limit" };
		fixtures.conversation.snapshot.turns = [{ id: "turn-1", state: "failed" }];
		await mount(orchestrator);
		expect(lastEnabled()).toBe(true);
		expect(composer().props.otherAgents).toMatchObject({ agents: menu.agents, disabled: false });
	});

	it("offers them while a usage limit holds queued messages, as desktop does (#9387)", async () => {
		fixtures.agentSwitchMenu.mockReturnValue(menu);
		fixtures.conversation.snapshot.controller = { state: "ready" };
		fixtures.conversation.snapshot.turns = [{ id: "turn-1", state: "failed" }, { id: "turn-2", state: "queued" }];
		await mount();
		expect(composer().props.otherAgents).toMatchObject({ agents: menu.agents, disabled: false });
	});

	it("holds them while queued messages wait on a running turn", async () => {
		fixtures.agentSwitchMenu.mockReturnValue(menu);
		fixtures.conversation.snapshot.controller = { state: "ready" };
		fixtures.conversation.snapshot.turns = [{ id: "turn-1", state: "failed" }, { id: "turn-2", state: "running" }, { id: "turn-3", state: "queued" }];
		await mount();
		expect(composer().props.otherAgents).toMatchObject({ disabled: true });
	});

	it("holds them while a switch to another agent is on its way", async () => {
		fixtures.agentSwitchMenu.mockReturnValue(menu);
		fixtures.conversation.snapshot.controller = { state: "ready" };
		fixtures.conversation.snapshot.turns = [{ id: "turn-1", state: "failed" }, { id: "turn-2", state: "queued" }];
		fixtures.conversation.pendingSends = [{ id: "send-1", state: "sending", providerSwitch: { targetHarness: "codex" } }];
		await mount();
		expect(composer().props.otherAgents).toMatchObject({ disabled: true });
	});

	it("offers none to a terminated orchestrator, which must be restarted first", async () => {
		await mount({ ...(orchestrator as object), isTerminal: true } as never);
		expect(lastEnabled()).toBe(false);
	});

	// Fast mode goes with the switch only where the model picked has it, as
	// the daemon refuses it for any other.
	it("starts the switch in Fast mode only on a model that has it", async () => {
		fixtures.agentSwitchMenu.mockReturnValue({ ...menu, fast: { codex: { models: ["gpt-5.5"], byDefault: false } } });
		await mount();
		const sendWith = async (pick: object) => {
			await act(async () => composer().props.otherAgents.onPick(pick));
			await act(async () => { await composer().props.onSend("hi"); });
			return fixtures.conversation.send.mock.calls.at(-1)?.[4];
		};
		expect(await sendWith({ harness: "codex", model: "gpt-5.5", modelLabel: "GPT-5.5", fastMode: true })).toEqual({ targetHarness: "codex", model: "gpt-5.5", fastMode: true });
		expect(await sendWith({ harness: "codex", model: "gpt-5.5", modelLabel: "GPT-5.5" })).toEqual({ targetHarness: "codex", model: "gpt-5.5", fastMode: undefined });
		expect(await sendWith({ harness: "codex", model: "gpt-5.1-mini", modelLabel: "mini", fastMode: true })).toEqual({ targetHarness: "codex", model: "gpt-5.1-mini", fastMode: undefined });
	});
});

// Resume on the usage limit notice: with another agent picked it moves the chat
// there, as desktop does, instead of retrying on the agent that hit the limit.
describe("Resume after a usage limit", () => {
	const menu = { agents: [{ id: "codex", label: "Codex" }], models: {} };
	const recovery = () => find("TurnRecoveryProvider")[0].props.value as { limitedTurnId?: string; resume(id: string): Promise<void> };
	const limited = async (send: typeof fixtures.conversation.send) => {
		fixtures.agentSwitchMenu.mockReturnValue(menu);
		fixtures.conversation = {
			...fixtures.conversation,
			snapshot: {
				...fixtures.conversation.snapshot, conversationId: "c-1", controller: { state: "ready" },
				turns: [{ id: "turn-1", state: "failed", providerTurnId: "p-1", hasHumanPrompt: true, usageLimit: { autoResume: false } }, { id: "turn-2", state: "queued" }],
			},
			send, retryTurn: vi.fn(async () => {}), acknowledgeSend: vi.fn(async () => {}),
		} as typeof fixtures.conversation;
		await mount();
	};
	const conversationMock = () => fixtures.conversation as unknown as { retryTurn: ReturnType<typeof vi.fn>; acknowledgeSend: ReturnType<typeof vi.fn> };
	// The daemon's next snapshot: the chat is on Codex, the handoff still queued behind the limited turn.
	const switchLanded = async (turns?: unknown[]) => {
		const snapshot = fixtures.conversation.snapshot as unknown as { turns: unknown[] };
		fixtures.conversation = { ...fixtures.conversation, snapshot: { ...snapshot, harness: "codex", turns: turns ?? [...snapshot.turns, { id: "turn-3", state: "queued" }] } } as typeof fixtures.conversation;
		await rerender();
	};
	const pickCodex = async () => {
		await act(async () => composer().props.otherAgents.onPick({ harness: "codex", model: "gpt-6.1-sol", modelLabel: "GPT-6.1-Sol" }));
	};

	it("sends the handoff prompt as a switch that names the limited turn", async () => {
		const send = vi.fn(async (..._args: unknown[]) => "resume-1");
		await limited(send);
		await pickCodex();
		expect(recovery().limitedTurnId).toBe("turn-1");
		await act(async () => recovery().resume("turn-1"));
		expect(send).toHaveBeenCalledTimes(1);
		const [text, , , , providerSwitch, id] = send.mock.calls[0] as unknown[];
		expect(text).toBe("The previous agent hit its usage limit before it could answer. Carry on with the unfinished request from your handoff note.");
		expect(providerSwitch).toEqual({ targetHarness: "codex", model: "gpt-6.1-sol", resumeTurnId: "turn-1" });
		expect(id).toEqual(expect.any(String));
		expect((fixtures.conversation as unknown as { retryTurn: ReturnType<typeof vi.fn> }).retryTurn).not.toHaveBeenCalled();
	});

	it("asks for Ultracode on a Resume that picked Claude Code with it on, and keeps it for the chat", async () => {
		const send = vi.fn(async (..._args: unknown[]) => "resume-1");
		await limited(send);
		fixtures.agentSwitchMenu.mockReturnValue({ agents: [{ id: "codex", label: "Codex" }, { id: "claude-code", label: "Claude Code" }], models: {} });
		fixtures.conversation = { ...fixtures.conversation, snapshot: { ...fixtures.conversation.snapshot, harness: "codex" } } as typeof fixtures.conversation;
		await rerender();
		await act(async () => composer().props.otherAgents.onPick({ harness: "claude-code", ultracode: true }));
		await act(async () => recovery().resume("turn-1"));
		const [text, , , , providerSwitch] = send.mock.calls[0] as unknown[];
		expect(text).toBe("Ultracode:\nThe previous agent hit its usage limit before it could answer. Carry on with the unfinished request from your handoff note.");
		expect(providerSwitch).toMatchObject({ targetHarness: "claude-code", resumeTurnId: "turn-1", ultracode: true });
		expect(composer().props.resumedSwitch).toEqual({ id: "resume-1", ultracode: true });
	});

	// The send's retry record would otherwise refuse the next message as unresolved.
	it("acknowledges a delivered Resume", async () => {
		const send = vi.fn(async (..._args: unknown[]) => "resume-1");
		await limited(send);
		await pickCodex();
		await act(async () => recovery().resume("turn-1"));
		expect(conversationMock().acknowledgeSend).toHaveBeenCalledWith("resume-1");
	});

	it("sends nothing for a second tap while the handoff is still queued", async () => {
		const send = vi.fn(async (..._args: unknown[]) => "resume-1");
		await limited(send);
		await pickCodex();
		await act(async () => recovery().resume("turn-1"));
		await switchLanded();
		expect(recovery().limitedTurnId).toBe("turn-1");
		await act(async () => recovery().resume("turn-1"));
		expect(send).toHaveBeenCalledTimes(1);
		expect(conversationMock().retryTurn).not.toHaveBeenCalled();
	});

	// Storage failed to drop the record once: a later tap finishes that, and only that.
	it("retries only the acknowledgement after it failed for a delivered Resume", async () => {
		const send = vi.fn(async (..._args: unknown[]) => "resume-1");
		await limited(send);
		conversationMock().acknowledgeSend.mockRejectedValueOnce(new Error("database or disk is full"));
		await pickCodex();
		await act(async () => { await recovery().resume("turn-1").catch(() => {}); });
		await switchLanded();
		await act(async () => recovery().resume("turn-1"));
		await act(async () => recovery().resume("turn-1"));
		expect(send).toHaveBeenCalledTimes(1);
		expect(conversationMock().retryTurn).not.toHaveBeenCalled();
		expect(conversationMock().acknowledgeSend.mock.calls).toEqual([["resume-1"], ["resume-1"]]);
	});

	// Resume is gone once the handoff starts, but its record would still refuse the next message.
	it("finishes a failed acknowledgement after the limited turn has moved on", async () => {
		const send = vi.fn(async (..._args: unknown[]) => "resume-1");
		await limited(send);
		conversationMock().acknowledgeSend.mockRejectedValueOnce(new Error("database or disk is full"));
		await pickCodex();
		await act(async () => { await recovery().resume("turn-1").catch(() => {}); });
		const { turns } = fixtures.conversation.snapshot as unknown as { turns: Array<Record<string, unknown>> };
		await switchLanded(turns.map((turn) => turn.id === "turn-2" ? { ...turn, state: "completed" } : turn));
		expect(recovery().limitedTurnId).toBeUndefined();
		expect(conversationMock().acknowledgeSend.mock.calls).toEqual([["resume-1"], ["resume-1"]]);
		expect(send).toHaveBeenCalledTimes(1);
	});

	// The send failed and the banner's Retry delivered it: that is the handoff, not a request to replay.
	it("does not replay a Resume the failed-send banner delivered", async () => {
		const send = vi.fn(async (..._args: unknown[]): Promise<string> => { throw new Error("offline"); });
		await limited(send);
		await pickCodex();
		await act(async () => { await recovery().resume("turn-1").catch(() => {}); });
		const id = send.mock.calls[0]?.[5] as string;
		fixtures.conversation = { ...fixtures.conversation, completedRetry: { id, draftText: "" } } as typeof fixtures.conversation;
		await rerender();
		await switchLanded();
		await act(async () => recovery().resume("turn-1"));
		expect(send).toHaveBeenCalledTimes(1);
		expect(conversationMock().retryTurn).not.toHaveBeenCalled();
	});

	it("keeps retrying the acknowledgement of a Resume the failed-send banner delivered", async () => {
		const send = vi.fn(async (..._args: unknown[]): Promise<string> => { throw new Error("offline"); });
		await limited(send);
		await pickCodex();
		await act(async () => { await recovery().resume("turn-1").catch(() => {}); });
		const id = send.mock.calls[0]?.[5] as string;
		conversationMock().acknowledgeSend.mockRejectedValueOnce(new Error("database or disk is full"));
		fixtures.conversation = { ...fixtures.conversation, completedRetry: { id, draftText: "" } } as typeof fixtures.conversation;
		await rerender();
		await switchLanded();
		await act(async () => recovery().resume("turn-1"));
		expect(conversationMock().acknowledgeSend.mock.calls).toEqual([[id], [id]]);
		expect(send).toHaveBeenCalledTimes(1);
		expect(conversationMock().retryTurn).not.toHaveBeenCalled();
	});

	// The refresh inside the banner's Retry can start the handoff, clearing the intent,
	// before the retry completes.
	it("retries the acknowledgement of a banner-delivered Resume after its intent cleared", async () => {
		const send = vi.fn(async (..._args: unknown[]): Promise<string> => { throw new Error("offline"); });
		await limited(send);
		await pickCodex();
		await act(async () => { await recovery().resume("turn-1").catch(() => {}); });
		const id = send.mock.calls[0]?.[5] as string;
		const { turns } = fixtures.conversation.snapshot as unknown as { turns: Array<Record<string, unknown>> };
		const started = turns.map((turn) => turn.id === "turn-2" ? { ...turn, state: "completed" } : turn);
		await switchLanded(started);
		expect(recovery().limitedTurnId).toBeUndefined();
		conversationMock().acknowledgeSend.mockRejectedValueOnce(new Error("database or disk is full"));
		fixtures.conversation = { ...fixtures.conversation, completedRetry: { id, draftText: "" } } as typeof fixtures.conversation;
		await rerender();
		await switchLanded([...started]);
		expect(conversationMock().acknowledgeSend.mock.calls).toEqual([[id], [id]]);
		expect(send).toHaveBeenCalledTimes(1);
		expect(conversationMock().retryTurn).not.toHaveBeenCalled();
	});

	// The switch went through but the send's answer was lost: the handoff may already be queued.
	it("resolves an unconfirmed Resume under its id once the switch has landed", async () => {
		const send = vi.fn(async (..._args: unknown[]): Promise<string> => { throw new Error("offline"); });
		await limited(send);
		await pickCodex();
		await act(async () => { await recovery().resume("turn-1").catch(() => {}); });
		const id = send.mock.calls[0]?.[5] as string;
		const retrySend = vi.fn(async () => {});
		fixtures.conversation = { ...fixtures.conversation, retrySend, pendingSends: [{ id, state: "failed", providerSwitch: { targetHarness: "codex", resumeTurnId: "turn-1" } }] } as typeof fixtures.conversation;
		await switchLanded();
		expect(recovery().limitedTurnId).toBe("turn-1");
		await act(async () => recovery().resume("turn-1"));
		expect(retrySend).toHaveBeenCalledWith(id);
		expect(conversationMock().acknowledgeSend).toHaveBeenCalledWith(id);
		expect(send).toHaveBeenCalledTimes(1);
		expect(conversationMock().retryTurn).not.toHaveBeenCalled();
	});

	it("treats Resume as new once the limited turn has changed", async () => {
		const send = vi.fn(async (..._args: unknown[]) => "resume-1");
		await limited(send);
		await pickCodex();
		await act(async () => recovery().resume("turn-1"));
		const { turns } = fixtures.conversation.snapshot as unknown as { turns: Array<Record<string, unknown>> };
		await switchLanded(turns.map((turn) => turn.id === "turn-2" ? { ...turn, state: "completed" } : turn));
		expect(recovery().limitedTurnId).toBeUndefined();
		await act(async () => recovery().resume("turn-1"));
		expect(conversationMock().retryTurn).toHaveBeenCalledWith("turn-1");
	});

	it("keeps one id for a Resume tapped again after it failed", async () => {
		const send = vi.fn(async (..._args: unknown[]): Promise<string> => { throw new Error("offline"); });
		await limited(send);
		await pickCodex();
		await act(async () => { await recovery().resume("turn-1").catch(() => {}); });
		await act(async () => { await recovery().resume("turn-1").catch(() => {}); });
		expect(send).toHaveBeenCalledTimes(2);
		expect(send.mock.calls[0]?.[5]).toBe(send.mock.calls[1]?.[5]);
	});

	it("retries on the same agent when no other agent is picked", async () => {
		const send = vi.fn(async (..._args: unknown[]) => "x");
		await limited(send);
		await act(async () => recovery().resume("turn-1"));
		expect(send).not.toHaveBeenCalled();
		expect((fixtures.conversation as unknown as { retryTurn: ReturnType<typeof vi.fn> }).retryTurn).toHaveBeenCalledWith("turn-1");
	});
});

// A send waiting for the machine's connection (the check after a resume) is
// drawn like any sent message: a "Waiting to send…" label read as broken for
// what is usually a blink. A wait that fails puts the text back in the
// composer with its error (useConversation).
describe("A send waiting for the machine's connection", () => {
	const waiting = { id: "send-1", draftText: "Ship it", text: "Ship it", kind: "send", state: "waiting", hasAttachments: false };
	const waitingCopy = () => JSON.stringify(renderer!.toJSON()).includes("Waiting to send");

	it("shows no waiting copy, whatever kind of send it is", async () => {
		fixtures.conversation = { ...fixtures.conversation, pendingSends: [waiting] };
		await mount();
		expect(bannerTitles()).toEqual([]);
		expect(waitingCopy()).toBe(false);
	});

	it("shows no waiting copy for a plain message sent while the agent is idle", async () => {
		const sendConversation = vi.fn(() => new Promise<string>(() => {}));
		fixtures.conversation = {
			...fixtures.conversation,
			snapshot: { ...fixtures.conversation.snapshot, conversationId: "c-1", controller: { state: "ready" } },
			send: sendConversation,
		} as typeof fixtures.conversation;
		await mount();
		await act(async () => { void composer().props.onSend("Ship it"); });
		expect(sendConversation).toHaveBeenCalled();
		fixtures.conversation = { ...fixtures.conversation, pendingSends: [waiting] };
		await rerender();
		expect(bannerTitles()).toEqual([]);
		expect(waitingCopy()).toBe(false);
	});
});

describe("A new V2 orchestrator's chat", () => {
	const orchestrator = { id: "orch-1", projectId: "project-1", projectName: "QA", status: "working", mode: "chat" } as never;
	const greeting = { id: "note", kind: "message", role: "user", origin: "automation", text: "Say hello", clientMessageId: "orchestrator-greeting:1", sequence: 1, turnId: "hello" };
	const hello = { id: "hi", kind: "message", role: "assistant", text: "Hi, I'm QA.", sequence: 2, turnId: "hello" };
	const show = async (state: string, turns: unknown[], items: unknown[]) => {
		fixtures.conversation = { ...fixtures.conversation, snapshot: { ...fixtures.conversation.snapshot, controller: { state }, turns, items } };
		await act(async () => { renderer ? renderer.update(<ChatSessionScreen session={orchestrator} />) : (renderer = create(<ChatSessionScreen session={orchestrator} />)); });
	};
	const locked = () => [composer().props.lockedPlaceholder, composer().props.starting];
	const LOCKED = ["Message QA…", true];
	const OPEN = [undefined, false];

	beforeEach(() => {
		vi.useFakeTimers();
		fixtures.presentation = { kind: "orchestrator", name: "QA", look: "blue.conductor", character: "conductor" };
	});

	it("takes no message until its hello, through the moment before the hello is asked for", async () => {
		await show("connecting", [], []);
		expect(locked()).toEqual(LOCKED);
		await show("running", [], []);
		expect(locked()).toEqual(LOCKED);
		await show("running", [{ id: "hello", state: "running" }], [greeting]);
		await act(async () => { vi.advanceTimersByTime(60_000); });
		expect(locked()).toEqual(LOCKED);
		await show("running", [{ id: "hello", state: "running" }], [greeting, hello]);
		expect(locked()).toEqual(OPEN);
	});

	it("takes one when the hello never comes, or its agent stopped", async () => {
		await show("connecting", [], []);
		await show("running", [{ id: "hello", state: "failed" }], [greeting]);
		expect(locked()).toEqual(LOCKED);
		await act(async () => { vi.advanceTimersByTime(4_000); });
		expect(locked()).toEqual(OPEN);
	});

	it("wakes its stopped agent before the message goes out, without the stopped banner", async () => {
		const wake = Promise.withResolvers<void>();
		vi.mocked(resumeSessionAgent).mockReset().mockReturnValueOnce(wake.promise);
		await show("stopped", [], [greeting, hello]);
		expect(composer().props.wakesOnSend).toBe(true);
		const sent = composer().props.onSend("Ship it") as Promise<string>;
		await act(async () => {});
		expect(fixtures.conversation.send).not.toHaveBeenCalled();
		expect(bannerTitles()).toEqual([]);
		await act(async () => { wake.resolve(); await sent; });
		expect(fixtures.conversation.send).toHaveBeenCalledTimes(1);
	});

	it("queues a message during an account move, without waking the agent the move stopped", async () => {
		vi.mocked(resumeSessionAgent).mockReset();
		fixtures.interfaceSwitch.transition = { id: "t-1", phase: "target_starting", targetMode: "chat", sourceAccountId: "a", targetAccountId: "w" };
		await show("stopped", [], [greeting, hello]);
		await act(async () => { await composer().props.onSend("Ship it"); });
		expect(resumeSessionAgent).not.toHaveBeenCalled();
		expect(fixtures.conversation.send).toHaveBeenCalledTimes(1);
	});

	it("reacts after an account move without waking the agent, until the chat is read again", async () => {
		vi.mocked(resumeSessionAgent).mockReset();
		const react = vi.fn(async () => {});
		Object.assign(fixtures.conversation, { react });
		Object.assign(fixtures.conversation.snapshot, { supportsExcerpts: true });
		fixtures.conversation.refresh.mockReturnValue(new Promise(() => {}));
		fixtures.interfaceSwitch.transition = { id: "t-1", phase: "target_starting", targetMode: "chat", sourceAccountId: "a", targetAccountId: "w" };
		await show("stopped", [], [greeting, hello]);
		fixtures.interfaceSwitch.transition = { ...fixtures.interfaceSwitch.transition, phase: "completed" };
		await show("stopped", [], [greeting, hello]);
		await act(async () => { find("ChatTimeline")[0].props.messageActions.react({ conversationId: "c-1", messageId: "hi", revision: 1, role: "assistant", text: "Hi, I'm QA.", start: 0 }, "👍"); });
		expect(react).toHaveBeenCalledOnce();
		expect(resumeSessionAgent).not.toHaveBeenCalled();
	});

	it("gives a message back with the reason when its agent does not wake", async () => {
		vi.mocked(resumeSessionAgent).mockReset().mockRejectedValueOnce(new Error("The worktree is gone"));
		await show("stopped", [], [greeting, hello]);
		await act(async () => { await expect(composer().props.onSend("Ship it")).rejects.toThrow("The worktree is gone"); });
		expect(fixtures.conversation.send).not.toHaveBeenCalled();
		expect(find("ChatTimeline")[0].props.sendAnchor).toBeUndefined();
	});

	it("asks its machine for its chat once per opening, so new replies are marked as an orchestrator's", async () => {
		await show("ready", [], [greeting, hello]);
		expect(fixtures.ensureChat).not.toHaveBeenCalled();
		fixtures.orchestratorMode = "v2";
		fixtures.v2On = true;
		await show("ready", [], [greeting, hello]);
		await show("ready", [], [greeting, hello]);
		expect(fixtures.ensureChat.mock.calls.map(([, projectId]) => projectId)).toEqual(["project-1"]);
	});
});

describe("An orchestrator's wakes on its chat screen", () => {
	const project = { id: "orch-1", projectId: "project-1", projectName: "Shop", mode: "chat" } as unknown as Parameters<typeof ChatSessionScreen>[0]["session"];
	const said = (id: string, turnId: string, role: string, origin: string, text: string) => ({ kind: "message", id, turnId, role, origin, text });
	const wake = "Why you woke: Routine 'Example monitor' is due.\nWake key: wk_0000000000000000";
	const items = [
		said("ask", "t1", "user", "human", "Watch the example PRs"), said("answer", "t1", "assistant", "provider", "Watching them."),
		said("quiet-wake", "t2", "user", "automation", wake), said("quiet-reply", "t2", "assistant", "provider", "[digest]"),
		said("wake", "t3", "user", "automation", wake), said("reply", "t3", "assistant", "provider", "PR 12 needs you."),
		{ kind: "activity", id: "tell", turnId: "t3", activityKind: "system", summary: "PR 12 needs you.", detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text: "PR 12 needs you." } } },
	].map((item, sequence) => ({ ...item, sequence }));
	const open = async (session = project, list: { id: string }[] = items) => {
		fixtures.conversation = { ...fixtures.conversation, snapshot: { ...fixtures.conversation.snapshot, items: list, turns: ["t0", "t1", "t2", "t3"].map((id) => ({ id, state: "completed", hasEventPrompt: id !== "t1" })) } };
		await act(async () => { renderer = create(<ChatSessionScreen session={session} />); });
		const { shown, chat } = find("ChatTimeline")[0].props;
		return { shown: shown.map((item: { id: string }) => item.id), chat };
	};

	it.each([false, true])("are hidden on a V2 computer with the phone's switch %s", async (v2On) => {
		fixtures.orchestratorMode = "v2";
		fixtures.v2On = v2On;
		const { shown, chat } = await open();
		expect(shown).toEqual(["ask", "answer", "tell"]);
		expect(chat).toMatchObject({ on: true, v2: v2On, face: undefined });
	});

	it.each([false, true])("leave a V1 computer's chat as it is with the phone's switch %s", async (v2On) => {
		fixtures.v2On = v2On;
		expect((await open()).shown).toEqual(items.map((item) => item.id));
		expect(fixtures.ensureChat).not.toHaveBeenCalled();
	});

	const history = [said("report", "t0", "user", "automation", "Worker finished"), said("summary", "t0", "assistant", "provider", "The worker is done.")];
	const line = { kind: "activity", id: "line", activityKind: "system", detail: { event: "orchestrator.v2" } };
	const back = { ...line, id: "back", detail: { event: "orchestrator.v1" } };
	const wakeSteps = [{ kind: "activity", id: "step", turnId: "t2", activityKind: "command", status: "completed", summary: "gh pr list" }];
	const lateReply = { ...line, id: "late", turnId: "t9", detail: { event: "bot_reply", botReply: { name: "QA", projectId: "project-2", sessionId: "orch-2", status: "answered", text: "Looks good." } } };
	const lateTell = { ...line, id: "late", turnId: "t9", summary: "Done.", detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text: "Done." } } };

	it.each([
		["with no V1/V2 line", [...history, ...items], ["report", "summary", "ask", "answer", "tell"]],
		["with the line written after them", [...history, ...items, line], ["report", "summary", "ask", "answer", "tell", "line"]],
		["with the line before them", [...history, line, ...items], ["report", "summary", "line", "ask", "answer", "tell"]],
		["after the computer went back to V1 and to V2 again", [back, ...history, ...items], ["back", "report", "summary", "ask", "answer", "tell"]],
		["after a mention's answer that came once the computer was back on V1", [back, lateReply, ...history, ...items], ["back", "late", "report", "summary", "ask", "answer", "tell"]],
		["after a message recorded once the computer was back on V1", [back, lateTell, ...history, ...items], ["back", "late", "report", "summary", "ask", "answer", "tell"]],
		["with a wake's prompt not loaded and its reply silent", [...wakeSteps, said("silent", "t2", "assistant", "provider", "[silent] Nothing new."), ...items.slice(4)], ["tell"]],
		["with a wake's prompt not loaded and its message not recorded yet", [said("now", "t2", "assistant", "provider", "[now] PR 12 needs you.")], []],
		["when there are none yet", history, ["report", "summary"]],
	])("are hidden without hiding the V1 turns above, %s", async (_case, list, expected) => {
		fixtures.orchestratorMode = "v2";
		expect((await open(project, list.map((item, sequence) => ({ ...item, sequence })))).shown).toEqual(expected);
	});

	it("leave a worker's chat on a V2 computer as it is", async () => {
		fixtures.orchestratorMode = "v2";
		expect((await open({ id: "worker-1", projectId: "project-1" } as unknown as typeof project)).shown).toEqual(items.map((item) => item.id));
		expect(fixtures.ensureChat).not.toHaveBeenCalled();
	});
});

describe("Chat whose machine is down", () => {
	// A machine that is off (a shut-down Mac mini) cannot be read: the chat keeps
	// the saved transcript and its composer says why it is not updating, as the
	// board does, with Retry where Send was.
	it("hands the machine's state to the composer, whose Retry checks the machine and reads the chat again", async () => {
		machineState.current = { kind: "unreachable", text: "Can't reach machine-1" };
		try {
			await mount();
			expect(machineState.hostIds.at(-1)).toBe("host-1");
			expect(composer().props.machineState).toEqual({ kind: "unreachable", text: "Can't reach machine-1" });
			expect(find("FreshnessLine")).toHaveLength(0);
			fixtures.conversation.refresh.mockClear();
			await act(async () => { (composer().props.onRetryMachine as () => void)(); });
			expect(fixtures.refreshHost).toHaveBeenCalledWith("host-1");
			expect(fixtures.conversation.refresh).toHaveBeenCalledTimes(1);
		} finally {
			machineState.current = null;
		}
	});
});

describe("Chat never opened on this phone, whose machine does not answer", () => {
	const unanswered = () => {
		const shown = fixtures.conversation as unknown as Record<string, unknown>;
		shown.snapshot = undefined;
		shown.error = "Couldn't reach your machine. Make sure Orchestrator is running there, then try again.";
		shown.errorUnreachable = true;
	};
	const emptyTitles = () => find("EmptyState").map((state) => state.props.title);

	// The first read can time out before the app's own check of the machine
	// does: until it does, the screen says the machine is being reached again,
	// not that the chat failed to load.
	it("says it is reconnecting while the app has not yet found the machine down", async () => {
		unanswered();
		await mount();
		expect(emptyTitles()).toEqual(["Reconnecting…"]);
	});

	it("offers Retry, which checks the machine and reads the chat again", async () => {
		unanswered();
		await mount();
		fixtures.conversation.refresh.mockClear();
		const retry = find("EmptyState")[0].props.action as { props: { onPress: () => Promise<void> } };
		await act(async () => { await retry.props.onPress(); });
		expect(fixtures.refreshHost).toHaveBeenCalledWith("host-1");
		expect(fixtures.conversation.refresh).toHaveBeenCalledTimes(1);
	});

	it("reads over the route found by Retry's machine check, not the one from the tap", async () => {
		unanswered();
		let hostChecked!: () => void;
		fixtures.refreshHost.mockImplementation(() => new Promise<void>((resolve) => { hostChecked = resolve; }));
		await mount();
		const before = fixtures.conversation.refresh;
		before.mockClear();
		const retry = find("EmptyState")[0].props.action as { props: { onPress: () => Promise<void> } };
		let retried!: Promise<void>;
		await act(async () => { retried = retry.props.onPress(); });
		// A new route gives the conversation a new refresh.
		const after = vi.fn(async () => true);
		fixtures.conversation = { ...fixtures.conversation, refresh: after };
		await rerender();
		// The reconnect effect reads once on its own; only Retry's read is counted.
		after.mockClear();
		await act(async () => { hostChecked(); await retried; });
		expect(after).toHaveBeenCalledTimes(1);
		expect(before).not.toHaveBeenCalled();
	});

	// The screen stays mounted when it moves to another chat: a read of the
	// chat Retry was tapped in would land in the next one.
	it.each([
		["offline", "resolve"], ["offline", "reject"],
		["composer", "resolve"], ["composer", "reject"],
	] as const)("isolates %s retries when switching chats before the first check can %s", async (surface, outcome) => {
		unanswered();
		fixtures.link = { unreachable: true, health: "unreachable" };
		const first = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		fixtures.refreshHost.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
		const offlineRetry = () => (find("EmptyState")[0].props.action as { props: { onPress(): void; loading: boolean } }).props;
		await mount();
		const previous = fixtures.conversation.refresh;
		previous.mockClear();
		await act(async () => { offlineRetry().onPress(); });
		expect(offlineRetry().loading).toBe(true);

		fixtures.conversation = fixtures.freshConversation();
		if (surface === "offline") unanswered();
		machineState.current = { kind: "unreachable", text: "Can't reach machine-1" };
		try {
			await act(async () => renderer!.update(<ChatSessionScreen session={{ ...(session as object), id: "worker-2" } as never} />));
			const current = fixtures.conversation.refresh;
			current.mockClear();
			const busy = () => surface === "offline" ? offlineRetry().loading : composer().props.retryingMachine;
			expect(busy()).toBe(false);
			await act(async () => {
				if (surface === "offline") offlineRetry().onPress();
				else composer().props.onRetryMachine();
			});
			expect(fixtures.refreshHost).toHaveBeenCalledTimes(2);
			expect(busy()).toBe(true);
			await act(async () => {
				if (outcome === "reject") first.reject(new Error("Disconnected"));
				else first.resolve();
			});
			expect(previous).not.toHaveBeenCalled();
			expect(current).not.toHaveBeenCalled();
			expect(busy()).toBe(true);
			await act(async () => { second.resolve(); });
			expect(current).toHaveBeenCalledTimes(1);
			expect(busy()).toBe(false);
		} finally {
			machineState.current = null;
		}
	});

	// A slow first page or a stalled body times out while the board still
	// reaches the machine, so no reconnect comes along to retry the read.
	it("reads the chat again on its own while the app still reaches the machine", async () => {
		vi.useFakeTimers();
		unanswered();
		await mount();
		fixtures.conversation.refresh.mockClear();
		await act(async () => { await vi.advanceTimersByTimeAsync(UNANSWERED_LOAD_RETRY_MS); });
		expect(fixtures.conversation.refresh).toHaveBeenCalledTimes(1);
		await act(async () => { await vi.advanceTimersByTimeAsync(UNANSWERED_LOAD_RETRY_MS); });
		expect(fixtures.conversation.refresh).toHaveBeenCalledTimes(2);
	});

	it("says the machine is offline once the app has found it down", async () => {
		unanswered();
		fixtures.link = { unreachable: true, health: "unreachable" };
		await mount();
		expect(emptyTitles()).toEqual(["This machine is offline"]);
	});

	it("still says the chat could not load when the machine answered with an error", async () => {
		unanswered();
		(fixtures.conversation as unknown as Record<string, unknown>).errorUnreachable = false;
		await mount();
		expect(emptyTitles()).toEqual(["Couldn't load the conversation"]);
	});
});

describe("Reading the chat", () => {
	const replyAt = "2026-12-15T10:00:00Z";
	const answerRead = async () => {
		const row = fixtures.boardRows[0] as { replyAt: string };
		fixtures.conversation = { ...fixtures.conversation, shownReplyAt: row.replyAt };
		await rerender();
	};
	beforeEach(() => {
		fixtures.boardRows = [{ id: "worker-1", unread: true, replyAt }];
	});

	it("marks an unread worker read once a live read shows its conversation", async () => {
		await mount();
		expect(fixtures.setWorkerRead).not.toHaveBeenCalled();
		await answerRead();
		expect(fixtures.setWorkerRead).toHaveBeenCalledWith("worker-1", true, replyAt);
	});

	it("leaves a newer reply unread until a read sent after the board showed it answers", async () => {
		await mount();
		await answerRead();
		fixtures.setWorkerRead.mockClear();
		const newer = "2026-12-15T10:05:00Z";
		fixtures.boardRows = [{ id: "worker-1", unread: true, replyAt: newer }];
		await rerender();
		expect(fixtures.setWorkerRead).not.toHaveBeenCalled();
		await answerRead();
		expect(fixtures.setWorkerRead).toHaveBeenCalledWith("worker-1", true, newer);
	});

	it("leaves the reply unread while the conversation can't load", async () => {
		const shown = fixtures.conversation as unknown as Record<string, unknown>;
		shown.snapshot = undefined;
		shown.error = "Couldn't load the conversation";
		await mount();
		await answerRead();
		expect(fixtures.setWorkerRead).not.toHaveBeenCalled();
	});

	it("leaves the reply unread when the conversation is unavailable", async () => {
		(fixtures.conversation as unknown as Record<string, unknown>).unavailable = { message: "The agent's history is gone." };
		await mount();
		await answerRead();
		expect(fixtures.setWorkerRead).not.toHaveBeenCalled();
	});
});

describe("Chat while it switches account", () => {
	const accounts = [
		{ id: "a", provider: "claude", email: "alex@example.com", signedIn: true, default: true },
		{ id: "w", provider: "claude", email: "work@example.com", signedIn: true, default: false },
	];
	const move = (phase: string) => ({ id: "t-1", phase, targetMode: "chat", sourceAccountId: "a", targetAccountId: "w" });
	const pick = (id: string) => act(async () => composer().props.accounts.onPick(id));
	const question = () => vi.mocked(Alert.alert).mock.lastCall as [string, string, { text: string; onPress?: () => void }[]];
	const answer = (text: string) => act(async () => question()[2].find((button) => button.text === text)!.onPress?.());
	const working = () => { fixtures.conversation.snapshot.turns = [{ id: "turn-1", state: "running" }]; };

	beforeEach(() => {
		vi.mocked(Alert.alert).mockClear();
		fixtures.agentAccounts = { ...fixtures.agentAccounts, accounts, current: "a" };
	});

	it("offers the composer the agent's accounts, and none with a single login", async () => {
		await mount();
		expect(composer().props.accounts).toMatchObject({ agent: "claude-code", current: { id: "a" } });
		fixtures.agentAccounts = { ...fixtures.agentAccounts, accounts: accounts.slice(0, 1) };
		await rerender();
		expect(composer().props.accounts).toBeUndefined();
	});

	it("moves an idle chat at once and names the account from the tap on", async () => {
		let settle = () => {};
		fixtures.moveAccount.mockImplementation(() => new Promise<void>((resolve) => { settle = resolve; }));
		await mount();
		await pick("w");
		expect(Alert.alert).not.toHaveBeenCalled();
		expect(fixtures.moveAccount).toHaveBeenCalledExactlyOnceWith(expect.anything(), "worker-1", "w", false);
		expect(composer().props).toMatchObject({ switchingAccount: "work@example.com", settingsLocked: true, disabled: true });
		await pick("w");
		expect(fixtures.moveAccount).toHaveBeenCalledOnce();
		await act(async () => settle());
		expect(fixtures.interfaceSwitch.refresh).toHaveBeenCalledOnce();
		expect(composer().props).toMatchObject({ switchingAccount: undefined, settingsLocked: false, disabled: false });
	});

	it("shows no stopped agent when the move is seen done before the chat is read again", async () => {
		vi.useFakeTimers();
		const read = Promise.withResolvers<boolean>();
		fixtures.conversation.refresh.mockResolvedValueOnce(false).mockReturnValueOnce(read.promise);
		fixtures.interfaceSwitch.transition = { id: "t-1", phase: "target_starting", targetMode: "chat", sourceAccountId: "a", targetAccountId: "w" };
		fixtures.conversation.snapshot.controller = { state: "stopped" };
		await mount();
		fixtures.interfaceSwitch.transition = { ...fixtures.interfaceSwitch.transition, phase: "completed" };
		await rerender();
		expect(bannerTitles()).toEqual([]);
		expect(composer().props.snapshot.controller.state).toBe("ready");
		// The machine did not answer the first read, so it is read again.
		await act(async () => { vi.advanceTimersByTime(MOVE_READ_RETRY_MS); });
		expect(fixtures.conversation.refresh).toHaveBeenCalledTimes(2);
		expect(bannerTitles()).toEqual([]);
		// Still stopped in the read made after the move: the agent really is.
		await act(async () => { read.resolve(true); });
		expect(bannerTitles()).toEqual(["The agent stopped"]);
	});

	it("goes on naming the account when the status read after an accepted move fails", async () => {
		fixtures.moveAccount.mockResolvedValue(move("source_stopping"));
		fixtures.interfaceSwitch.adopt.mockImplementation((transition) => { fixtures.interfaceSwitch.transition = transition; });
		fixtures.interfaceSwitch.refresh.mockResolvedValue({ ok: false, error: "Network request failed" });
		await mount();
		await pick("w");
		await rerender();
		expect(composer().props).toMatchObject({ switchingAccount: "work@example.com", settingsLocked: true, disabled: true });
	});

	it("stops naming the account once the move is seen done, though the read after it is still out", async () => {
		fixtures.moveAccount.mockResolvedValue(move("source_stopping"));
		fixtures.interfaceSwitch.refresh.mockReturnValue(new Promise(() => {}));
		await mount();
		await pick("w");
		fixtures.interfaceSwitch.transition = move("completed");
		await rerender();
		expect(fixtures.interfaceSwitch.adopt).toHaveBeenCalledOnce();
		expect(composer().props).toMatchObject({ switchingAccount: undefined, disabled: false });
	});

	it("keeps a late answer to a move out of the chat opened since", async () => {
		const answer = Promise.withResolvers<unknown>();
		fixtures.moveAccount.mockReturnValue(answer.promise);
		await mount();
		await pick("w");
		await act(async () => renderer!.update(<ChatSessionScreen session={{ ...(session as object), id: "worker-2" } as never} />));
		await act(async () => answer.resolve(move("source_stopping")));
		expect(fixtures.interfaceSwitch.adopt).not.toHaveBeenCalled();
		expect(fixtures.interfaceSwitch.refresh).not.toHaveBeenCalled();
	});

	it("asks a working chat whether to wait for the turn or stop it", async () => {
		working();
		await mount();
		await pick("w");
		expect(fixtures.moveAccount).not.toHaveBeenCalled();
		expect(question()[2].map((button) => button.text)).toEqual(["Cancel", "Switch after this turn", "Stop and switch now"]);
		await answer("Switch after this turn");
		expect(fixtures.moveAccount).toHaveBeenLastCalledWith(expect.anything(), "worker-1", "w", false);
		await pick("w");
		await answer("Stop and switch now");
		expect(fixtures.moveAccount).toHaveBeenLastCalledWith(expect.anything(), "worker-1", "w", true);
		expect(question()[1]).not.toContain("queued");
		fixtures.conversation.snapshot.turns = [{ id: "turn-1", state: "running" }, { id: "turn-2", state: "queued" }];
		await rerender();
		await pick("w");
		expect(question()[1]).toContain("Stopping also cancels your queued messages.");
	});

	it("says a refused move, and lets the chat go on", async () => {
		fixtures.moveAccount.mockRejectedValue(new Error("Sign in to this account first"));
		await mount();
		await pick("w");
		expect(question()[0]).toBe("Couldn't switch account");
		expect(composer().props).toMatchObject({ switchingAccount: undefined, disabled: false });
	});

	it("keeps naming the account when a move's answer is lost, until the machine says whether it started", async () => {
		vi.useFakeTimers();
		const switching = () => composer().props.switchingAccount;
		const later = () => act(async () => { await vi.advanceTimersByTimeAsync(MOVE_READ_RETRY_MS); });
		const { refresh } = fixtures.interfaceSwitch;
		fixtures.moveAccount.mockRejectedValue(new UnreachableError("timeout"));
		// An older move to the same account is not this one.
		fixtures.interfaceSwitch.transition = move("completed");
		refresh.mockResolvedValue({ ok: false, error: "offline" });
		await mount();
		await pick("w");
		expect(switching()).toBe("work@example.com");
		await later();
		expect(refresh).toHaveBeenCalledTimes(2);
		expect(switching()).toBe("work@example.com");
		expect(Alert.alert).not.toHaveBeenCalled();
		refresh.mockResolvedValue({ ok: true, status: { transition: move("completed") } });
		await later();
		expect(question()[0]).toBe("Couldn't switch account");
		expect(switching()).toBeUndefined();
		vi.mocked(Alert.alert).mockClear();
		refresh.mockResolvedValue({ ok: true, status: { transition: { ...move("target_starting"), id: "t-2" } } });
		await pick("w");
		expect(Alert.alert).not.toHaveBeenCalled();
		await later();
		expect(refresh).toHaveBeenCalledTimes(4);
	});

	it("offers Cancel while the move waits for the turn", async () => {
		working();
		fixtures.interfaceSwitch.transition = move("draining");
		await mount();
		expect(find("InlineBanner")[0].props).toMatchObject({ title: "Switching account · finishing current work", action: "Cancel" });
		expect(composer().props).toMatchObject({ disabled: true, switchingAccount: "work@example.com" });
	});

	it("keeps the conversation on screen while the agent restarts, and takes messages once the old one has stopped", async () => {
		fixtures.interfaceSwitch.transition = move("source_stopping");
		fixtures.conversation.snapshot.controller = { state: "stopped" };
		await mount();
		expect(card()).toBeUndefined();
		expect(bannerTitles()).toEqual([]);
		expect(composer().props).toMatchObject({ disabled: true, settingsLocked: true });
		expect(composer().props.snapshot.controller.state).toBe("ready");
		fixtures.interfaceSwitch.transition = move("target_starting");
		await rerender();
		expect(composer().props).toMatchObject({ disabled: false, pending: false, settingsLocked: true });
		expect(composer().props.accounts.current.id).toBe("w");
	});

	it("steers no message into the turn the move stopped, so it waits for the new account", async () => {
		await mount();
		expect(composer().props.steerUnavailable).toBe(false);
		fixtures.interfaceSwitch.transition = move("target_starting");
		await rerender();
		expect(composer().props.steerUnavailable).toBe(true);
	});

	it("still covers the chat when the move needs Orchestrator restarted", async () => {
		fixtures.interfaceSwitch.transition = { ...move("target_starting"), errorCode: "TARGET_STOP_UNCONFIRMED" };
		await mount();
		expect(card().props).toMatchObject({ blocked: true });
		expect(composer().props.disabled).toBe(true);
	});

	it("shows an agent that stopped once the move is over", async () => {
		fixtures.interfaceSwitch.transition = move("completed");
		fixtures.conversation.snapshot.controller = { state: "stopped" };
		await mount();
		expect(composer().props.snapshot.controller.state).toBe("stopped");
	});
});
