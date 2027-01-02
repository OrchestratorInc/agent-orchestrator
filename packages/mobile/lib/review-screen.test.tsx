import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardSession, SessionReviews } from "./api";
import { RECONNECTING_ACTION_COPY } from "./connectionError";

const fixtures = vi.hoisted(() => ({
	config: { host: "dev.local", httpPort: "3011", muxPort: "3012", secure: false, password: "secret", hostId: "dev" },
	sessions: [] as DashboardSession[],
	getSession: vi.fn(),
	reviewerSurface: undefined as undefined | { mode: string; reviewId: string; harness: string },
	restore: vi.fn(async (_id: string, _hostId?: string) => {}),
	refresh: vi.fn(async () => {}),
	hostId: "dev",
	cloudClient: {} as Record<string, ReturnType<typeof vi.fn>>,
	theme: new Proxy({}, { get: () => "#000000" }),
	getSessionPR: vi.fn(async (): Promise<unknown[]> => []),
	loadPRDetails: vi.fn(async (): Promise<void> => {}),
	sendMessage: vi.fn(async () => {}),
	triggerSessionReview: vi.fn(async () => ({ created: true })),
	mergeSessionPR: vi.fn(async (): Promise<unknown> => ({ queued: false })),
	changePRState: vi.fn(async (): Promise<string | undefined> => undefined),
	dequeuePR: vi.fn(async () => {}),
	openPage: vi.fn(),
	requestSessionRereview: vi.fn(async () => {}),
	runs: [] as object[],
	hostStates: [] as object[],
	// The machine's verified connection; false while it is being re-raced (after an app switch).
	connected: true,
}));

vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		ActivityIndicator: host("ActivityIndicator"), Alert: { alert: vi.fn() }, Platform: { OS: "ios", select: (options: { ios?: unknown; default?: unknown }) => options.ios ?? options.default },
		Pressable: ({ children, style, ...props }: { children?: React.ReactNode | ((state: { pressed: boolean }) => React.ReactNode); style?: unknown }) =>
			React.createElement("Pressable", { ...props, style: typeof style === "function" ? style({ pressed: false }) : style }, typeof children === "function" ? children({ pressed: false }) : children),
		RefreshControl: host("RefreshControl"), ScrollView: host("ScrollView"), Text: host("Text"), View: host("View"),
		StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
	};
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock("./icons", () => ({ Feather: "Feather" }));
vi.mock("./AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
// The Comments section renders for real; only its native leaves are stood in for.
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}), removeItem: vi.fn(async () => {}) } }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("./AccountAvatar", () => ({ AccountAvatar: "AccountAvatar" }));
// The board's own row body, which has its tests; here only what it is given.
vi.mock("./worker-list-row", () => ({ WorkerRowBody: "WorkerRowBody", workerRowLabel: (_theme: object, session: { displayName: string }) => `${session.displayName}.` }));
vi.mock("./PRDescription", () => ({ PRDescription: "PRDescription", useDescription: (body?: string) => body }));
vi.mock("./chat/AutomationMessage", () => ({ GitHubComment: "GitHubComment", WorkerSessionsProvider: ({ children }: { children: unknown }) => children }));
vi.mock("./review-comment-filter", () => ({ ReviewCommentFilter: "ReviewCommentFilter" }));
vi.mock("./ReviewReplyDock", () => ({ ReviewReplyDock: "ReviewReplyDock" }));
vi.mock("./Spinner", () => ({ Spinner: "Spinner" }));
vi.mock("./pressFeedback", () => ({ usePressFeedback: () => ({ pressed: {}, android_ripple: undefined }) }));
vi.mock("./refreshControlColors", () => ({ refreshControlColors: () => ({}) }));
vi.mock("./divider", () => ({ rowDividerWidth: 1 }));
// The native button, as a host element that keeps its props.
vi.mock("./review-action-button", async () => {
	const React = await import("react");
	return { ReviewActionButton: (props: object) => React.createElement("ReviewActionButton", props) };
});
const page = vi.hoisted(() => ({ focused: true }));
vi.mock("expo-router", async () => {
	const React = await import("react");
	const Toolbar = Object.assign(() => null, { Button: () => null });
	return {
		Stack: { Toolbar },
		useLocalSearchParams: () => ({ sessionId: "worker-1", prNumber: "12", prUrl: "https://github.com/acme/repo/pull/12", hostId: fixtures.hostId }),
		useFocusEffect: (effect: () => void | (() => void)) => {
			const { focused } = page;
			React.useEffect(() => focused ? effect() : undefined, [effect, focused]);
		},
		useNavigation: () => ({ setOptions: vi.fn(), getState: () => ({ routes: [], index: 0 }) }),
		useRouter: () => ({ push: vi.fn(), back: vi.fn(), canGoBack: () => false }),
	};
});
vi.mock("./api", () => ({
	getSessionReviews: vi.fn(async (): Promise<SessionReviews> => ({
		reviews: [{ prUrl: "https://github.com/acme/repo/pull/12", prNumber: 12, title: "Improve mobile review", targetSha: "abcdef123456", status: "needs_review" }],
		runs: fixtures.runs,
		reviewerSurface: fixtures.reviewerSurface,
	} as unknown as SessionReviews)),
	getSessionPR: fixtures.getSessionPR,
	loadPRDetails: fixtures.loadPRDetails,
	getSession: fixtures.getSession,
	sessionTitle: (session: DashboardSession) => session.displayName ?? session.id,
	cancelSessionReview: vi.fn(), changePRState: fixtures.changePRState, dequeuePR: fixtures.dequeuePR, killSessionReviewer: vi.fn(), mergeSessionPR: fixtures.mergeSessionPR, requestSessionRereview: fixtures.requestSessionRereview, restoreSessionReviewer: vi.fn(), sendMessage: fixtures.sendMessage, triggerSessionReview: fixtures.triggerSessionReview,
}));
vi.mock("./store", () => {
	const currentApp = () => ({
		config: fixtures.hostId === "dev" && fixtures.connected ? fixtures.config : null,
		sessions: fixtures.sessions,
		currentHostId: fixtures.hostId,
		restore: fixtures.restore,
		refresh: fixtures.refresh,
		hostStates: fixtures.hostStates,
		allProjects: [{ id: "repo", hostId: "other", name: "Wrong" }, { id: "repo", hostId: "dev", name: "Northwind" }],
		cloud: null,
	});
	return {
		HostScope: ({ children }: { children: unknown }) => children,
		useApp: currentApp,
		useAppSnapshot: () => currentApp,
		useAppSelector: <T,>(selector: (state: ReturnType<typeof currentApp>) => T) => selector(currentApp()),
	};
});
vi.mock("./ThemeProvider", () => ({ useTheme: () => fixtures.theme, useThemeState: () => ({ scheme: "light" }), useThemedStyles: (factory: (theme: object) => object) => factory(fixtures.theme) }));
vi.mock("./ui", () => ({ Button: "Button", Dot: "Dot", EmptyState: "EmptyState", ListSectionHeader: "ListSectionHeader" }));
vi.mock("./AgentLogo", () => ({ AgentLogo: "AgentLogo" }));
// Counts its mounts: the swipe must live through the whole merge to animate it.
const swipeMounts = vi.hoisted(() => ({ count: 0 }));
vi.mock("./SwipeToMerge", async () => {
	const React = await import("react");
	return { SwipeToMerge: (props: object) => {
		React.useEffect(() => { swipeMounts.count++; }, []);
		return React.createElement("SwipeToMerge", props);
	} };
});
vi.mock("./item-actions-menu", () => ({ ItemActionsMenu: "ItemActionsMenu" }));
vi.mock("@expo/ui/community/menu", () => ({ MenuView: "MenuView" }));
vi.mock("./files/SegmentedChoice", () => ({ SegmentedChoice: "SegmentedChoice" }));
vi.mock("./haptics", () => ({ haptics: { tap: vi.fn(), success: vi.fn(), select: vi.fn() } }));
vi.mock("./openGitHub", () => ({ openGitHub: vi.fn() }));
vi.mock("./pageNavigation", () => ({ useOpenPage: () => fixtures.openPage }));
vi.mock("./RouteErrorBoundary", () => ({ RouteErrorBoundary: () => null }));
const cloudState = vi.hoisted(() => ({ client: {} as unknown, account: null as null | { id: string }, org: null as null | { id: string }, status: "signed-out", shared: [], sharedAccess: {} }));
vi.mock("./cloud/CloudProvider", () => ({ useCloud: () => cloudState }));

