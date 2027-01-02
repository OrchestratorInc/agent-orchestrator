import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardSession } from "./api";

const fixtures = vi.hoisted(() => ({ theme: new Proxy({}, { get: () => "#000000" }), archiveActive: [] as boolean[], issues: new Map<string, object>(), pending: [] as { hostId: string; error: string | null }[], retry: vi.fn() }));

vi.mock("expo-router", () => ({ useIsFocused: () => true, useFocusEffect: vi.fn(), useRouter: () => ({ push: vi.fn() }) }));

// A host stub: the list's props are what these tests read, not its rows.
vi.mock("react-native", () => ({
	Alert: { alert: vi.fn() }, AppState: { addEventListener: () => ({ remove: vi.fn() }) },
	FlatList: "FlatList", Platform: { OS: "android", select: (choices: Record<string, unknown>) => choices.android ?? choices.default },
	Pressable: "Pressable", RefreshControl: "RefreshControl",
	StyleSheet: { create: (styles: object) => styles, absoluteFill: {} }, Text: "Text", View: "View",
	useWindowDimensions: () => ({ fontScale: 1 }),
}));
vi.mock("react-native-reanimated", () => ({ LayoutAnimationConfig: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("react-native-keyboard-controller", () => ({
	useKeyboardState: (select: (state: { isVisible: boolean; height: number }) => unknown) => select({ isVisible: false, height: 0 }),
	useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaListener: "SafeAreaListener" }));
vi.mock("./orchestrator/useWorkerOwners", () => { const none = () => undefined; return { useWorkerOwners: () => none }; });
vi.mock("./orchestrator/useOrchestratorPresentation", () => { const nameOf = (project: { name: string }) => project.name; return { useOrchestratorNames: () => nameOf }; });
vi.mock("./store", () => ({ useApp: () => ({
	projects: [], allProjects: [], currentHostId: "mac", connection: "open", hostStates: [],
	kill: vi.fn(), renameWorker: vi.fn(), setWorkerPinned: vi.fn(), restore: vi.fn(), resumeAgent: vi.fn(),
}) }));
vi.mock("./ThemeProvider", () => ({
	useTheme: () => fixtures.theme,
	useThemedStyles: (factory: (theme: object) => object) => factory(fixtures.theme),
}));
vi.mock("./ui", () => ({ ListSectionHeader: "ListSectionHeader" }));
vi.mock("./worker-list-row", () => ({ WorkerListRow: "WorkerListRow" }));
vi.mock("./haptics", () => ({ haptics: { tap: vi.fn(), select: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("./AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("./Spinner", () => ({ Spinner: "Spinner" }));
vi.mock("./pressFeedback", () => ({ usePressFeedback: () => ({ android_ripple: undefined, pressed: {} }) }));
vi.mock("./refreshControlColors", () => ({ refreshControlColors: () => ({}) }));
vi.mock("./archived-worker-row", () => ({ ArchivedWorkerRow: "ArchivedWorkerRow" }));
// Inline archive only, as from a machine that still sends it with the poll.
vi.mock("./archive/useArchivedSessions", () => ({
	useArchivedSessions: (_sources: unknown, options: { inline: DashboardSession[]; active: boolean }) => (fixtures.archiveActive.push(options.active), {
		rows: options.inline, total: options.inline.length, loading: false, error: null, hasMore: false, pending: fixtures.pending, loadMore: vi.fn(), retry: fixtures.retry,
	}),
}));

vi.mock("./useMachineFreshness", () => ({ useMachineIssues: () => fixtures.issues }));

import { WorkerBoardList, type BoardRow } from "./worker-board-list";

let renderer: ReactTestRenderer;

function session(id: string, status: DashboardSession["status"]): DashboardSession {
	return {
		id, projectId: "project-1", status, mode: "chat", branch: null,
		issueId: null, issueTitle: null, userPrompt: null, displayName: null, summary: null,
		createdAt: "2026-10-09T00:00:00Z", lastActivityAt: "2026-10-09T00:00:00Z",
	};
}

function board(sessions: DashboardSession[], archiveFooter: boolean, query: string) {
	return <WorkerBoardList sessions={sessions} contentBottomInset={0} refreshing={false} onRefresh={() => {}}
		archiveFooter={archiveFooter} query={query} ListEmptyComponent={React.createElement("EmptyState")} />;
}

function render(sessions: DashboardSession[], { archiveFooter = true, query = "" } = {}) {
	act(() => { renderer = create(board(sessions, archiveFooter, query)); });
	return renderer.root.findByType("FlatList" as never);
}

// The FlatList is a host stub, so it never renders the header it was handed.
function headerTree() {
	const list = renderer.root.findByType("FlatList" as never);
	let header!: ReactTestRenderer;
	act(() => { header = create(list.props.ListHeaderComponent); });
	return header.root;
}

beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); fixtures.archiveActive = []; fixtures.issues = new Map(); fixtures.pending = []; fixtures.retry.mockClear(); });
afterEach(() => { act(() => renderer?.unmount()); vi.unstubAllGlobals(); });

describe("board with only archived workers", () => {
	// The Archive row was the board's only row, so the list was never empty and
	// its empty state never drew: a lone "Archive 8" at the top of a blank screen.
	it("shows the empty state, with Archive beneath it rather than as the only row", () => {
		const list = render([session("old-1", "terminated"), session("old-2", "terminated")]);
		expect(list.props.data).toEqual([]);
		expect(list.props.ListEmptyComponent).toBeUndefined();
		expect(list.props.ListHeaderComponentStyle).toEqual({ flexGrow: 1 });

		const header = headerTree();
		expect(header.findAllByType("EmptyState" as never)).toHaveLength(1);
		expect(header.findAllByProps({ accessibilityLabel: "Archive, 2 sessions" })).toHaveLength(1);
	});

	it("lists archived rows under the footer once Archive is opened", () => {
		render([session("old-1", "terminated"), session("old-2", "terminated")]);
		const toggle = headerTree().findByProps({ accessibilityLabel: "Archive, 2 sessions" });
		act(() => toggle.props.onPress());
		const data = renderer.root.findByType("FlatList" as never).props.data as BoardRow[];
		expect(data.map((row) => row.kind)).toEqual(["archived", "archived"]);
	});

	it("keeps Archive as an ordinary row below live workers", () => {
		const list = render([session("live", "working"), session("old", "terminated")]);
		const kinds = (list.props.data as BoardRow[]).map((row) => row.kind);
		expect(kinds.at(-1)).toBe("archive");
		expect(kinds).toContain("session");
		expect(list.props.ListHeaderComponentStyle).toBeUndefined();
		expect(list.props.ListEmptyComponent).not.toBeNull();
	});

	// A project page also renders this list, and its empty state says "No workers
	// yet": wrong under a project's history. Only the Workers tab opts in.
	it("keeps Archive as the only row on a board that does not opt in", () => {
		const list = render([session("old-1", "terminated"), session("old-2", "terminated")], { archiveFooter: false });
		expect((list.props.data as BoardRow[]).map((row) => row.kind)).toEqual(["archive"]);
		expect(list.props.ListHeaderComponent).toBeUndefined();
		expect(list.props.ListHeaderComponentStyle).toBeUndefined();
	});
});

describe("archive reads follow the Archive on screen", () => {
	const sessions = [session("live", "working"), session("old", "terminated")];
	const list = () => renderer.root.findByType("FlatList" as never);
	// The FlatList is a host stub: render the Archive row it was handed and press it.
	// The FlatList is a host stub: render the Archive row it was handed (or the
	// header, when Archive is the footer) and press it.
	const pressArchive = () => {
		const rows = list().props.data as BoardRow[];
		const index = rows.findIndex((row) => row.kind === "archive");
		const element = index >= 0 ? list().props.renderItem({ item: rows[index], index }) : list().props.ListHeaderComponent;
		let tree!: ReactTestRenderer;
		act(() => { tree = create(element); });
		const toggle = tree.root.findAll((node) => typeof node.props.onPress === "function" && String(node.props.accessibilityLabel ?? "").startsWith("Archive"))[0];
		act(() => toggle.props.onPress());
		act(() => tree.unmount());
	};

	// A board Archive left open kept reading and paging behind the search's
	// folded one.
	it("stops reading the board's open Archive while a search folds its own", () => {
		render(sessions);
		pressArchive();
		expect(fixtures.archiveActive.at(-1)).toBe(true);
		expect(list().props.onEndReached).toBeTypeOf("function");

		act(() => renderer.update(board(sessions, true, "old")));
		expect(fixtures.archiveActive.at(-1)).toBe(false);
		expect(list().props.onEndReached).toBeUndefined();

		pressArchive();
		expect(fixtures.archiveActive.at(-1)).toBe(true);
		expect(list().props.onEndReached).toBeTypeOf("function");

		act(() => renderer.update(board(sessions, true, "")));
		expect(fixtures.archiveActive.at(-1)).toBe(true);
	});
});

// A page that failed on its own waits for a tap: retried here, it failed again and looped for as long as the other machine stayed down.
it("loads a machine's failed archive page once when that machine is back, and never another's", () => {
	const board = () => <WorkerBoardList sessions={[]} contentBottomInset={0} refreshing={false} onRefresh={() => {}} />;
	const failed = "Couldn't load archived sessions.";
	fixtures.issues = new Map([["down", { kind: "unreachable", machine: "Studio" }]]);
	fixtures.pending = [{ hostId: "down", error: failed }];
	act(() => { renderer = create(board()); });
	for (const error of [failed, null, failed]) {
		fixtures.pending = [{ hostId: "up", error }, { hostId: "down", error: failed }];
		act(() => renderer.update(board()));
	}
	expect(fixtures.retry).not.toHaveBeenCalled();

	fixtures.issues = new Map();
	act(() => renderer.update(board()));
	act(() => renderer.update(board()));
	expect(fixtures.retry.mock.calls).toEqual([["down"]]);
});
