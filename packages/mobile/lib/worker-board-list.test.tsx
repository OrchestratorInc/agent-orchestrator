import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardSession } from "./api";
import { View } from "react-native";

const fixtures = vi.hoisted(() => ({
	platform: "ios",
	focused: true,
	anchored: [] as boolean[],
	scrollToOffset: vi.fn(),
	theme: new Proxy({}, { get: (_, key) => `#${String(key)}` }),
	storage: new Map<string, string>(),
}));

vi.mock("expo-device", () => ({ totalMemory: 16 * 1024 ** 3 }));
vi.mock("expo-router", async () => {
	const React = await import("react");
	return {
		useRouter: () => ({ push: vi.fn() }),
		useIsFocused: () => fixtures.focused,
		useFocusEffect: (effect: () => void | (() => void)) => React.useEffect(effect, [effect]),
	};
});
vi.mock("react-native", async () => {
	const React = await import("react");
	// Renders its rows, so the pill and the order are on screen, and hands its
	// ref the one imperative call the board makes.
	const FlatList = React.forwardRef(function FlatList(
		{ data, renderItem, ListHeaderComponent, ...props }: { data: unknown[]; renderItem(info: { item: unknown }): React.ReactNode; ListHeaderComponent?: React.ReactNode; renderScrollComponent?: unknown },
		ref,
	) {
		React.useImperativeHandle(ref, () => ({ scrollToOffset: fixtures.scrollToOffset }));
		React.useLayoutEffect(() => { fixtures.anchored.push(Boolean(props.renderScrollComponent)); });
		return React.createElement("FlatList", props, ListHeaderComponent, data.map((item, index) => React.createElement(React.Fragment, { key: index }, renderItem({ item }))));
	});
	return {
		Alert: { alert: vi.fn() },
		AppState: { addEventListener: () => ({ remove() {} }) },
		FlatList,
		Platform: { get OS() { return fixtures.platform; }, select: (choices: Record<string, unknown>) => choices[fixtures.platform] ?? choices.default },
		Pressable: "Pressable",
		RefreshControl: "RefreshControl",
		ScrollView: "ScrollView",
		StyleSheet: { create: (styles: object) => styles, absoluteFill: {} },
		Text: "Text",
		View: "View",
		useWindowDimensions: () => ({ fontScale: 1 }),
	};
});
vi.mock("react-native-reanimated", async () => {
	const React = await import("react");
	return { LayoutAnimationConfig: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children) };
});
vi.mock("react-native-keyboard-controller", () => ({
	useKeyboardState: (select: (state: { isVisible: boolean; height: number }) => unknown) => select({ isVisible: false, height: 0 }),
	useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaListener: "SafeAreaListener" }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
	getItem: async (key: string) => fixtures.storage.get(key) ?? null,
	setItem: async (key: string, value: string) => { fixtures.storage.set(key, value); },
} }));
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
vi.mock("./archive/useArchivedSessions", () => ({
	useArchivedSessions: () => ({ rows: [], total: 0, loading: false, error: null, hasMore: false, retry: vi.fn(), loadMore: vi.fn() }),
}));
vi.mock("./worker-list-row", () => ({ WorkerListRow: "WorkerListRow" }));
vi.mock("./archived-worker-row", () => ({ ArchivedWorkerRow: "ArchivedWorkerRow" }));
vi.mock("./AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("./Spinner", () => ({ Spinner: "Spinner" }));
vi.mock("./ui", () => ({ ListSectionHeader: "ListSectionHeader" }));
vi.mock("./haptics", () => ({ haptics: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("./pressFeedback", () => ({ usePressFeedback: () => ({ android_ripple: undefined, pressed: {} }) }));
vi.mock("./refreshControlColors", () => ({ refreshControlColors: () => ({}) }));

import { WorkerBoardList } from "./worker-board-list";
import { reselectBoardTab, useScrollToTopOnReselect } from "./boardTabReselect";
import { setSectionFolded } from "./boardSectionsStore";
import { LatticeActiveContext } from "./chat/latticeActivity";
import { fontScaleCap } from "./tokens";

let renderer: ReactTestRenderer;

function worker(id: string, lastEventAt: string, lastInteractionAt = lastEventAt): DashboardSession {
	return {
		id, projectId: "project-1", status: "working", mode: "chat", branch: null,
		issueId: null, issueTitle: null, userPrompt: null, displayName: null, summary: null,
		createdAt: "2026-11-01T00:00:00Z", lastActivityAt: lastEventAt, lastEventAt, lastInteractionAt,
	} as DashboardSession;
}

function board(sessions: DashboardSession[], props: Partial<Parameters<typeof WorkerBoardList>[0]> = {}) {
	return <WorkerBoardList sessions={sessions} contentBottomInset={0} contentInsetAdjustmentBehavior="automatic" refreshing={false} onRefresh={() => {}} {...props} />;
}

function shownOrder(): string[] {
	return renderer.root.findAllByType("WorkerListRow" as never).map((row) => row.props.session.id);
}

const older = worker("older", "2026-11-01T01:00:00Z");
const newer = worker("newer", "2026-11-01T02:00:00Z");

beforeEach(() => {
	fixtures.platform = "ios";
	fixtures.focused = true;
	fixtures.anchored.length = 0;
	fixtures.scrollToOffset.mockClear();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => {
	act(() => renderer?.unmount());
	vi.useRealTimers();
	// The folds are the phone's, kept for the life of the app: each case starts open.
	setSectionFolded("pinned", false);
	fixtures.storage.clear();
	vi.unstubAllGlobals();
});

describe("WorkerBoardList's pull to refresh", () => {
	const spinner = () => renderer.root.findByType("FlatList" as never).props.refreshControl.props;

	// UIKit already sets iOS's spinner under the large-title bar. An offset
	// moved it a whole header height lower, onto the rows, and it jumped as the
	// bar's height changed during the pull.
	it("leaves iOS's spinner where UIKit puts it, even under a clear header", () => {
		act(() => { renderer = create(board([older], { overlayTopInset: 152 })); });
		expect(spinner().progressViewOffset).toBeUndefined();
	});

	it("starts Android's spinner below the bar the list runs under", () => {
		fixtures.platform = "android";
		act(() => { renderer = create(board([older], { overlayTopInset: 80 })); });
		expect(spinner().progressViewOffset).toBe(80);
	});
});

it("expands Android's render window for a real fling despite a spurious first velocity", () => {
	fixtures.platform = "android";
	act(() => { renderer = create(board([older, newer])); });
	const list = () => renderer.root.findByType("FlatList" as never).props;
	const move = (y: number, velocity: number) => act(() => {
		list().onScroll({ nativeEvent: { contentOffset: { y }, velocity: { y: velocity } } });
	});
	const initial = list().windowSize;
	move(11.5, -261.54);
	move(90, 0.95);
	expect(list().windowSize).toBe(initial);
	move(25, -6.5);
	expect(list().windowSize).toBeGreaterThan(initial);
	act(() => { renderer.update(board([older], { identityKey: "filtered" })); });
	move(0, -25);
	expect(list().windowSize).toBe(initial);
});

it("keeps prepared rows across a tab switch only for the same large Android Workers board", () => {
	fixtures.platform = "android";
	const sessions = Array.from({ length: 64 }, (_, index) => ({ ...older, id: String(index) }));
	const page = (identityKey = "all") => board(sessions, { keepWarmOnBlur: true, identityKey });
	act(() => { renderer = create(page()); });
	const list = () => renderer.root.findByType("FlatList" as never).props;
	const initial = list().windowSize;
	act(() => { list().onScroll({ nativeEvent: { contentOffset: { y: 120 }, velocity: { y: 6 } } }); });
	const expanded = list().windowSize;
	expect(expanded).toBeGreaterThan(initial);
	fixtures.focused = false;
	act(() => { renderer.update(page()); });
	fixtures.focused = true;
	act(() => { renderer.update(page()); });
	expect(list().windowSize).toBe(expanded);
	act(() => { renderer.update(page("filtered")); });
	expect(list().windowSize).toBe(initial);
});

it("keeps a held Android drag active but recovers from a fling without momentum end", () => {
	fixtures.platform = "android";
	vi.useFakeTimers();
	const sessions = Array.from({ length: 64 }, (_, index) => ({ ...older, id: String(index) }));
	const header = <LatticeActiveContext.Consumer>{(active) => <View testID={active ? "playing" : "paused"} />}</LatticeActiveContext.Consumer>;
	act(() => { renderer = create(board(sessions, { keepWarmOnBlur: true, ListHeaderComponent: header })); });
	const list = () => renderer.root.findByType("FlatList" as never).props;
	const move = (y: number) => act(() => { list().onScroll({ nativeEvent: { contentOffset: { y } } }); });
	const initial = list().maxToRenderPerBatch;
	act(() => { list().onScrollBeginDrag(); });
	move(12);
	expect(renderer.root.findAllByProps({ testID: "paused" })).toHaveLength(1);
	expect(list().maxToRenderPerBatch).toBeLessThan(initial);
	act(() => { vi.advanceTimersByTime(150); });
	move(30);
	act(() => { vi.advanceTimersByTime(100); });
	expect(renderer.root.findAllByProps({ testID: "paused" })).toHaveLength(1);
	act(() => { vi.advanceTimersByTime(1000); });
	expect(renderer.root.findAllByProps({ testID: "paused" })).toHaveLength(1);
	move(48);
	act(() => { list().onScrollEndDrag({ nativeEvent: { contentOffset: { y: 48 } } }); });
	move(60);
	act(() => { vi.advanceTimersByTime(500); });
	expect(renderer.root.findAllByProps({ testID: "playing" })).toHaveLength(1);
	expect(list().maxToRenderPerBatch).toBe(initial);
});

describe("Workers tab reselect", () => {
	const list = () => renderer.root.findByType("FlatList" as never).props;
	const scroll = (y: number, event = "onScroll") => act(() => {
		list()[event]({ nativeEvent: { contentOffset: { y }, layoutMeasurement: { height: 600 } } });
	});
	const reselect = () => act(() => reselectBoardTab("(workers)"));

	it("jumps over a deep gap, catches up only on landing and lets the next drag take over", () => {
		fixtures.platform = "android";
		const listRef = { current: null };
		const animateReselect = { current: true };
		const sessions = Array.from({ length: 64 }, (_, index) => ({ ...older, id: String(index) }));
		function Workers({ rows }: { rows: DashboardSession[] }) {
			useScrollToTopOnReselect("(workers)", listRef, animateReselect);
			return board(rows, { listRef, animateReselect, keepWarmOnBlur: true });
		}
		act(() => { renderer = create(<Workers rows={sessions} />); });
		const original = shownOrder();
		const retained = list().initialNumToRender;
		scroll(1800);
		const dragBatch = list().maxToRenderPerBatch;
		reselect();
		expect(fixtures.scrollToOffset).toHaveBeenLastCalledWith({ offset: 0, animated: true });
		scroll(1801, "onMomentumScrollEnd");
		fixtures.focused = false;
		act(() => { renderer.update(<Workers rows={[newer, ...sessions]} />); });
		fixtures.focused = true;
		act(() => { renderer.update(<Workers rows={[newer, ...sessions]} />); });
		reselect();
		expect(fixtures.scrollToOffset).toHaveBeenLastCalledWith({ offset: 0, animated: false });
		expect(shownOrder()).toEqual(original);
		scroll(0);
		expect(shownOrder()).toEqual(["newer", ...original]);
		expect(list().initialNumToRender).toBe(retained);
		expect(list().maxToRenderPerBatch).toBe(8);
		act(() => { list().onScrollBeginDrag(); });
		scroll(45);
		expect(list().maxToRenderPerBatch).toBe(dragBatch);
		reselect();
		expect(fixtures.scrollToOffset).toHaveBeenLastCalledWith({ offset: 0, animated: true });
		expect(fixtures.scrollToOffset).toHaveBeenCalledTimes(3);
	});

	it("forgets the previous board's offset", () => {
		fixtures.platform = "android";
		const animateReselect = { current: true };
		act(() => { renderer = create(board([older], { animateReselect, identityKey: "all" })); });
		scroll(6000);
		expect(animateReselect.current).toBe(false);
		act(() => { renderer.update(board([newer], { animateReselect, identityKey: "other" })); });
		expect(animateReselect.current).toBe(true);
	});

	it("leaves deep iOS returns alone", () => {
		const animateReselect = { current: true };
		act(() => { renderer = create(board([older], { animateReselect })); });
		scroll(6000);
		expect(animateReselect.current).toBe(true);
	});
});

describe("WorkerBoardList's order", () => {
	it.each(["Pinned", "Needs you"])("does not follow Android's clipped anchor into %s", (section) => {
		fixtures.platform = "android";
		const sessions = Array.from({ length: 64 }, (_, index) => ({ ...older, id: String(index) }));
		const page = (rows: DashboardSession[]) => board(rows, { ListHeaderComponent: <View /> });
		const list = () => renderer.root.findByType("FlatList" as never).props;
		act(() => { renderer = create(page(sessions)); });
		act(() => { list().onScroll({ nativeEvent: { contentOffset: { y: 2010 } } }); });
		const original = shownOrder();
		const visible = original.slice(25, 36);
		const anchor = visible[list().renderScrollComponent({}).props.maintainVisibleContentPosition.minIndexForVisible];
		const change = section === "Pinned" ? { isPinned: true } : { status: "needs_input" as const };
		const moved = sessions.map((row) => row.id === anchor ? { ...row, ...change } : row);
		fixtures.anchored.length = 0;
		act(() => { renderer.update(page(moved)); });
		expect(shownOrder()[0]).toBe(anchor);
		expect(fixtures.anchored[0]).toBe(false);
		expect(fixtures.anchored.at(-1)).toBe(true);
		const arrival = { ...newer, isPinned: true };
		act(() => { renderer.update(page([arrival, ...moved])); });
		expect(fixtures.anchored.at(-1)).toBe(true);
		expect(shownOrder()).toEqual([arrival.id, anchor, ...original.filter((id) => id !== anchor)]);
	});

	it("keeps Android's reading position through arrivals while applying edits and removals, then catches up at the top", () => {
		fixtures.platform = "android";
		const list = () => renderer.root.findByType("FlatList" as never).props;
		const scroll = (y: number) => act(() => {
			list().onScroll({ nativeEvent: { contentOffset: { y } } });
		});
		const arrival = worker("arrival", "2026-11-01T04:00:00Z");
		const edited = { ...older, displayName: "Revised", lastInteractionAt: "2026-11-01T03:00:00Z" };
		const header = { ListHeaderComponent: <View /> };
		act(() => { renderer = create(board([older, newer], header)); });
		expect(list().renderScrollComponent).toBeUndefined();
		scroll(850);
		expect(list().maintainVisibleContentPosition).toBeUndefined();
		expect(list().renderScrollComponent({}).props.maintainVisibleContentPosition).toEqual({ minIndexForVisible: 2 });
		act(() => { renderer.update(board([arrival, edited, newer], header)); });
		expect(shownOrder()).toEqual(["newer", "older"]);
		expect(renderer.root.findAllByType("WorkerListRow" as never)[1].props.session.displayName).toBe("Revised");
		const history = worker("history", "2026-11-01T00:00:00Z");
		act(() => { renderer.update(board([arrival, edited, history], header)); });
		expect(shownOrder()).toEqual(["older", "history"]);
		const updatedHistory = { ...history, lastInteractionAt: "2026-11-01T05:00:00Z" };
		act(() => { renderer.update(board([arrival, edited, updatedHistory], header)); });
		expect(shownOrder()).toEqual(["older", "history"]);
		scroll(0);
		expect(list().renderScrollComponent).toBeUndefined();
		expect(shownOrder()).toEqual(["history", "arrival", "older"]);
	});

	it("keeps a worker in place for its own activity and moves it for a new message, with no pill", () => {
		act(() => { renderer = create(board([older, newer])); });
		expect(shownOrder()).toEqual(["newer", "older"]);
		act(() => { renderer.update(board([worker("older", "2026-11-01T03:00:00Z", "2026-11-01T01:00:00Z"), newer])); });
		expect(shownOrder()).toEqual(["newer", "older"]);
		act(() => { renderer.update(board([worker("older", "2026-11-01T03:00:00Z", "2026-11-01T04:00:00Z"), newer])); });
		expect(shownOrder()).toEqual(["older", "newer"]);
		expect(renderer.root.findAllByType("Pressable" as never).some((node) => String(node.props.accessibilityLabel).includes("updated"))).toBe(false);
	});
});

describe("WorkerBoardList's Pinned section", () => {
	const pinnedWorker = (id: string, at: string) => ({ ...worker(id, at), isPinned: true, pinnedAt: at }) as DashboardSession;
	const pinA = pinnedWorker("pin-a", "2026-11-01T05:00:00Z");
	const pinB = pinnedWorker("pin-b", "2026-11-01T06:00:00Z");
	const headers = () => renderer.root.findAllByType("ListSectionHeader" as never);
	const header = (label: string) => headers().find((node) => node.props.label === label);
	const rowFor = (id: string) => renderer.root.findAllByType("WorkerListRow" as never).find((row) => row.props.session.id === id);

	it("folds and unfolds from its header, the same way however often it is toggled", () => {
		act(() => { renderer = create(board([pinA, pinB, older, newer])); });
		const openOrder = shownOrder();
		expect(openOrder).toEqual(expect.arrayContaining(["pin-a", "pin-b", "older", "newer"]));
		for (let i = 0; i < 25; i++) {
			act(() => header("Pinned")!.props.onToggle());
			expect(header("Pinned")!.props.open).toBe(false);
			expect(shownOrder()).toEqual(openOrder.filter((id) => !id.startsWith("pin-")));
			act(() => header("Pinned")!.props.onToggle());
			expect(header("Pinned")!.props.open).toBe(true);
			expect(shownOrder()).toEqual(openOrder);
		}
	});

	it("leaves the other live sections without a toggle", () => {
		act(() => { renderer = create(board([pinA, older])); });
		for (const node of headers()) {
			if (node.props.label !== "Pinned") expect(node.props.onToggle).toBeUndefined();
		}
	});

	// A worker pinned into a folded section would vanish from the board, with
	// nothing on screen saying where it went.
	it("opens again when a worker is pinned while it is folded", async () => {
		act(() => { renderer = create(board([pinA, older])); });
		act(() => header("Pinned")!.props.onToggle());
		expect(header("Pinned")!.props.open).toBe(false);
		await act(async () => { await rowFor("older")!.props.onSetPinned(true); });
		expect(header("Pinned")!.props.open).toBe(true);
	});

	it("stays folded when the board is rebuilt, as after a relaunch", async () => {
		act(() => { renderer = create(board([pinA, older])); });
		act(() => header("Pinned")!.props.onToggle());
		act(() => renderer.unmount());
		act(() => { renderer = create(board([pinA, older])); });
		expect(header("Pinned")!.props.open).toBe(false);
		expect(shownOrder()).toEqual(["older"]);
		await act(async () => { await Promise.resolve(); });
		expect(fixtures.storage.get("ao.boardSections")).toBe(JSON.stringify(["pinned"]));
	});

	// One choice for the phone, like desktop's sidebar sections: a project's page
	// folds Pinned the same way the Workers tab does.
	it("stays folded when the board moves to another set of workers", () => {
		act(() => { renderer = create(board([pinA, older], { identityKey: "all" })); });
		act(() => header("Pinned")!.props.onToggle());
		act(() => { renderer.update(board([pinB, newer], { identityKey: "project-2" })); });
		expect(header("Pinned")!.props.open).toBe(false);
		expect(shownOrder()).toEqual(["newer"]);
	});

	it("stays folded when a worker is unpinned", async () => {
		act(() => { renderer = create(board([pinA, pinB, older])); });
		act(() => header("Pinned")!.props.onToggle());
		act(() => { renderer.update(board([pinA, pinB, older])); });
		expect(header("Pinned")!.props.open).toBe(false);
		await act(async () => { await rowFor("older")!.props.onSetPinned(false); });
		expect(header("Pinned")!.props.open).toBe(false);
	});
});