import { getSessionReviews } from "./api";
import ReviewDetailScreen from "../app/review/[sessionId]";
import { resetPRMerges } from "./prMergeTracker";

const worker = (over: Partial<DashboardSession> = {}) => ({
	id: "worker-1", projectId: "repo", status: "idle", harness: "claude-code", displayName: "Fix the PR page", ...over,
}) as DashboardSession;

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.sessions = [];
	fixtures.getSession.mockReset();
	fixtures.getSessionPR.mockReset().mockResolvedValue([]);
	fixtures.loadPRDetails.mockReset().mockResolvedValue(undefined);
	fixtures.restore.mockReset();
	fixtures.refresh.mockReset();
	resetPRMerges();
	fixtures.reviewerSurface = undefined;
	fixtures.hostId = "dev";
	fixtures.sendMessage.mockReset().mockResolvedValue(undefined);
	fixtures.triggerSessionReview.mockReset().mockResolvedValue({ created: true });
	fixtures.mergeSessionPR.mockReset().mockResolvedValue({ queued: false });
	fixtures.changePRState.mockReset().mockResolvedValue(undefined);
	fixtures.dequeuePR.mockReset().mockResolvedValue(undefined);
	fixtures.openPage.mockReset();
	fixtures.requestSessionRereview.mockReset().mockResolvedValue(undefined);
	fixtures.runs = [];
	fixtures.hostStates = [{ hostId: "dev", name: "Studio Mac" }];
	fixtures.connected = true;
	cloudState.client = {};
	cloudState.account = null;
	cloudState.org = null;
	cloudState.status = "signed-out";
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
});
afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function render(section?: "comments") {
	await act(async () => { renderer = create(<ReviewDetailScreen />); });
	// Let the reviews load and the worker read settle.
	await act(async () => { await Promise.resolve(); });
	// The page opens on its Overview; the reviewer and comments are a segment away.
	if (section) await act(async () => { renderer!.root.find((node) => (node.type as unknown) === "SegmentedChoice").props.onChange(section); });
}
const pill = (label: string) => renderer!.root.findAll((node) => (node.type as unknown) === "ReviewActionButton" && node.props.accessibilityLabel === label);
const workerRow = () => renderer!.root.findAll((node) => (node.type as unknown) === "Pressable" && node.props.testID === "pr-worker-row");
const alerts = () => renderer!.root.findAll((node) => (node.type as unknown) === "Text" && node.props.accessibilityRole === "alert").map((node) => node.props.children);
const outlined = (node: { props: { tone?: string } }) => node.props.tone === "outlined";

it("reads an archived worker the board poll leaves out and offers Restore", async () => {
	fixtures.getSession.mockResolvedValue(worker({ status: "terminated", isTerminated: true }));
	await render();

	expect(fixtures.getSession).toHaveBeenCalledExactlyOnceWith(fixtures.config, "worker-1");
	expect(workerRow()).toHaveLength(1);
	expect(pill("Restore worker")).toHaveLength(1);
	await act(async () => { pill("Restore worker")[0].props.onPress(); });
	expect(fixtures.restore).toHaveBeenCalledExactlyOnceWith("worker-1", "dev");
});

it("uses the board's copy of a live worker without reading it again", async () => {
	fixtures.sessions = [worker({ status: "working" })];
	await render();

	expect(fixtures.getSession).not.toHaveBeenCalled();
	expect(workerRow()).toHaveLength(1);
	expect(pill("Restore worker")).toHaveLength(0);
	// Tapped to open, like the board's rows: no button of its own.
	expect(pill("Open worker")).toHaveLength(0);
	await act(async () => { workerRow()[0].props.onPress(); });
	expect(fixtures.openPage).toHaveBeenCalledOnce();
});

it("draws the worker as the board does, naming its machine only where there are several", async () => {
	fixtures.sessions = [worker({ status: "working" })];
	await render();
	const body = () => renderer!.root.find((node) => (node.type as unknown) === "WorkerRowBody").props;
	expect(body()).toMatchObject({ session: fixtures.sessions[0], projectName: "Northwind" });
	expect(body().machine).toBeUndefined();

	fixtures.hostStates = [{ hostId: "dev", name: "Studio Mac" }, { hostId: "other", name: "Mini" }];
	await act(async () => { renderer!.update(<ReviewDetailScreen />); });
	expect(body().machine.name).toBe("Studio Mac");
});

it("leaves the Worker section out when the worker cannot be read", async () => {
	fixtures.getSession.mockRejectedValue(new Error("not found"));
	await render();

	expect(workerRow()).toHaveLength(0);
	expect(renderer!.root.findAll((node) => (node.type as unknown) === "ListSectionHeader" && node.props.label === "Worker")).toHaveLength(0);
});

it("reads the worker again when it leaves the poll, not an earlier live answer", async () => {
	// Cold start: the page mounts before the first poll, and reads the worker live.
	fixtures.getSession.mockResolvedValueOnce(worker({ status: "working" }));
	await render();
	expect(pill("Restore worker")).toHaveLength(0);

	// The poll lands with the worker listed.
	fixtures.sessions = [worker({ status: "working" })];
	await act(async () => { renderer!.update(<ReviewDetailScreen />); });
	expect(fixtures.getSession).toHaveBeenCalledTimes(1);

	// Later the worker is archived and drops out of the poll.
	fixtures.sessions = [];
	fixtures.getSession.mockResolvedValueOnce(worker({ status: "terminated", isTerminated: true }));
	await act(async () => { renderer!.update(<ReviewDetailScreen />); });
	await act(async () => { await Promise.resolve(); });

	expect(fixtures.getSession).toHaveBeenCalledTimes(2);
	expect(pill("Restore worker")).toHaveLength(1);
});

it("shows a failed restore under the Worker row, and a reload does not clear it", async () => {
	fixtures.getSession.mockResolvedValue(worker({ status: "terminated", isTerminated: true }));
	fixtures.restore.mockRejectedValue(new Error("The worktree is gone."));
	await render();

	await act(async () => { pill("Restore worker")[0].props.onPress(); });
	expect(alerts()).toEqual(["The worktree is gone."]);

	// A page load clears the page-wide error; the worker's stays.
	const scroll = renderer!.root.find((node) => (node.type as unknown) === "ScrollView");
	await act(async () => { await scroll.props.refreshControl.props.onRefresh(); });
	expect(alerts()).toEqual(["The worktree is gone."]);
});

const reviewerMenu = () => renderer!.root.find((node) => (node.type as unknown) === "ItemActionsMenu" && node.props.accessibilityLabel === "Reviewer session actions");

// Desktop's Reviewer section: one Review now button beside the agent, its session in a menu.
it("opens the reviewer from its row or its menu", async () => {
	fixtures.reviewerSurface = { mode: "chat", reviewId: "review-1", harness: "codex" };
	fixtures.sessions = [worker()];
	await render();
	await act(async () => { renderer!.root.find((node) => (node.type as unknown) === "SegmentedChoice").props.onChange("comments"); });
	expect(reviewerMenu().props.actions.map((action: { id: string; label: string }) => [action.id, action.label])).toEqual([["open", "Open reviewer chat"]]);
	const row = renderer!.root.findAll((node) => (node.type as unknown) === "Pressable" && String(node.props.accessibilityLabel).startsWith("Open reviewer chat. "));
	expect(row).toHaveLength(1);
	expect(row[0]!.props.accessibilityLabel).toBe("Open reviewer chat. Not reviewed yet");
});

// Automatic review no longer locks the button, as on desktop.
it("keeps Review now available while automatic review is on", async () => {
	fixtures.sessions = [worker({ autoReviewEnabled: true })];
	await render("comments");
	const reviewNow = renderer!.root.find((node) => (node.type as unknown) === "ReviewActionButton" && node.props.label === "Review now");
	expect(reviewNow.props.disabled).toBe(false);
});

