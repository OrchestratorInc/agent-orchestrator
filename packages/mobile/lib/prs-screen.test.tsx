import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { ReactElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostedSession } from "./hostedRows";
import type { HostSnapshot } from "./otherHosts";
import type { PRStatePage, SessionPRSummary } from "./api";

const fixture = vi.hoisted(() => ({
	allSessions: [] as HostedSession[], hostStates: [] as HostSnapshot[],
	cardRenders: [] as string[], params: {} as { hostId?: string; projectId?: string },
	configForHost: vi.fn(() => ({ host: "ao.test", httpPort: "3011", muxPort: "3011", password: "test" })),
	summaries: new Map<string, SessionPRSummary>(),
	reload: vi.fn(), refreshAll: vi.fn(async () => {}), focus: undefined as (() => void) | undefined, summaryTargets: [] as unknown[][],
	getArchivedPRSessions: vi.fn(),
	theme: new Proxy({}, { get: () => "#888888" }),
	router: { push: vi.fn(), navigate: vi.fn(), back: vi.fn(), canGoBack: () => true, replace: vi.fn() },
}));
vi.mock("./useHeaderOverlap", () => ({ useGlassBarInset: () => 0, useHeaderOverlap: () => 0 }));
vi.mock("react-native", async () => {
	const React = await import("react");
	return {
		ActivityIndicator: "ActivityIndicator", RefreshControl: "RefreshControl", View: "View", Text: "Text", Platform: { OS: "ios" },
		StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
		Pressable: ({ children, ...props }: { children?: React.ReactNode; accessibilityRole?: string; accessibilityLabel?: string }) => {
			if (props.accessibilityRole === "button" && props.accessibilityLabel?.includes("Pull request")) fixture.cardRenders.push(props.accessibilityLabel);
			return React.createElement("Pressable", props, children);
		},
		SectionList: ({ sections, renderItem, ...props }: { sections: { key: string; data: unknown[] }[]; renderItem: (args: { item: unknown; index: number; section: { key: string; data: unknown[] } }) => React.ReactNode }) =>
			React.createElement("SectionList", { ...props, sections }, sections.flatMap(section => section.data.map((item, index) => React.createElement(React.Fragment, { key: `${section.key}:${index}` }, renderItem({ item, index, section }))))),
	};
});
vi.mock("./native-header-button", async () => {
	const React = await import("react");
	return { NativeHeaderButton: (props: object) => React.createElement("NativeHeaderButton", props) };
});
vi.mock("expo-router", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		useRouter: () => fixture.router,
		useLocalSearchParams: () => fixture.params,
		useFocusEffect: (callback: () => void) => { fixture.focus = callback; },
		Stack: { Toolbar: Object.assign(host("StackToolbar"), { Button: host("StackToolbarButton"), View: host("StackToolbarView"), Badge: host("StackToolbarBadge") }) },
	};
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));
vi.mock("expo-secure-store", () => ({}));
vi.mock("./installId", () => ({}));
vi.mock("./sentry", () => ({}));
vi.mock("./api", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api")>()), getArchivedPRSessions: fixture.getArchivedPRSessions }));
vi.mock("./store", () => ({ useApp: () => ({ ...fixture, activeProjectId: "all" }) }));
vi.mock("./ThemeProvider", () => ({ useTheme: () => fixture.theme, useThemeState: () => ({ scheme: "dark" }), useThemedStyles: (factory: (theme: object) => object) => factory(fixture.theme) }));
vi.mock("./icons", () => ({ Feather: "Feather" }));
vi.mock("./haptics", () => ({ haptics: { tap: vi.fn(), success: vi.fn() } }));
vi.mock("./openGitHub", () => ({ openGitHub: vi.fn() }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("@expo/ui/community/menu", async () => {
	const React = await import("react");
	return { MenuView: ({ children, ...props }: { children?: React.ReactNode }) => React.createElement("MenuView", props, children) };
});
vi.mock("./Toast", () => ({ ToastHost: "ToastHost" }));
vi.mock("./pageNavigation", () => ({ useOpenPage: () => vi.fn() }));
vi.mock("./pr-filter-control", () => ({ PRFilterControl: "PRFilterControl" }));
vi.mock("./ProjectSwitcher", () => ({ ProjectSwitcher: "ProjectSwitcher" }));
vi.mock("./useMachineFreshness", () => ({ useMachineIssues: () => new Map() }));
vi.mock("./ListAge", () => ({ ListAge: "ListAge" }));
vi.mock("./UnpairedState", () => ({ UnpairedState: "UnpairedState" }));
vi.mock("./useBoardFailure", () => ({ useBoardFailure: () => ({}), useBoardFailureKind: () => "unreachable" }));
// Its own focus effect would replace the screen's in this file's single-callback focus fixture.
vi.mock("./telemetry/useErrorShown", () => ({ useErrorShown: () => {} }));
vi.mock("./RouteErrorBoundary", () => ({ RouteErrorBoundary: () => null }));
vi.mock("./usePRSummaries", () => ({ PR_SUMMARY_REUSE_MS: 60_000, usePRSummaries: (targets: unknown[]) => {
	fixture.summaryTargets.push(targets);
	return { summaryFor: (_config: unknown, id: string) => fixture.summaries.get(id), reload: fixture.reload };
} }));
vi.mock("./ui", () => ({ Button: "Button", EmptyState: "EmptyState" }));
// A still clock: a ticking one would redraw every card and hide what these tests count.
vi.mock("./useNow", () => ({ MINUTE_MS: 60_000, useNow: () => 0 }));
const cloudLookup = vi.hoisted(() => ({ summaryFor: () => undefined, reload: () => {} }));
vi.mock("./cloud/CloudProvider", () => ({ useCloud: () => ({ sessionsLoaded: true }) }));
vi.mock("./cloud/useCloudPRSummaries", () => ({ useCloudPRSummaries: () => cloudLookup }));

import PRsScreen from "../app/prs/index";
import { prMergeKey, resetPRMerges, trackPRMerge } from "./prMergeTracker";
let renderer: ReactTestRenderer | undefined;
function session(hostId: string): HostedSession {
	return {
		id: hostId, hostId, hostName: hostId, projectId: "same-project", displayName: `Task on ${hostId}`,
		status: "idle", mode: "chat", branch: null, issueId: null, issueTitle: null, userPrompt: null, summary: null,
		createdAt: "2026-10-11T00:00:00Z", lastActivityAt: "2026-10-11T00:00:00Z",
		pr: { number: 7, url: "https://github.com/ao/test/pull/7", state: "open" },
	};
}
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixture.allSessions = [session("mac"), session("windows")];
	fixture.hostStates = fixture.allSessions.map(s => ({
		hostId: s.hostId, name: s.hostName, appearance: { symbol: "desktop" }, endpoints: [], config: null,
		sessions: [s], reach: { phase: "connected", attempting: false }, connection: "open", notificationsUnread: 0, loading: false, error: null, errorStatus: null,
		projects: [], projectsKnown: true, orchestrators: [], orchestratorId: null, stats: {}, lastSyncAt: 0,
	}));
	fixture.cardRenders = []; fixture.params = {}; fixture.summaries.clear();
	fixture.reload.mockClear(); fixture.refreshAll.mockReset(); fixture.refreshAll.mockImplementation(async () => {}); fixture.focus = undefined; fixture.summaryTargets = [];
	fixture.getArchivedPRSessions.mockReset();
	resetPRMerges();
});
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

// A merge from the PR page used to leave its row under Ready to merge until
// the next board poll, with nothing saying it was under way.
it("says a row is merging while its merge runs, and moves it out of Open once it lands", async () => {
	act(() => { renderer = create(<PRsScreen />); });
	let land!: () => void;
	let merged!: Promise<void>;
	act(() => { merged = trackPRMerge(prMergeKey("mac", "https://github.com/ao/test/pull/7"), () => new Promise<void>((resolve) => { land = resolve; })); });
	const cards = () => renderer!.root.findAll((node) => (node.type as unknown) === "Pressable" && String(node.props.accessibilityLabel).includes("Pull request 7")).map((node) => String(node.props.accessibilityLabel));
	expect(cards()).toEqual([expect.stringContaining("Task on mac"), expect.stringContaining("Task on windows")]);
	expect(cards()[0]).toContain("Merging");
	expect(cards()[1]).not.toContain("Merging");

	await act(async () => { land(); await merged; });
	expect(cards()).toEqual([expect.stringContaining("Task on windows")]);
});

// A page now, mounted only when opened, so its details load straight away.
it("loads PR details as the page opens, without reloading them on its first focus", () => {
	act(() => { renderer = create(<PRsScreen />); });
	expect(fixture.summaryTargets.at(-1)).toHaveLength(2);
	act(() => fixture.focus?.());
	expect(fixture.reload).not.toHaveBeenCalled();
});

it("revalidates PR details on a later return but not on quick ones", () => {
	const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
	act(() => { renderer = create(<PRsScreen />); });
	act(() => fixture.focus?.());
	now.mockReturnValue(30_000);
	act(() => fixture.focus?.());
	expect(fixture.reload).not.toHaveBeenCalled();
	now.mockReturnValue(61_001);
	act(() => fixture.focus?.());
	expect(fixture.reload).toHaveBeenCalledTimes(1);
	act(() => fixture.focus?.());
	expect(fixture.reload).toHaveBeenCalledTimes(1);
});

it("does not rebuild PR sections or redraw cards when only host sync/notifications change", () => {
	act(() => { renderer = create(<PRsScreen />); });
	const before = renderer!.root.findByType("SectionList" as never).props.sections;
	fixture.cardRenders = [];
	fixture.hostStates = fixture.hostStates.map(host => ({ ...host, notificationsUnread: 3, lastSyncAt: 100 }));
	act(() => renderer!.update(<PRsScreen />));
	expect(renderer!.root.findByType("SectionList" as never).props.sections).toBe(before);
	expect(fixture.cardRenders).toEqual([]);
});
it("keeps matching PR numbers on different hosts and updates only the changed worker", () => {
	act(() => { renderer = create(<PRsScreen />); });
	expect(fixture.cardRenders).toHaveLength(2);
	fixture.cardRenders = [];
	fixture.allSessions = [{ ...fixture.allSessions[0], displayName: "Updated task" }, fixture.allSessions[1]];
	fixture.hostStates = fixture.hostStates.map((host, index) => ({ ...host, sessions: [fixture.allSessions[index]] }));
	act(() => renderer!.update(<PRsScreen />));
	expect(fixture.cardRenders).toHaveLength(1);
	expect(fixture.cardRenders[0]).toContain("Updated task");
});
it("redraws only the card whose rich summary has loaded", () => {
	act(() => { renderer = create(<PRsScreen />); });
	fixture.cardRenders = [];
	fixture.summaries.set("mac", { number: 7, state: "open", title: "Rich PR title", changedFiles: 0, additions: 0, deletions: 0 } as SessionPRSummary);
	act(() => renderer!.update(<PRsScreen />));
	expect(fixture.cardRenders).toHaveLength(1);
	expect(fixture.cardRenders[0]).toContain("Rich PR title");
});
// The app drops a machine's verified connection on every app switch, and the
// cards read their detail through it: they fell back to their thin version
// until the connection was verified again.
it("keeps a card's rich summary while its machine's connection is away", () => {
	fixture.summaries.set("mac", { number: 7, state: "open", title: "Rich PR title", changedFiles: 0, additions: 0, deletions: 0 } as SessionPRSummary);
	act(() => { renderer = create(<PRsScreen />); });
	expect(fixture.cardRenders.some((label) => label.includes("Rich PR title"))).toBe(true);
	fixture.cardRenders = [];
	const connected = fixture.configForHost.getMockImplementation()!;
	try {
		fixture.configForHost.mockImplementation(((hostId: string) => hostId === "mac" ? null : connected()) as never);
		fixture.hostStates = fixture.hostStates.map((host) => host.hostId === "mac" ? { ...host, connection: "closed" } : host);
		act(() => renderer!.update(<PRsScreen />));
		expect(fixture.cardRenders.filter((label) => !label.includes("Rich PR title") && label.includes("Task on mac"))).toEqual([]);
	} finally {
		fixture.configForHost.mockImplementation(connected);
	}
});

it("scopes PRs to the requested host and project", () => {
	fixture.params = { hostId: "windows", projectId: "same-project" };
	act(() => { renderer = create(<PRsScreen />); });
	expect(fixture.cardRenders).toHaveLength(1);
	expect(fixture.cardRenders[0]).toContain("windows");
});
it("retains the default PR scroll buffer", () => {
	act(() => { renderer = create(<PRsScreen />); });
	const list = renderer!.root.findByType("SectionList" as never);
	expect(list.props.windowSize).toBeUndefined();
	expect(list.props.maxToRenderPerBatch).toBeUndefined();
	expect(list.props.initialNumToRender).toBeUndefined();
});

it("shows the first load inside the list", () => {
	fixture.allSessions = [];
	fixture.hostStates = fixture.hostStates.map((host) => ({ ...host, sessions: [], loading: true }));
	act(() => { renderer = create(<PRsScreen />); });
	const list = renderer!.root.findByType("SectionList" as never);
	expect(list.props.ListEmptyComponent.props.children.props.accessibilityLabel).toBe("Loading pull requests");
});

it("heads the list with the Open / Merged / All filter and its counts", () => {
	fixture.allSessions = [
		session("mac"),
		{ ...session("windows"), pr: { number: 8, url: "https://github.com/ao/test/pull/8", state: "merged" } },
	];
	act(() => { renderer = create(<PRsScreen />); });
	type Header = { props: { children: ({ type: unknown; props: { filter: string; counts: object; onChange(filter: string): void } } | null)[] } };
	const list = () => renderer!.root.findByType("SectionList" as never);
	const control = () => (list().props.ListHeaderComponent as Header).props.children.find((child) => child?.type === "PRFilterControl")!;
	expect(control().props.filter).toBe("open");
	expect(control().props.counts).toEqual({ open: 1, merged: 1, all: 2 });
	act(() => control().props.onChange("merged"));
	expect(control().props.filter).toBe("merged");
	expect(fixture.cardRenders.at(-1)).toContain("windows");
});

// The refresh control gives each platform's own feedback, and the Retry
// buttons that share this handler buzz once rather than twice.
it("refreshes without a haptic of its own", async () => {
	const { haptics } = await import("./haptics");
	vi.mocked(haptics.tap).mockClear();
	act(() => { renderer = create(<PRsScreen />); });
	const refresh = renderer!.root.findByType("SectionList" as never).props.refreshControl;
	await act(async () => { await refresh.props.onRefresh(); });
	expect(fixture.reload).toHaveBeenCalledTimes(1);
	expect(haptics.tap).not.toHaveBeenCalled();
});

// iOS's refresh control scrolls the list down by its spinner's height when
// `refreshing` turns on without a pull, and never scrolls it back, so each
// Retry would leave the page ~60 pt lower.
it("retries from the first heading without turning on the pull-to-refresh spinner", async () => {
	let answer!: () => void;
	fixture.refreshAll.mockImplementationOnce(() => new Promise<void>((resolve) => { answer = resolve; }));
	fixture.allSessions = fixture.allSessions.slice(0, 1);
	act(() => { renderer = create(<PRsScreen />); });
	const refreshing = () => renderer!.root.findByType("SectionList" as never).props.refreshControl.props.refreshing;
	const list = renderer!.root.findByType("SectionList" as never);
	const heading = list.props.renderSectionHeader({ section: list.props.sections[0] }) as ReactElement<{ trailing: ReactElement<{ hostId?: string; onRetry: () => void }> }>;
	expect(heading.props.trailing.props.hostId).toBe("mac");
	await act(async () => { heading.props.trailing.props.onRetry(); });
	expect(fixture.refreshAll).toHaveBeenCalledTimes(1);
	expect(fixture.reload).toHaveBeenCalledTimes(1);
	expect(refreshing()).toBe(false);
	await act(async () => answer());
	expect(refreshing()).toBe(false);
});

it("shows the pull-to-refresh spinner for a pull until the refresh lands", async () => {
	let answer!: () => void;
	fixture.refreshAll.mockImplementationOnce(() => new Promise<void>((resolve) => { answer = resolve; }));
	act(() => { renderer = create(<PRsScreen />); });
	const control = () => renderer!.root.findByType("SectionList" as never).props.refreshControl;
	await act(async () => { control().props.onRefresh(); });
	expect(control().props.refreshing).toBe(true);
	await act(async () => answer());
	expect(control().props.refreshing).toBe(false);
});

// iOS has no system confirmation for a copy; the page shows one.
it("confirms a copied pull-request link without redrawing the cards", () => {
	act(() => { renderer = create(<PRsScreen />); });
	fixture.cardRenders = [];
	act(() => renderer!.root.findAllByType("MenuView" as never)[0].props.onPressAction({ nativeEvent: { event: "copyLink" } }));
	expect(renderer!.root.findByType("ToastHost" as never).props.toast.current?.text).toBe("Link copied.");
	expect(fixture.cardRenders).toEqual([]);
});

// A page pushed over the board: the back chevron leaves it (iOS draws none
// for the first page of a stack, so the page adds it), and the board's
// Settings and alerts stay the board's.
it("leaves by the back button instead of carrying the board's items", () => {
	fixture.router.back.mockClear();
	act(() => { renderer = create(<PRsScreen />); });
	// Its bar holds the way back alone: none of the board's Settings, Pull
	// Requests or Notifications buttons come along.
	const buttons = renderer!.root.findAllByType("StackToolbarButton" as never);
	expect(buttons.map((button) => button.props.accessibilityLabel)).toEqual(["Back"]);
	act(() => buttons[0].props.onPress());
	expect(fixture.router.back).toHaveBeenCalledTimes(1);
});

// Seen on the Pixel: with Cloud answering and its only pull request merged,
// the Open filter showed the paired Mac's "rejected the password" full-screen.
it("keeps the plain empty state when a machine fails but Orchestrator Cloud answers", () => {
	const withCloud = fixture as typeof fixture & { cloud?: object };
	fixture.allSessions = [];
	fixture.hostStates = fixture.hostStates.slice(0, 1).map((host) => ({ ...host, sessions: [], connection: "closed", error: "Your machine rejected the password", errorStatus: 401 }));
	const emptyTitle = () => renderer!.root.findByType("SectionList" as never).props.ListEmptyComponent.props.title;
	try {
		act(() => { renderer = create(<PRsScreen />); });
		expect(emptyTitle()).not.toBe("No pull requests");
		act(() => renderer!.unmount());
		withCloud.cloud = { orgId: "org" };
		act(() => { renderer = create(<PRsScreen />); });
		expect(emptyTitle()).toBe("No pull requests");
	} finally {
		delete withCloud.cloud;
	}
});

// The poll carries live workers only, so a PR merged or closed by a session
// that has ended comes from the machine's archive, read as the page opens.
it("lists the merged PRs of ended sessions, read before Merged is opened", async () => {
	fixture.hostStates = fixture.hostStates.map((host, index) => index === 0 ? { ...host, archive: { total: 5, byProject: {} } } : host);
	const ended: HostedSession = { ...session("mac"), id: "ended", isTerminated: true, pr: undefined, prs: [{ number: 3, url: "https://github.com/ao/test/pull/3", state: "merged" }] };
	const release = new Map<string, (page: PRStatePage) => void>();
	fixture.getArchivedPRSessions.mockImplementation((_config: unknown, options: { prState: string }) => new Promise((resolve) => { release.set(options.prState, resolve); }));
	await act(async () => { renderer = create(<PRsScreen />); });
	// Only the machine with an archive is asked, for both states, while Open is shown.
	expect(fixture.getArchivedPRSessions.mock.calls.map((call) => call[1])).toEqual([
		expect.objectContaining({ prState: "merged", cursor: null }),
		expect.objectContaining({ prState: "closed", cursor: null }),
	]);

	// The filter heads the list, which this mock does not render.
	const control = () => {
		const header = renderer!.root.findByType("SectionList" as never).props.ListHeaderComponent as { props: { children: { type: unknown; props: Record<string, unknown> }[] } };
		return header.props.children.find((child) => child?.type === "PRFilterControl")!;
	};
	await act(async () => {
		release.get("merged")!({ sessions: [ended], nextCursor: null, total: 1, version: "v1" });
		release.get("closed")!({ sessions: [], nextCursor: null, total: 0, version: "v1" });
	});
	await act(async () => (control().props.onChange as (filter: string) => void)("merged"));
	expect(fixture.getArchivedPRSessions).toHaveBeenCalledTimes(2);
	const sections = renderer!.root.findByType("SectionList" as never).props.sections as { key: string; data: { session: HostedSession }[] }[];
	expect(sections.map((section) => section.key)).toEqual(["merged"]);
	expect(sections[0]?.data.map((item) => `${item.session.hostId}/${item.session.id}`)).toEqual(["mac/ended"]);
	expect(control().props.counts).toMatchObject({ open: 2, merged: 1, all: 3 });
	expect(fixture.summaryTargets.at(-1)).toContainEqual(expect.objectContaining({ sessionId: "ended" }));
});

// Merged and All counted only live workers until their filter was first
// opened, then jumped to include the archive (Merged 19 became Merged 153).
// The daemon's totals count sessions, and one session can own several PRs, so
// the counts come from the read rows, the same PRs the list shows.
it("counts ended sessions' PRs, not their sessions, before any filter opens", async () => {
	fixture.hostStates = fixture.hostStates.map((host, index) => index === 0 ? { ...host, archive: { total: 3, byProject: {} } } : host);
	fixture.allSessions = [session("mac"), { ...session("windows"), pr: { number: 8, url: "https://github.com/ao/test/pull/8", state: "merged" } }];
	const ended = (id: string, prs: { number: number; state: "merged" | "closed" }[]): HostedSession =>
		({ ...session("mac"), id, isTerminated: true, pr: undefined, prs: prs.map((pr) => ({ ...pr, url: `https://github.com/ao/test/pull/${pr.number}` })) });
	fixture.getArchivedPRSessions.mockImplementation(async (_config: unknown, options: { prState: string }) => (options.prState === "merged"
		? { sessions: [ended("stack", [{ number: 20, state: "merged" }, { number: 21, state: "merged" }]), ended("single", [{ number: 22, state: "merged" }])], nextCursor: null, total: 2, version: "v1" }
		: { sessions: [ended("gave-up", [{ number: 30, state: "closed" }])], nextCursor: null, total: 1, version: "v1" }));
	await act(async () => { renderer = create(<PRsScreen />); });
	await act(async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); });
	const control = () => (renderer!.root.findByType("SectionList" as never).props.ListHeaderComponent as { props: { children: { type: unknown; props: Record<string, unknown> }[] } })
		.props.children.find((child) => child?.type === "PRFilterControl")!;
	expect(control().props.filter).toBe("open");
	// Live: open #7, merged #8. Archive: merged #20, #21 (one session) and #22, closed #30.
	expect(control().props.counts).toEqual({ open: 1, merged: 4, all: 6 });
	// The Open list shows no archived row, and opening a filter changes no count.
	const sections = () => renderer!.root.findByType("SectionList" as never).props.sections as { key: string; data: { session: HostedSession }[] }[];
	expect(sections().flatMap((section) => section.data.map((item) => item.session.id))).toEqual(["mac"]);
	await act(async () => (control().props.onChange as (filter: string) => void)("all"));
	expect(control().props.counts).toEqual({ open: 1, merged: 4, all: 6 });
	expect(fixture.getArchivedPRSessions).toHaveBeenCalledTimes(2);
});

