import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardSession } from "../api";

const fixtures = vi.hoisted(() => ({
	app: {
		config: { host: "dev.local" },
		machine: "machine-1",
		currentHostId: "mac",
		connection: "open",
		unreachable: false,
		linkHealth: "ok",
		phoneOffline: false,
		phoneNetwork: { connected: true, internet: true },
		getPrimaryLastSyncAt: (): number | undefined => undefined,
		hostStates: [] as object[],
		projects: [{ id: "project-1", name: "Agent Orchestrator" }],
		sessions: [],
		restore: vi.fn(async (_id: string, _hostId?: string) => {}),
		refreshHost: vi.fn(async (_hostId: string) => {}),
		waitForConnection: vi.fn(),
	},
	conversation: {
		snapshot: { title: "Fix the bug", harness: "claude-code", turns: [], items: [], controller: { state: "stopped" } } as object | undefined,
		loading: false,
		loadingOlder: false,
		olderError: undefined,
		error: undefined as string | undefined,
		errorUnreachable: false,
		unavailable: undefined,
		liveReplies: {},
		refresh: vi.fn(async () => {}),
		loadOlder: vi.fn(async () => {}),
	},
	conversationCalls: [] as { sessionId: string }[],
	navigation: { setOptions: vi.fn() },
	router: { push: vi.fn() },
}));

const host = vi.hoisted(() => async (name: string) => {
	const React = await import("react");
	return ({ children, ...props }: { children?: import("react").ReactNode }) => React.createElement(name, props, children);
});

vi.mock("react-native", async () => ({
	Platform: { OS: "ios", Version: "18.0", select: (options: Record<string, unknown>) => options.ios ?? options.default },
	StyleSheet: { create: (styles: object) => styles, absoluteFill: {}, hairlineWidth: 1 },
	View: await host("View"),
	Text: await host("Text"),
	AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 34, left: 0, right: 0 }) }));