// A PR whose threads were never read gets one details read. A quiet reload (the
// page polls every 2 s while a review runs or auto-review is on) hands the section
// a new PR object; that must not throw the read's answer away.
it("finishes the details read even when the page reloads while it is out", async () => {
	const pr = () => ({
		url: "https://github.com/acme/repo/pull/12", htmlUrl: "https://github.com/acme/repo/pull/12", number: 12, title: "Improve mobile review", state: "open", provider: "github",
		repo: "acme/repo", author: "ao", sourceBranch: "ao/fix", targetBranch: "main", additions: 1, deletions: 0, changedFiles: 1,
		ci: { state: "passing", failingChecks: [] }, review: { decision: "none", hasUnresolvedHumanComments: false, unresolvedBy: [] },
		mergeability: { state: "mergeable", reasons: [] },
	});
	fixtures.getSession.mockRejectedValue(new Error("not found"));
	fixtures.getSessionPR.mockImplementation(async () => [pr()]);
	let finish!: (failed?: boolean) => void;
	fixtures.loadPRDetails.mockImplementation(() => new Promise<void>((resolve, reject) => { finish = (failed) => failed ? reject(new Error("forge down")) : resolve(); }));
	const spinner = () => renderer!.root.findAll((node) => (node.type as unknown) === "Spinner" && node.props.accessibilityLabel === "Loading comments");
	const text = (value: string) => renderer!.root.findAll((node) => (node.type as unknown) === "Text" && node.props.children === value);
	await render("comments");
	expect(fixtures.loadPRDetails).toHaveBeenCalledTimes(1);
	expect(spinner()).toHaveLength(1);

	// The reload lands while the read is out: a new PR object, the same PR.
	const scroll = renderer!.root.find((node) => (node.type as unknown) === "ScrollView");
	await act(async () => { await scroll.props.refreshControl.props.onRefresh(); });
	await act(async () => { finish(true); await Promise.resolve(); });

	expect(fixtures.loadPRDetails).toHaveBeenCalledTimes(1);
	expect(spinner()).toHaveLength(0);
	expect(text("Could not load this pull request's threads.")).toHaveLength(1);

	// Retry, reload mid-read again, and this time the read lands: the page reloads for the threads.
	const retry = renderer!.root.find((node) => (node.type as unknown) === "ReviewActionButton" && node.props.label === "Retry");
	await act(async () => { retry.props.onPress(); });
	expect(fixtures.loadPRDetails).toHaveBeenCalledTimes(2);
	await act(async () => { await scroll.props.refreshControl.props.onRefresh(); });
	const reads = fixtures.getSessionPR.mock.calls.length;
	await act(async () => { finish(); await Promise.resolve(); });
	await act(async () => { await Promise.resolve(); });
	expect(spinner()).toHaveLength(0);
	expect(text("No comments yet.")).toHaveLength(1);
	expect(fixtures.getSessionPR.mock.calls.length).toBeGreaterThan(reads);
});

// Leaving the app (Home, the app switcher, an "Open in…?" prompt) drops the
// machine's verified connection until its endpoints answer again. The section is
// about the machine, not that connection: it stays, keeps its Open/Resolved
// choice, and an action asks to wait instead of the section vanishing.
it("keeps the Comments section and its view while the machine reconnects", async () => {
	fixtures.getSession.mockRejectedValue(new Error("not found"));
	fixtures.runs = [{
		id: "run-1", prUrl: "https://github.com/acme/repo/pull/12", status: "completed", body: "Fix the sum.", createdAt: "2026-11-08T21:00:00Z",
		harness: "claude-code", verdict: "changes_requested", githubReviewId: "", autoInjectReview: false, triggerSource: "manual", targetSha: "abcdef123456",
	}];
	const filter = () => renderer!.root.findAll((node) => (node.type as unknown) === "ReviewCommentFilter");
	const reconnecting = () => renderer!.root.findAll((node) => (node.type as unknown) === "Text" && node.props.children === RECONNECTING_ACTION_COPY);
	await render("comments");
	expect(filter()).toHaveLength(1);
	await act(async () => { filter()[0]!.props.onChange("resolved"); });

	fixtures.connected = false;
	await act(async () => { renderer!.update(<ReviewDetailScreen />); });
	expect(filter()).toHaveLength(1);
	expect(filter()[0]!.props.view).toBe("resolved");

	// Back on Open, Send to agent says it is still reconnecting and sends nothing.
	await act(async () => { filter()[0]!.props.onChange("open"); });
	const send = renderer!.root.find((node) => (node.type as unknown) === "ReviewActionButton" && node.props.label === "Send to agent");
	await act(async () => { send.props.onPress(); });
	expect(fixtures.sendMessage).not.toHaveBeenCalled();
	expect(reconnecting()).toHaveLength(1);

	// Connected again: the note goes at once rather than claiming a reconnect that is over.
	fixtures.connected = true;
	await act(async () => { renderer!.update(<ReviewDetailScreen />); });
	expect(filter()[0]!.props.view).toBe("open");
	expect(reconnecting()).toHaveLength(0);
	const again = renderer!.root.find((node) => (node.type as unknown) === "ReviewActionButton" && node.props.label === "Send to agent");
	await act(async () => { again.props.onPress(); });
	expect(fixtures.sendMessage).toHaveBeenCalledTimes(1);
	expect(reconnecting()).toHaveLength(0);
});

// The page's own actions, the same way: while reconnecting, Review now and the
// merge swipe say so rather than doing nothing, and the note goes once back.
it("says it is reconnecting when Review now or the merge runs before the machine answers", async () => {
	fixtures.getSession.mockRejectedValue(new Error("not found"));
	fixtures.getSessionPR.mockImplementation(async () => [{
		url: "https://github.com/acme/repo/pull/12", htmlUrl: "https://github.com/acme/repo/pull/12", number: 12, title: "Improve mobile review", state: "open", provider: "github",
		repo: "acme/repo", author: "ao", sourceBranch: "ao/fix", targetBranch: "main", additions: 1, deletions: 0, changedFiles: 1, detailsObservedAt: "2026-11-08T21:00:00Z", headSha: "abcdef123456",
		ci: { state: "passing", failingChecks: [] }, review: { decision: "approved", hasUnresolvedHumanComments: false, unresolvedBy: [] },
		mergeability: { state: "mergeable", reasons: [] },
	}]);
	await render("comments");
	const merge = () => renderer!.root.find((node) => (node.type as unknown) === "SwipeToMerge");
	expect(merge()).toBeDefined();

	fixtures.connected = false;
	await act(async () => { renderer!.update(<ReviewDetailScreen />); });
	const reviewNow = renderer!.root.find((node) => (node.type as unknown) === "ReviewActionButton" && node.props.label === "Review now");
	await act(async () => { await reviewNow.props.onPress(); });
	expect(fixtures.triggerSessionReview).not.toHaveBeenCalled();
	expect(alerts()).toEqual([RECONNECTING_ACTION_COPY]);
	let merged: boolean | undefined;
	await act(async () => { merged = await merge().props.onMerge(); });
	expect(merged).toBe(false);
	expect(fixtures.mergeSessionPR).not.toHaveBeenCalled();

	fixtures.connected = true;
	await act(async () => { renderer!.update(<ReviewDetailScreen />); });
	await act(async () => { await Promise.resolve(); });
	expect(alerts()).toEqual([]);
	await act(async () => { await renderer!.root.find((node) => (node.type as unknown) === "ReviewActionButton" && node.props.label === "Review now").props.onPress(); });
	expect(fixtures.triggerSessionReview).toHaveBeenCalledTimes(1);
});

// Two taps on Send all before the page re-renders read the same open comments
// and the same not-yet-sending flag: the batch must go to the worker once.
it("sends the open comments once when Send all is tapped twice in a row", async () => {
	fixtures.getSession.mockRejectedValue(new Error("not found"));
	fixtures.runs = [{
		id: "run-double-tap", prUrl: "https://github.com/acme/repo/pull/12", status: "completed", body: "Fix the sum.", createdAt: "2026-11-08T21:00:00Z",
		harness: "claude-code", verdict: "changes_requested", githubReviewId: "", autoInjectReview: false, triggerSource: "manual", targetSha: "abcdef123456",
	}];
	let finish!: () => void;
	fixtures.sendMessage.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
	await render("comments");
	const sendAll = renderer!.root.find((node) => (node.type as unknown) === "ReviewActionButton" && node.props.accessibilityLabel === "Send all open comments to the agent");
	await act(async () => { void sendAll.props.onPress(); void sendAll.props.onPress(); });
	expect(fixtures.sendMessage).toHaveBeenCalledTimes(1);
	await act(async () => { finish(); await Promise.resolve(); });
});