it("adds the closed PRs of ended sessions under All", async () => {
	fixture.hostStates = fixture.hostStates.map((host, index) => index === 0 ? { ...host, archive: { total: 5, byProject: {} } } : host);
	const ended = (id: string, number: number, state: "merged" | "closed"): HostedSession =>
		({ ...session("mac"), id, isTerminated: true, pr: undefined, prs: [{ number, url: `https://github.com/ao/test/pull/${number}`, state }] });
	fixture.getArchivedPRSessions.mockImplementation(async (_config: unknown, options: { prState: string }) => (
		options.prState === "closed"
			? { sessions: [ended("gave-up", 4, "closed")], nextCursor: null, total: 1 }
			: { sessions: [ended("shipped", 3, "merged")], nextCursor: null, total: 1 }
	));
	act(() => { renderer = create(<PRsScreen />); });
	const header = () => (renderer!.root.findByType("SectionList" as never).props.ListHeaderComponent as { props: { children: { type: unknown; props: Record<string, unknown> }[] } })
		.props.children.find((child) => child?.type === "PRFilterControl")!;
	await act(async () => (header().props.onChange as (filter: string) => void)("all"));
	expect(fixture.getArchivedPRSessions.mock.calls.map((call) => (call[1] as { prState: string }).prState).sort()).toEqual(["closed", "merged"]);
	const sections = renderer!.root.findByType("SectionList" as never).props.sections as { key: string; data: { session: HostedSession }[] }[];
	expect(sections.map((section) => section.key)).toEqual(["review", "merged", "closed"]);
	expect(sections.at(-1)?.data.map((item) => item.session.id)).toEqual(["gave-up"]);
	expect(header().props.counts).toMatchObject({ open: 2, merged: 1, all: 4 });
});

// With viewable-item reporting on, React Native runs the key extractor on
// section headers too; a row-only extractor crashed the page as it opened.
it("keys a section header as well as a row", () => {
	act(() => { renderer = create(<PRsScreen />); });
	const list = renderer!.root.findByType("SectionList" as never).props as {
		keyExtractor: (item: unknown, index: number) => string;
		sections: { key: string; data: unknown[] }[];
		onViewableItemsChanged?: unknown;
	};
	expect(list.onViewableItemsChanged).toBeDefined();
	const section = list.sections[0]!;
	expect(() => list.keyExtractor(section, 0)).not.toThrow();
	expect(list.keyExtractor(section.data[0], 0)).toBe("mac:same-project#7");
});