vi.mock("expo-router", () => ({ useNavigation: () => fixtures.navigation, useRouter: () => fixtures.router }));
vi.mock("../api", () => ({ mobileReachablePreviewURL: () => undefined }));
vi.mock("../store", () => ({
	useApp: () => fixtures.app,
	useAppSnapshot: () => () => fixtures.app,
	useAppSelector: <T,>(selector: (state: typeof fixtures.app) => T) => selector(fixtures.app),
}));
vi.mock("../haptics", () => ({ haptics: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../openGitHub", () => ({ openGitHub: vi.fn() }));
vi.mock("../divider", () => ({ rowDividerWidth: 1 }));
vi.mock("./ShimmerText", async () => ({ ShimmerText: await host("ShimmerText") }));
vi.mock("../AppSymbol", async () => ({ AppSymbol: await host("AppSymbol") }));
vi.mock("../InlineBanner", async () => ({ InlineBanner: await host("InlineBanner") }));
vi.mock("../ui", async () => ({ Button: await host("Button"), EmptyState: await host("EmptyState") }));
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: (_target, key) => `#${String(key)}` });
	return { useTheme: () => theme, useThemedStyles: (factory: (value: unknown) => unknown) => factory(theme) };
});
vi.mock("../telemetry/useSessionSurface", () => ({ useSessionContentShown: vi.fn() }));
vi.mock("./automationMessages", () => ({ sessionLink: () => undefined }));
vi.mock("./ChatMarkdown", async () => ({ ChatLinkProvider: await host("ChatLinkProvider") }));
vi.mock("./ChatTimeline", async () => ({ ChatTimeline: await host("ChatTimeline") }));
vi.mock("./ConversationTitle", async () => ({ ConversationTitle: await host("ConversationTitle") }));
vi.mock("./chatPushTiming", () => ({ useChatPushTiming: () => ({ holdArrivingSnapshot: false, timelineMounted: true }) }));
vi.mock("./useConversation", () => ({
	useMobileConversation: (_config: unknown, _machine: string, sessionId: string) => {
		fixtures.conversationCalls.push({ sessionId });
		return fixtures.conversation;
	},
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

import { ArchivedChatScreen, RESTORE_FAILED_COPY } from "./ArchivedChatScreen";

const archived: DashboardSession = {
	id: "old-a",
	projectId: "project-1",
	mode: "chat",
	status: "terminated",
	isTerminated: true,
	displayName: "Polish workers",
	harness: "claude-code",
} as DashboardSession;

let renderer: ReactTestRenderer | undefined;
const render = (session: DashboardSession = archived) => {
	act(() => { renderer = create(<ArchivedChatScreen session={session} />); });
	return renderer!;
};
// The stand-ins render as host elements named for what they replace.
const is = (node: ReactTestInstance, name: string) => (node.type as unknown) === name;
const restoreButton = (tree: ReactTestRenderer) => tree.root.findAll((node) => is(node, "Button") && node.props.title === "Restore")[0] as ReactTestInstance | undefined;
const texts = (tree: ReactTestRenderer) => tree.root.findAllByType("Text" as never).map((node) => node.props.children);

// It answers, but turned the phone away.
const liveMac = { hostId: "mac", name: "Studio", connection: "open", loading: false, error: null, errorStatus: null, lastSyncAt: 0 };
const unreachableMac = { ...liveMac, connection: "closed", error: "rejected the password", errorStatus: 401 };

beforeEach(() => {
	fixtures.app.hostStates = [liveMac];
	fixtures.app.connection = "open";
	fixtures.app.restore.mockReset().mockResolvedValue(undefined);
	fixtures.conversationCalls.length = 0;
	fixtures.navigation.setOptions.mockClear();
});
afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
});

describe("ArchivedChatScreen", () => {
	it("shows the history read-only: no composer, nothing that answers, rolls back, forks or edits", () => {
		const tree = render();
		expect(fixtures.conversationCalls.every((call) => call.sessionId === "old-a")).toBe(true);
		const timeline = tree.root.findByType("ChatTimeline" as never);
		expect(timeline.props.onLoadOlder).toBe(fixtures.conversation.loadOlder);
		expect(timeline.props).toMatchObject({ approvalPending: true, inputPending: true });
		expect(timeline.props.onRollback).toBeUndefined();
		expect(timeline.props.onFork).toBeUndefined();
		expect(timeline.props.onEditMessage).toBeUndefined();
		expect(tree.root.findAll((node) => is(node, "ChatComposer") || is(node, "TextInput"))).toHaveLength(0);
		expect(texts(tree)).toContain("Archived");
	});

	it("restores on the session's machine, once at a time", async () => {
		let finish!: () => void;
		fixtures.app.restore.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
		const tree = render();
		act(() => restoreButton(tree)!.props.onPress());
		act(() => restoreButton(tree)!.props.onPress());
		expect(fixtures.app.restore).toHaveBeenCalledTimes(1);
		expect(fixtures.app.restore).toHaveBeenCalledWith("old-a", "mac");
		expect(restoreButton(tree)!.props.loading).toBe(true);
		await act(async () => { finish(); await Promise.resolve(); });
		expect(restoreButton(tree)!.props.loading).toBe(false);
	});

	it("keeps a failed restore here with its reason, and Restore usable again", async () => {
		fixtures.app.restore.mockRejectedValue(new Error("Lab: restore failed on purpose."));
		const tree = render();
		await act(async () => { restoreButton(tree)!.props.onPress(); await Promise.resolve(); });
		const alert = tree.root.findAll((node) => is(node, "Text") && node.props.accessibilityRole === "alert");
		expect(alert).toHaveLength(1);
		expect(alert[0].props.children).not.toBe("");
		expect(restoreButton(tree)!.props).toMatchObject({ loading: false, disabled: false });
	});

	it("falls back to the board's copy for a restore that failed without a reason", async () => {
		fixtures.app.restore.mockRejectedValue(new Error(""));
		const tree = render();
		await act(async () => { restoreButton(tree)!.props.onPress(); await Promise.resolve(); });
		expect(texts(tree)).toContain(RESTORE_FAILED_COPY);
	});

	// A machine that is down can't restore: the bar says so once, with Retry in Restore's place.
	it("offers Retry in place of Restore while the machine can't be reached", () => {
		fixtures.app.hostStates = [unreachableMac];
		const tree = render();
		expect(restoreButton(tree)).toBeUndefined();
		expect(texts(tree)).toContain("Can't reach Studio");
		expect(texts(tree)).not.toContain("Archived");
	});

	it("offers no Restore for a session the daemon cannot restore", () => {
		const tree = render({ ...archived, workspacePublished: false, needsResume: false } as DashboardSession);
		expect(restoreButton(tree)).toBeUndefined();
		expect(texts(tree)).toContain("Archived");
	});

	it("keeps Restore while the conversation is still loading", () => {
		const shown = fixtures.conversation.snapshot;
		fixtures.conversation.snapshot = undefined;
		fixtures.conversation.loading = true;
		try {
			const tree = render();
			expect(tree.root.findAllByType("ChatTimeline" as never)).toHaveLength(0);
			expect(restoreButton(tree)).toBeDefined();
		} finally {
			fixtures.conversation.snapshot = shown;
			fixtures.conversation.loading = false;
		}
	});

	// With no saved history the conversation stays "loading" until a machine
	// answers, so an archived row opened offline spun for good.
	it("says the machine is offline, not loading, when it opens offline with no saved history", () => {
		const shown = fixtures.conversation.snapshot;
		Object.assign(fixtures.conversation, { snapshot: undefined, loading: true });
		Object.assign(fixtures.app, { connection: "closed", unreachable: true, linkHealth: "unreachable", hostStates: [unreachableMac] });
		try {
			const tree = render();
			const states = tree.root.findAllByType("EmptyState" as never).map((node) => node.props.title);
			expect(states).toEqual(["This machine is offline"]);
			expect(restoreButton(tree)!.props.disabled).toBe(true);
		} finally {
			Object.assign(fixtures.conversation, { snapshot: shown, loading: false });
			Object.assign(fixtures.app, { connection: "open", unreachable: false, linkHealth: "ok" });
		}
	});

	// The machine can answer the board and still fail this conversation.
	it("shows a refresh that failed over saved history, with Retry, and keeps the history", async () => {
		fixtures.conversation.error = "Request failed (500)";
		const request = Promise.withResolvers<void>();
		fixtures.conversation.refresh.mockClear().mockReturnValueOnce(request.promise);
		try {
			const tree = render();
			expect(tree.root.findAllByType("ChatTimeline" as never)).toHaveLength(1);
			const banner = tree.root.findByType("InlineBanner" as never);
			expect(banner.props).toMatchObject({ title: "Couldn't refresh the conversation", body: "Request failed (500)", action: "Retry" });
			act(() => { banner.props.onPress(); });
			expect(fixtures.conversation.refresh).toHaveBeenCalledTimes(1);
			expect(banner.props.progress).toBe("Refreshing conversation…");
			expect(banner.props.onPress).toBeUndefined();
			expect(tree.root.findAllByType("ChatTimeline" as never)).toHaveLength(1);
			await act(async () => { request.resolve(); });
			expect(banner.props.action).toBe("Retry");
			act(() => banner.props.onDismiss());
			expect(tree.root.findAllByType("InlineBanner" as never)).toHaveLength(0);
		} finally {
			fixtures.conversation.error = undefined;
		}
	});
});