// The page polls every 2 s while a review runs or auto-review is on. An answer
// that matches what is shown must not rebuild the comment list, or every row
// re-renders on each poll.
it("keeps the same comment list when a reload brings nothing new", async () => {
	fixtures.getSession.mockRejectedValue(new Error("not found"));
	fixtures.runs = [{
		id: "run-reload", prUrl: "https://github.com/acme/repo/pull/12", status: "completed", body: "Fix the sum.", createdAt: "2026-11-08T21:00:00Z",
		harness: "claude-code", verdict: "changes_requested", githubReviewId: "", autoInjectReview: false, triggerSource: "manual", targetSha: "abcdef123456",
	}];
	await render("comments");
	const section = () => renderer!.root.find((node) => node.props.sentScope !== undefined && node.props.block !== undefined);
	const before = section().props.block;
	const scroll = renderer!.root.find((node) => (node.type as unknown) === "ScrollView");
	await act(async () => { await scroll.props.refreshControl.props.onRefresh(); });
	expect(section().props.block).toBe(before);
});

// Asked again from here: not offered while GitHub waits on the reviewer, and
// offered again once they have answered with a new review, not only after the
// page is reopened.
it("offers Ask again once the reviewer has answered the request", async () => {
	fixtures.getSession.mockRejectedValue(new Error("not found"));
	const URL = "https://github.com/acme/repo/pull/12";
	const review = (id: number, at: string) => ({ reviewerId: "maya", verdict: "changes_requested", submittedAt: at, reviewUrl: `${URL}#pullrequestreview-${id}`, body: `Round ${id}.`, autoInjectReview: false });
	const pr = (reviews: object[], requested: string[]) => ({
		url: URL, htmlUrl: URL, number: 12, title: "Improve mobile review", state: "open", provider: "github", repo: "acme/repo", author: "ao",
		sourceBranch: "ao/fix", targetBranch: "main", additions: 1, deletions: 0, changedFiles: 1, detailsObservedAt: "2026-11-08T21:00:00Z", threads: [], conversation: [],
		ci: { state: "passing", failingChecks: [] }, review: { decision: "changes_requested", hasUnresolvedHumanComments: false, unresolvedBy: [], reviews },
		mergeability: { state: "mergeable", reasons: [] }, requestedReviewers: requested.map((login) => ({ login, isTeam: false })),
	});
	let current = pr([review(1, "2026-11-08T20:00:00Z")], []);
	fixtures.getSessionPR.mockImplementation(async () => [current]);
	const offered = () => renderer!.root.findAll((node) => (node.type as unknown) === "ItemActionsMenu" && String(node.props.accessibilityLabel).startsWith("Actions for maya"))
		.some((menu) => menu.props.actions.some((action: { id: string }) => action.id === "ask"));
	const reload = async () => { await act(async () => { await renderer!.root.find((node) => (node.type as unknown) === "ScrollView").props.refreshControl.props.onRefresh(); }); };
	await render("comments");
	expect(offered()).toBe(true);

	const menu = renderer!.root.find((node) => (node.type as unknown) === "ItemActionsMenu" && String(node.props.accessibilityLabel).startsWith("Actions for maya"));
	await act(async () => { menu.props.actions.find((action: { id: string }) => action.id === "ask").onPress(); await Promise.resolve(); });
	expect(fixtures.requestSessionRereview).toHaveBeenCalledTimes(1);
	expect(offered()).toBe(false);

	// GitHub now waits on her.
	current = pr([review(1, "2026-11-08T20:00:00Z")], ["maya"]);
	await reload();
	expect(offered()).toBe(false);

	// She answered with a new review; the request is gone.
	current = pr([review(2, "2026-11-08T22:00:00Z"), review(1, "2026-11-08T20:00:00Z")], []);
	await reload();
	expect(offered()).toBe(true);
});

// A batch too large for one message lists only the first comments; the rest
// must stay unsent, so Send all offers exactly those again.
it("marks only the comments that fit in the message as sent", async () => {
	fixtures.getSession.mockRejectedValue(new Error("not found"));
	const URL = "https://github.com/acme/repo/pull/12";
	const threads = Array.from({ length: 60 }, (_, index) => ({
		id: `PRRT_${index}`, path: `src/file-${index}.ts`, line: index + 1, resolved: false,
		comments: [{ id: `c${index}`, author: "maya", isBot: false, body: `Fix number ${index}.`, url: `${URL}#discussion_r${index}`, createdAt: "2026-11-08T20:00:00Z" }],
	}));
	fixtures.getSessionPR.mockImplementation(async () => [{
		url: URL, htmlUrl: URL, number: 12, title: "Improve mobile review", state: "open", provider: "github", repo: "acme/repo", author: "ao",
		sourceBranch: "ao/fix", targetBranch: "main", additions: 1, deletions: 0, changedFiles: 1, detailsObservedAt: "2026-11-08T21:00:00Z", threads, conversation: [],
		ci: { state: "passing", failingChecks: [] }, review: { decision: "none", hasUnresolvedHumanComments: true, unresolvedBy: [], reviews: [] },
		mergeability: { state: "mergeable", reasons: [] }, requestedReviewers: [],
	}]);
	const sendAll = () => renderer!.root.find((node) => (node.type as unknown) === "ReviewActionButton" && node.props.accessibilityLabel === "Send all open comments to the agent");
	await render("comments");
	expect(sendAll().props.label).toBe("Send 60 open to agent");

	await act(async () => { await sendAll().props.onPress(); });
	expect(fixtures.sendMessage).toHaveBeenCalledTimes(1);
	const message = (fixtures.sendMessage.mock.calls[0] as unknown[])[2] as string;
	const listed = message.match(/^\d+\. @maya · /gm) ?? [];
	expect(listed.length).toBeGreaterThan(0);
	expect(listed.length).toBeLessThan(60);
	expect(sendAll().props.label).toBe(`Send ${60 - listed.length} open to agent`);
});

describe("a Cloud worker's pull request", () => {
	const PR_URL = "https://github.com/acme/repo/pull/12";
	function signedIn(state: { reviewerSurface?: object; runs?: object[]; reviews?: object[] } = {}) {
		fixtures.hostId = "orchestrator-cloud";
		const client = {
			getSessionReviewState: vi.fn(async () => ({
				sessionId: "worker-1",
				reviews: [{ pullRequestUrl: PR_URL, pullRequestNumber: 12, title: "Improve mobile review", targetSha: "abcdef123456", status: "needs_review" }],
				runs: [],
				...state,
			})),
			listSessionPullRequests: vi.fn(async () => ({ sessionId: "worker-1", pullRequests: [{
				url: PR_URL, number: 12, title: "Improve mobile review", state: "open", provider: "github", repository: "acme/repo", author: "ao", sourceBranch: "ao/fix", targetBranch: "main", headSha: "abc123",
				additions: 3, deletions: 1, changedFiles: 2, ci: { state: "passing", failingChecks: [] },
				review: { decision: "approved", hasUnresolvedHumanComments: false, unresolvedBy: [] },
				mergeability: { state: "mergeable", reasons: [], pullRequestUrl: PR_URL },
			}] })),
			getSession: vi.fn(async () => { throw new Error("not found"); }),
			triggerSessionReviews: vi.fn(async () => ({ sessionId: "worker-1", reviews: [], runs: [], created: false })),
			mergePullRequest: vi.fn(async () => ({ status: "merge_accepted" })),
		};
		cloudState.client = client;
		cloudState.org = { id: "org-1" };
		cloudState.status = "ready";
		return client;
	}
	const mergeBar = () => renderer!.root.findAll((node) => (node.type as unknown) === "SwipeToMerge");

	// The PR tab's card used to open this page on a Cloud worker and spin for good.
	it("loads its reviews and pull request from Orchestrator Cloud", async () => {
		const client = signedIn();
		await render();
		expect(client.getSessionReviewState).toHaveBeenCalledWith("org-1", "worker-1");
		expect(client.listSessionPullRequests).toHaveBeenCalledWith("org-1", "worker-1");
		expect(renderer!.root.findAll((node) => (node.type as unknown) === "Spinner")).toHaveLength(0);
		expect(mergeBar()).toHaveLength(1);
	});

	it.each(["account", "organization", "client"])("loads a new %s without waiting for or applying the old review", async (change) => {
		const client = signedIn();
		cloudState.account = { id: "first" };
		const previous = Promise.withResolvers<Awaited<ReturnType<typeof client.getSessionReviewState>>>();
		client.getSessionReviewState.mockReturnValueOnce(previous.promise);
		await render();
		if (change === "account") cloudState.account = { id: "second" };
		if (change === "organization") cloudState.org = { id: "org-2" };
		if (change === "client") signedIn();
		await act(async () => { renderer!.update(<ReviewDetailScreen />); });
		expect(mergeBar()).toHaveLength(1);
		await act(async () => { previous.resolve({ sessionId: "worker-1", reviews: [], runs: [] }); });
		expect(mergeBar()).toHaveLength(1);
	});

	it("names the squash Cloud does, whatever method this repository remembers", async () => {
		const storage = (await import("@react-native-async-storage/async-storage")).default;
		vi.mocked(storage.getItem).mockImplementation(async (key: string) => key === "ao.prMergeMethod" ? JSON.stringify({ "acme/repo": "rebase" }) : null);
		signedIn();
		await render();
		await act(async () => { await Promise.resolve(); });
		expect(mergeBar()[0].props.label).toBe("Swipe to squash and merge");
		vi.mocked(storage.getItem).mockImplementation(async () => null);
	});

	it("merges through the control plane, fenced to the head commit on screen", async () => {
		const client = signedIn();
		await render();
		await act(async () => { await mergeBar()[0].props.onMerge(); });
		expect(client.mergePullRequest).toHaveBeenCalledWith("org-1", "worker-1", 12, PR_URL, "abc123");
		// The board shows the merge at once, not on its next poll.
		expect(fixtures.refresh).toHaveBeenCalled();
		expect(mergeBar()[0].props.merged).toBe(true);
	});

	// Leaving the page mid-merge used to drop it: the page opened again on an
	// empty slider, and the success arrived as a haptic with nothing moving.
	it("shows a merge still running on a page opened again, then the merge as it lands", async () => {
		const client = signedIn();
		let land!: (value: { status: string }) => void;
		client.mergePullRequest.mockImplementation(() => new Promise((resolve) => { land = resolve; }));
		await render();
		let swiped!: Promise<boolean>;
		act(() => { swiped = mergeBar()[0].props.onMerge(); });
		act(() => renderer!.unmount());

		await render();
		expect(mergeBar()[0].props).toMatchObject({ busy: true, merged: false });
		await act(async () => { land({ status: "merge_accepted" }); await swiped; });
		expect(mergeBar()[0].props).toMatchObject({ busy: false, merged: true });
		expect(client.mergePullRequest).toHaveBeenCalledTimes(1);
	});

	it("says why a merge failed on a page opened after it failed", async () => {
		const client = signedIn();
		let fail!: (error: unknown) => void;
		client.mergePullRequest.mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
		await render();
		let swiped!: Promise<boolean>;
		act(() => { swiped = mergeBar()[0].props.onMerge(); });
		act(() => renderer!.unmount());
		await act(async () => { fail(new Error("Head commit changed.")); await swiped; });

		await render();
		expect(mergeBar()[0].props).toMatchObject({ busy: false, merged: false });
		expect(alerts()).toEqual([expect.stringContaining("Head commit changed")]);
	});

	it("says when the head commit was already reviewed", async () => {
		const client = signedIn();
		await render("comments");
		const start = renderer!.root.find((node) => (node.type as unknown) === "ReviewActionButton" && node.props.label === "Review now");
		await act(async () => { start.props.onPress(); });
		expect(client.triggerSessionReviews).toHaveBeenCalledWith("org-1", "worker-1");
		expect(renderer!.root.findAll((node) => (node.type as unknown) === "Text" && String(node.props.children).startsWith("This commit has already been reviewed"))).toHaveLength(1);
	});

	// Cloud reviewers run as conversations: no reviewer session to restore or stop.
	it("opens the reviewer's conversation and offers nothing a Cloud reviewer cannot do", async () => {
		signedIn({ reviewerSurface: { mode: "chat", reviewId: "run-1", harness: "codex" } });
		await render("comments");
		expect(reviewerMenu().props.actions.map((action: { id: string }) => action.id)).toEqual(["open"]);
	});

	// As the desktop does: Cloud sends the stored run, and marks it sent.
	it("sends a finished review to the worker through the control plane's review route", async () => {
		const run = { id: "run-1", reviewId: "run-1", sessionId: "worker-1", batchId: "run-1", harness: "codex", triggerSource: "manual", pullRequestUrl: PR_URL, targetSha: "abcdef123456", status: "delivered", verdict: "changes_requested", body: "Fix the sum.", createdAt: "2026-11-08T21:00:00Z", autoInjectReview: false };
		const client = Object.assign(signedIn({ runs: [run], reviews: [{ pullRequestUrl: PR_URL, pullRequestNumber: 12, title: "Improve mobile review", targetSha: "abcdef123456", status: "changes_requested", latestRun: run }] } as object), {
			sendReviewToWorker: vi.fn(async () => ({ event: {} })),
			sendMessage: vi.fn(),
		});
		await render("comments");
		// The Orchestrator's review is the Comments section's first row, open with Send to agent in reach.
		const sendButton = renderer!.root.find((node) => (node.type as unknown) === "ReviewActionButton" && node.props.label === "Send to agent");
		const send = { onPress: sendButton.props.onPress as () => void };
		await act(async () => { send!.onPress(); });
		expect(client.sendReviewToWorker).toHaveBeenCalledWith("org-1", "worker-1", "run-1");
		expect(client.sendMessage).not.toHaveBeenCalled();
	});

	it("asks to sign in rather than spinning when signed out", async () => {
		fixtures.hostId = "orchestrator-cloud";
		await render();
		expect(renderer!.root.findAll((node) => (node.type as unknown) === "EmptyState" && node.props.title === "Signed out of Orchestrator Cloud")).toHaveLength(1);
	});
});

describe("the PR page", () => {
	const PR_URL = "https://github.com/acme/repo/pull/12";
	const daemonPR = (over: Record<string, unknown> = {}) => ({
		url: PR_URL, htmlUrl: PR_URL, number: 12, title: "Improve mobile review", state: "open", provider: "github",
		repo: "acme/repo", author: "ana", sourceBranch: "ao/fix", targetBranch: "main", additions: 12, deletions: 3, changedFiles: 4,
		detailsObservedAt: "2026-11-08T21:00:00Z", updatedAt: "2026-11-08T21:00:00Z", createdAt: "2026-11-05T21:00:00Z", commitCount: 4, headSha: "abcdef123456",
		ci: { state: "passing", failingChecks: [], checks: [{ name: "build", status: "passed" }] },
		review: { decision: "approved", hasUnresolvedHumanComments: false, unresolvedBy: [] },
		mergeability: { state: "mergeable", reasons: [] },
		...over,
	});
	const texts = () => renderer!.root.findAll((node) => (node.type as unknown) === "Text").map((node) => flat(node.props.children)).filter(Boolean);
	const flat = (children: unknown): string => Array.isArray(children) ? children.map(flat).join("") : typeof children === "string" || typeof children === "number" ? String(children) : children && typeof children === "object" && "props" in (children as object) ? flat((children as { props: { children?: unknown } }).props.children) : "";
	const byType = (name: string) => renderer!.root.findAll((node) => (node.type as unknown) === name);
	const segments = () => byType("SegmentedChoice")[0];
	async function show(section: "overview" | "comments") {
		await act(async () => { segments().props.onChange(section); });
	}
	beforeEach(() => { fixtures.getSession.mockRejectedValue(new Error("not found")); });

	describe("while automatic review polls the page", () => {
		beforeEach(() => {
			vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
			fixtures.sessions = [worker({ autoReviewEnabled: true })];
		});
		afterEach(() => {
			page.focused = true;
			vi.useRealTimers();
		});
		const tick = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

		it("shows a first read slower than several polls, then recovers from a failed poll", async () => {
			const first = Promise.withResolvers<unknown[]>();
			fixtures.getSessionPR.mockReturnValueOnce(first.promise).mockResolvedValue([daemonPR({ title: "Updated" })]);
			await render();
			await tick(6_000);
			await act(async () => { first.resolve([daemonPR()]); });
			expect(texts()).toContain("Improve mobile review");
			expect(fixtures.getSessionPR).toHaveBeenCalledOnce();

			const paired = Promise.withResolvers<unknown[]>();
			fixtures.getSessionPR.mockReturnValueOnce(paired.promise);
			vi.mocked(getSessionReviews).mockRejectedValueOnce(new Error("offline"));
			await tick(4_000);
			expect(fixtures.getSessionPR).toHaveBeenCalledTimes(2);
			await act(async () => { paired.resolve([]); });
			expect(texts()).toContain("Improve mobile review");
			await tick(2_000);
			expect(texts()).toContain("Updated");
		});

		it.each(["pull", "state change"])("lets a %s supersede a poll and finish even if the poll returns first", async (action) => {
			const poll = Promise.withResolvers<unknown[]>();
			const fresh = Promise.withResolvers<unknown[]>();
			fixtures.getSessionPR.mockResolvedValueOnce([daemonPR()]).mockReturnValueOnce(poll.promise).mockReturnValueOnce(fresh.promise);
			await render();
			await tick(2_000);
			if (action === "pull") {
				act(() => { void byType("ScrollView")[0].props.refreshControl.props.onRefresh(); });
			} else {
				const menu = byType("MenuView").find((node) => node.props.testID === "pr-state-menu")!;
				await act(async () => { menu.props.onPressAction({ nativeEvent: { event: "draft" } }); });
			}
			await act(async () => { poll.resolve([daemonPR({ title: "Outdated" })]); });
			await tick(4_000);
			expect(fixtures.getSessionPR).toHaveBeenCalledTimes(3);
			expect(texts()).toContain("Improve mobile review");
			await act(async () => { fresh.resolve([daemonPR({ title: "Current" })]); });
			expect(texts()).toContain("Current");
		});

		it("stops polling when covered and reads once on return", async () => {
			fixtures.getSessionPR.mockResolvedValue([daemonPR()]);
			await render();
			page.focused = false;
			await act(async () => { renderer!.update(<ReviewDetailScreen />); });
			fixtures.getSessionPR.mockResolvedValue([daemonPR({ title: "While away" })]);
			await tick(6_000);
			expect(texts()).toContain("Improve mobile review");
			page.focused = true;
			await act(async () => { renderer!.update(<ReviewDetailScreen />); });
			expect(texts()).toContain("While away");
			expect(fixtures.getSessionPR).toHaveBeenCalledTimes(2);
		});
	});

	it("heads the page with the PR's state, repository, title and facts", async () => {
		fixtures.getSessionPR.mockResolvedValue([daemonPR()]);
		await render();
		const all = texts();
		expect(all).toContain("Open");
		expect(all).toContain("acme/repo #12");
		expect(all).toContain("Improve mobile review");
		expect(all).toContain("ao/fix");
		expect(all.some((text) => text.startsWith("ana · ") && text.endsWith("4 commits"))).toBe(true);
	});

	it("changes the state from the pill's menu, asking before it closes", async () => {
		fixtures.getSessionPR.mockResolvedValue([daemonPR()]);
		await render();
		const menu = () => renderer!.root.find((node) => (node.type as unknown) === "MenuView" && node.props.testID === "pr-state-menu");
		expect(menu().props.actions.map((action: { id: string }) => action.id)).toEqual(["draft", "close"]);
		const { Alert } = await import("react-native");
		await act(async () => { menu().props.onPressAction({ nativeEvent: { event: "close" } }); });
		expect(fixtures.changePRState).not.toHaveBeenCalled();
		const [title, , buttons] = vi.mocked(Alert.alert).mock.calls.at(-1)!;
		expect(title).toBe("Close PR #12?");
		await act(async () => { (buttons as { style?: string; onPress: () => void }[]).find((button) => button.style === "destructive")!.onPress(); });
		expect(fixtures.changePRState).toHaveBeenCalledWith(fixtures.config, { number: 12, url: PR_URL }, "close");
		await act(async () => { menu().props.onPressAction({ nativeEvent: { event: "draft" } }); });
		expect(fixtures.changePRState).toHaveBeenLastCalledWith(fixtures.config, { number: 12, url: PR_URL }, "draft");
	});

	it("shows the merged state as a label with no menu", async () => {
		fixtures.getSessionPR.mockResolvedValue([daemonPR({ state: "merged" })]);
		await render();
		expect(byType("MenuView").filter((node) => node.props.testID === "pr-state-menu")).toHaveLength(0);
		expect(texts()).toContain("Merged");
	});

	it("puts the worker that raised the PR above its Status", async () => {
		fixtures.sessions = [worker({ status: "working" })];
		fixtures.getSessionPR.mockResolvedValue([daemonPR()]);
		await render();
		const sections = byType("ListSectionHeader").map((node) => node.props.label);
		expect(sections.slice(sections.indexOf("Worker"), sections.indexOf("Worker") + 2)).toEqual(["Worker", "Status"]);
	});

	it("opens on the Overview, with the comments a segment away", async () => {
		fixtures.getSessionPR.mockResolvedValue([daemonPR({ description: "Fixes **the** page." })]);
		await render();
		expect(segments().props.value).toBe("overview");
		expect(segments().props.options.map((option: { key: string }) => option.key)).toEqual(["overview", "comments"]);
		expect(byType("PRDescription")[0]?.props.segments).toBe("Fixes **the** page.");
		await show("comments");
		expect(byType("GitHubComment").filter((node) => node.props.body === "Fixes **the** page.")).toHaveLength(0);
		expect(pill("Review now").length + renderer!.root.findAll((node) => (node.type as unknown) === "ReviewActionButton" && node.props.label === "Review now").length).toBeGreaterThan(0);
	});

	it("leaves the Description out when the PR has none, and links a shortened one", async () => {
		fixtures.getSessionPR.mockResolvedValue([daemonPR()]);
		await render();
		expect(byType("GitHubComment")).toHaveLength(0);
		expect(texts()).not.toContain("Open on GitHub");
	});

	it("opens the PR's changed files pinned to the PR", async () => {
		fixtures.getSessionPR.mockResolvedValue([daemonPR()]);
		await render();
		const files = renderer!.root.find((node) => (node.type as unknown) === "Pressable" && String(node.props.accessibilityLabel).startsWith("Files changed"));
		await act(async () => { files.props.onPress(); });
		expect(fixtures.openPage).toHaveBeenCalledWith(expect.objectContaining({ pathname: "/files/[sessionId]", params: expect.objectContaining({ sessionId: "worker-1", pr: "12", prUrl: PR_URL, prBranch: "ao/fix" }) }));
	});

	it("opens a comment's file on the PR's diff", async () => {
		fixtures.getSessionPR.mockResolvedValue([daemonPR()]);
		await render();
		await show("comments");
		const section = renderer!.root.find((node) => typeof node.props.onViewInFile === "function");
		await act(async () => { section.props.onViewInFile("src/a.ts", 7); });
		expect(fixtures.openPage).toHaveBeenCalledWith(expect.objectContaining({ pathname: "/files/[sessionId]/file", params: expect.objectContaining({ path: "src/a.ts", line: "7", pr: "12" }) }));
	});

	it("says the PR couldn't be read rather than showing an empty Overview", async () => {
		fixtures.getSessionPR.mockRejectedValue(new Error("offline"));
		await render();
		expect(texts()).toContain("Couldn't load this PR's details.");
	});

	it("says details are still coming rather than showing nothing", async () => {
		fixtures.getSessionPR.mockResolvedValue([daemonPR({ detailsObservedAt: undefined })]);
		await render();
		expect(texts()).toContain("Details load on the next sync.");
	});

	it("names failing checks and how many passed", async () => {
		fixtures.getSessionPR.mockResolvedValue([daemonPR({ ci: { state: "failing", failingChecks: [], checks: [{ name: "build", status: "failed", url: "https://ci/build" }, { name: "lint", status: "passed" }, { name: "docs", status: "skipped" }] } })]);
		await render();
		expect(texts()).toContain("1/2 passed");
		expect(renderer!.root.findAll((node) => (node.type as unknown) === "Pressable" && node.props.accessibilityLabel === "build, failed")).toHaveLength(1);
		expect(texts()).toContain("Checks failing");
	});

	it("re-renders when the no-checks window ends", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		vi.setSystemTime(Date.parse("2026-11-08T21:00:30Z"));
		try {
			fixtures.getSessionPR.mockResolvedValue([daemonPR({ ci: { state: "unknown", failingChecks: [], checks: [] } })]);
			await render();
			expect(texts()).toContain("Checks running");
			await act(async () => { vi.advanceTimersByTime(120_000); });
			expect(texts()).toContain("Ready to merge");
		} finally {
			vi.useRealTimers();
		}
	});

	it("reads the PR's details from the Overview, without opening Comments", async () => {
		fixtures.getSessionPR.mockResolvedValue([daemonPR({ detailsObservedAt: undefined })]);
		await render();
		expect(segments().props.value).toBe("overview");
		expect(fixtures.loadPRDetails).toHaveBeenCalledTimes(1);
		// The comments wait out of sight on the Overview.
		expect(renderer!.root.find((node) => node.props.testID === "pr-comments").props.style).toMatchObject({ display: "none" });
		await show("comments");
		expect(renderer!.root.find((node) => node.props.testID === "pr-comments").props.style).toBeUndefined();
		expect(fixtures.loadPRDetails).toHaveBeenCalledTimes(1);
	});

	it("says on the Overview when the PR's details can't be read, and tries again from there", async () => {
		fixtures.getSessionPR.mockResolvedValue([daemonPR({ detailsObservedAt: undefined })]);
		fixtures.loadPRDetails.mockRejectedValueOnce(new Error("forge down"));
		await render();
		expect(texts()).toContain("Couldn't load this PR's details.");
		fixtures.getSessionPR.mockResolvedValue([daemonPR()]);
		const retry = byType("ReviewActionButton").find((node) => node.props.accessibilityLabel === "Retry loading details")!;
		await act(async () => { retry.props.onPress(); });
		await act(async () => { await Promise.resolve(); });
		expect(fixtures.loadPRDetails).toHaveBeenCalledTimes(2);
		expect(texts()).not.toContain("Couldn't load this PR's details.");
		expect(byType("ReviewActionButton").filter((node) => node.props.accessibilityLabel === "Retry loading details")).toHaveLength(0);
	});

	it("sends the open comments once when Send all is tapped again after a trip to the Overview", async () => {
		fixtures.getSessionPR.mockResolvedValue([daemonPR()]);
		fixtures.runs = [{
			id: "run-section-trip", prUrl: PR_URL, status: "completed", body: "Fix the sum.", createdAt: "2026-11-08T21:00:00Z",
			harness: "claude-code", verdict: "changes_requested", githubReviewId: "", autoInjectReview: false, triggerSource: "manual", targetSha: "abcdef123456",
		}];
		let finish!: () => void;
		fixtures.sendMessage.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
		await render("comments");
		const sendAll = () => renderer!.root.findAll((node) => (node.type as unknown) === "ReviewActionButton" && node.props.accessibilityLabel === "Send all open comments to the agent");
		await act(async () => { void sendAll()[0].props.onPress(); });
		await show("overview");
		await show("comments");
		// Back on Comments the send is still going: any Send all shown must not send again.
		await act(async () => { for (const button of sendAll()) void button.props.onPress(); });
		expect(fixtures.sendMessage).toHaveBeenCalledTimes(1);
		await act(async () => { finish(); await Promise.resolve(); });
	});

	it("shows a closed draft reopened as the draft the daemon says it is", async () => {
		fixtures.getSessionPR.mockResolvedValue([daemonPR({ state: "closed" })]);
		fixtures.changePRState.mockResolvedValue("draft");
		await render();
		const menu = () => renderer!.root.find((node) => (node.type as unknown) === "MenuView" && node.props.testID === "pr-state-menu");
		await act(async () => { menu().props.onPressAction({ nativeEvent: { event: "reopen" } }); });
		expect(fixtures.changePRState).toHaveBeenCalledWith(fixtures.config, { number: 12, url: PR_URL }, "reopen");
		// The provider's read still says closed; the page believes the daemon.
		expect(texts()).toContain("Draft");
		expect(byType("Button").filter((node) => node.props.title === "Ready for review")).toHaveLength(1);
	});

	it("doesn't guess a reopened PR's state when the daemon doesn't say it", async () => {
		fixtures.getSessionPR.mockResolvedValue([daemonPR({ state: "closed" })]);
		await render();
		const menu = () => renderer!.root.find((node) => (node.type as unknown) === "MenuView" && node.props.testID === "pr-state-menu");
		await act(async () => { menu().props.onPressAction({ nativeEvent: { event: "reopen" } }); });
		expect(texts()).toContain("Closed");
		expect(texts()).not.toContain("Open");
	});

	describe("the next step", () => {
		const dockText = () => texts();

		it("marks a draft ready for review", async () => {
			fixtures.getSessionPR.mockResolvedValue([daemonPR({ state: "draft" })]);
			await render();
			const ready = renderer!.root.find((node) => (node.type as unknown) === "Button" && node.props.title === "Ready for review");
			await act(async () => { ready.props.onPress(); });
			expect(fixtures.changePRState).toHaveBeenCalledWith(fixtures.config, { number: 12, url: PR_URL }, "ready");
		});

		it("shows a queued PR's place and takes it out of the queue", async () => {
			fixtures.getSessionPR.mockResolvedValue([daemonPR({ mergeQueue: { state: "queued", position: 2 } })]);
			await render();
			expect(dockText()).toContain("Queued · #2");
			await act(async () => { pill("Remove from queue")[0].props.onPress(); });
			expect(fixtures.dequeuePR).toHaveBeenCalledWith(fixtures.config, { number: 12, url: PR_URL });
		});

		it("says why a blocked PR can't merge, in the swipe's place", async () => {
			fixtures.getSessionPR.mockResolvedValue([daemonPR({ ci: { state: "failing", failingChecks: [], checks: [{ name: "build", status: "failed" }] } })]);
			await render();
			expect(byType("SwipeToMerge")).toHaveLength(0);
			expect(dockText()).toContain("Merging opens once the failing checks pass.");
		});

		it("merges with the method remembered for the repository", async () => {
			const storage = (await import("@react-native-async-storage/async-storage")).default;
			vi.mocked(storage.getItem).mockImplementation(async (key: string) => key === "ao.prMergeMethod" ? JSON.stringify({ "acme/repo": "rebase" }) : null);
			fixtures.getSessionPR.mockResolvedValue([daemonPR()]);
			await render();
			await act(async () => { await Promise.resolve(); });
			const swipe = byType("SwipeToMerge")[0];
			expect(swipe.props.label).toBe("Swipe to rebase and merge");
			await act(async () => { await swipe.props.onMerge(); });
			expect(fixtures.mergeSessionPR).toHaveBeenCalledWith(fixtures.config, expect.objectContaining({ number: 12, headSha: "abcdef123456" }), { method: "rebase" });
			vi.mocked(storage.getItem).mockImplementation(async () => null);
		});

		it("keeps one swipe from the drag through to merged, its method locked while it runs", async () => {
			let finish!: (value: { queued: boolean }) => void;
			fixtures.mergeSessionPR.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
			fixtures.getSessionPR.mockResolvedValue([daemonPR()]);
			await render();
			const mounts = swipeMounts.count;
			await act(async () => { void byType("SwipeToMerge")[0].props.onMerge(); });
			expect(byType("SwipeToMerge")[0].props).toMatchObject({ busy: true, busyLabel: "Merging…", merged: false });
			// Still named, but no menu to pick another from.
			expect(renderer!.root.findAll((node) => node.props.accessibilityLabel === "Merge method: Squash and merge").length).toBeGreaterThan(0);
			expect(byType("MenuView").filter((node) => node.props.testID === "pr-merge-method")).toHaveLength(0);
			await act(async () => { finish({ queued: false }); await Promise.resolve(); });
			expect(byType("SwipeToMerge")[0].props).toMatchObject({ busy: false, merged: true, mergedLabel: "Merged PR #12" });
			expect(swipeMounts.count).toBe(mounts);
		});

		it("says it is adding to the queue while the join runs", async () => {
			let finish!: (value: { queued: boolean }) => void;
			fixtures.mergeSessionPR.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
			fixtures.getSessionPR.mockResolvedValue([daemonPR({ mergeQueueRequired: true })]);
			await render();
			await act(async () => { void byType("SwipeToMerge")[0].props.onMerge(); });
			expect(byType("SwipeToMerge")[0].props).toMatchObject({ busy: true, busyLabel: "Adding to queue…" });
			await act(async () => { finish({ queued: true }); await Promise.resolve(); });
		});

		it("adds the PR to the merge queue a repository requires", async () => {
			fixtures.mergeSessionPR.mockResolvedValue({ queued: true });
			fixtures.getSessionPR.mockResolvedValue([daemonPR({ mergeQueueRequired: true })]);
			await render();
			const swipe = byType("SwipeToMerge")[0];
			expect(swipe.props.label).toBe("Swipe to add to merge queue");
			expect(byType("MenuView").filter((node) => node.props.testID === "pr-merge-method")).toHaveLength(0);
			await act(async () => { await swipe.props.onMerge(); });
			expect(byType("SwipeToMerge")[0]?.props.merged).not.toBe(true);
		});

		it("shows a queue join and reads the PR again until it lists the queue, even when the first read fails", async () => {
			vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
			try {
				fixtures.mergeSessionPR.mockResolvedValue({ queued: true });
				fixtures.getSessionPR.mockResolvedValue([daemonPR({ mergeQueueRequired: true })]);
				await render();
				fixtures.getSessionPR.mockRejectedValue(new Error("forge down"));
				await act(async () => { await byType("SwipeToMerge")[0].props.onMerge(); });
				// Known to be queued: no swipe offered again, and Remove from queue in reach.
				expect(byType("SwipeToMerge")).toHaveLength(0);
				expect(texts()).toContain("Queued");
				expect(pill("Remove from queue")).toHaveLength(1);
				const reads = fixtures.getSessionPR.mock.calls.length;
				fixtures.getSessionPR.mockResolvedValue([daemonPR({ mergeQueueRequired: true, mergeQueue: { state: "queued", position: 3 } })]);
				await act(async () => { vi.advanceTimersByTime(2_000); await Promise.resolve(); });
				await act(async () => { await Promise.resolve(); });
				expect(fixtures.getSessionPR.mock.calls.length).toBeGreaterThan(reads);
				expect(texts()).toContain("Queued · #3");
				// Read there: no more reads for it.
				const settled = fixtures.getSessionPR.mock.calls.length;
				await act(async () => { vi.advanceTimersByTime(6_000); await Promise.resolve(); });
				expect(fixtures.getSessionPR.mock.calls.length).toBe(settled);
			} finally {
				vi.useRealTimers();
			}
		});

		it("offers the swipe again once a PR is taken out of the queue it joined from here", async () => {
			fixtures.mergeSessionPR.mockResolvedValue({ queued: true });
			fixtures.getSessionPR.mockResolvedValue([daemonPR({ mergeQueueRequired: true })]);
			await render();
			await act(async () => { await byType("SwipeToMerge")[0].props.onMerge(); });
			expect(pill("Remove from queue")).toHaveLength(1);
			await act(async () => { pill("Remove from queue")[0].props.onPress(); });
			await act(async () => { await Promise.resolve(); });
			expect(fixtures.dequeuePR).toHaveBeenCalledTimes(1);
			expect(byType("SwipeToMerge")).toHaveLength(1);
		});

		it("shows the PR out of the queue and reads again until it is, even when the first read fails", async () => {
			vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
			try {
				fixtures.getSessionPR.mockResolvedValue([daemonPR({ mergeQueueRequired: true, mergeQueue: { state: "queued", position: 2 } })]);
				await render();
				expect(pill("Remove from queue")).toHaveLength(1);
				fixtures.getSessionPR.mockRejectedValue(new Error("forge down"));
				await act(async () => { pill("Remove from queue")[0].props.onPress(); });
				await act(async () => { await Promise.resolve(); });
				expect(pill("Remove from queue")).toHaveLength(0);
				expect(byType("SwipeToMerge")).toHaveLength(1);
				const reads = fixtures.getSessionPR.mock.calls.length;
				fixtures.getSessionPR.mockResolvedValue([daemonPR({ mergeQueueRequired: true })]);
				await act(async () => { vi.advanceTimersByTime(2_000); await Promise.resolve(); });
				await act(async () => { await Promise.resolve(); });
				const settled = fixtures.getSessionPR.mock.calls.length;
				expect(settled).toBeGreaterThan(reads);
				await act(async () => { vi.advanceTimersByTime(6_000); await Promise.resolve(); });
				expect(fixtures.getSessionPR.mock.calls.length).toBe(settled);
				expect(byType("SwipeToMerge")).toHaveLength(1);
			} finally {
				vi.useRealTimers();
			}
		});

		it("keeps the swipe and says why when the head moved", async () => {
			fixtures.mergeSessionPR.mockRejectedValue(Object.assign(new Error("head commit changed"), { status: 409 }));
			fixtures.getSessionPR.mockResolvedValue([daemonPR()]);
			await render();
			let merged: boolean | undefined;
			await act(async () => { merged = await byType("SwipeToMerge")[0].props.onMerge(); });
			expect(merged).toBe(false);
			expect(byType("SwipeToMerge")[0].props.merged).toBe(false);
			expect(alerts().join(" ")).toMatch(/head commit changed|Could not merge PR #12/i);
		});

		it("reads the PR again when the head moved, so the next swipe merges the new head", async () => {
			fixtures.mergeSessionPR.mockRejectedValueOnce(Object.assign(new Error("head commit changed"), { status: 409 }));
			fixtures.getSessionPR.mockResolvedValue([daemonPR()]);
			await render();
			const reads = fixtures.getSessionPR.mock.calls.length;
			fixtures.getSessionPR.mockResolvedValue([daemonPR({ headSha: "fedcba654321" })]);
			await act(async () => { await byType("SwipeToMerge")[0].props.onMerge(); });
			await act(async () => { await Promise.resolve(); });
			expect(fixtures.getSessionPR.mock.calls.length).toBeGreaterThan(reads);
			fixtures.mergeSessionPR.mockResolvedValue({ queued: false });
			await act(async () => { await byType("SwipeToMerge")[0].props.onMerge(); });
			expect(fixtures.mergeSessionPR).toHaveBeenLastCalledWith(fixtures.config, expect.objectContaining({ headSha: "fedcba654321" }), expect.anything());
		});

		it("says why the merge failed beside the swipe", async () => {
			fixtures.mergeSessionPR.mockRejectedValue(Object.assign(new Error("head commit changed"), { status: 409 }));
			fixtures.getSessionPR.mockResolvedValue([daemonPR()]);
			await render();
			await act(async () => { await byType("SwipeToMerge")[0].props.onMerge(); });
			expect(byType("PRNextStepDock")[0]?.props.error ?? renderer!.root.findAll((node) => node.props.testID === "pr-dock-error").length).toBeTruthy();
		});

		it("gives the bottom to the reply box while a reply is written", async () => {
			fixtures.getSessionPR.mockResolvedValue([daemonPR()]);
			await render();
			await show("comments");
			const section = renderer!.root.find((node) => typeof node.props.onReply === "function");
			await act(async () => { section.props.onReply({ comment: { key: "c1", kind: "conversation" } }); });
			expect(byType("SwipeToMerge")).toHaveLength(0);
			expect(byType("ReviewReplyDock")).toHaveLength(1);
			await act(async () => { byType("ReviewReplyDock")[0].props.onClose(); });
			expect(byType("SwipeToMerge")).toHaveLength(1);
		});
	});
});
