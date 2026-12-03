import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardSession } from "./api";
import { View } from "react-native";

const fixtures = vi.hoisted(() => ({
	platform: "ios",
	scrollToOffset: vi.fn(),
	theme: new Proxy({}, { get: (_, key) => `#${String(key)}` }),
	storage: new Map<string, string>(),
	hostStates: [] as Array<{ hostId: string; connection: "open" | "connecting" | "closed"; loading: boolean; error: string | null; errorStatus?: number | null; lastSyncAt: number; rowsState?: "live" | "saved" | "suspended" }>,
	phoneOffline: false,
}));

vi.mock("expo-router", async () => {
	const React = await import("react");
	return {
		useRouter: () => ({ push: vi.fn() }),
		useFocusEffect: (effect: () => void | (() => void)) => React.useEffect(effect, [effect]),
	};
});
vi.mock("react-native", async () => {
	const React = await import("react");
	// Renders its rows, so the pill and the order are on screen, and hands its
	// ref the one imperative call the board makes.
	const FlatList = React.forwardRef(function FlatList(
		{ data, renderItem, ListHeaderComponent, ...props }: { data: unknown[]; renderItem(info: { item: unknown }): React.ReactNode; ListHeaderComponent?: React.ReactNode },
		ref,
	) {
		React.useImperativeHandle(ref, () => ({ scrollToOffset: fixtures.scrollToOffset }));
		return React.createElement("FlatList", props, ListHeaderComponent, data.map((item, index) => React.createElement(React.Fragment, { key: index }, renderItem({ item }))));
	});
	return {
		Alert: { alert: vi.fn() },
		AppState: { addEventListener: () => ({ remove() {} }) },
		FlatList,
		Platform: { get OS() { return fixtures.platform; }, select: (choices: Record<string, unknown>) => choices[fixtures.platform] ?? choices.default },
		Pressable: "Pressable",
		RefreshControl: "RefreshControl",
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
vi.mock("react-native-safe-area-context", () => ({ SafeAreaListener: "SafeAreaListener" }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
	getItem: async (key: string) => fixtures.storage.get(key) ?? null,
	setItem: async (key: string, value: string) => { fixtures.storage.set(key, value); },
} }));
vi.mock("./store", () => ({ useApp: () => ({
	projects: [], allProjects: [], currentHostId: "mac", connection: "open", hostStates: fixtures.hostStates,
	phoneOffline: fixtures.phoneOffline, phoneNetwork: { connected: !fixtures.phoneOffline, internet: !fixtures.phoneOffline },
	getPrimaryLastSyncAt: () => undefined,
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

import { updatesPillTop, WorkerBoardList } from "./worker-board-list";
import { setSectionFolded } from "./boardSectionsStore";
import { fontScaleCap } from "./tokens";

let renderer: ReactTestRenderer;

function worker(id: string, lastEventAt: string): DashboardSession {
	return {
		id, projectId: "project-1", status: "working", mode: "chat", branch: null,
		issueId: null, issueTitle: null, userPrompt: null, displayName: null, summary: null,
		createdAt: "2026-11-01T00:00:00Z", lastActivityAt: lastEventAt, lastEventAt,
	} as DashboardSession;
}

function board(sessions: DashboardSession[], props: Partial<Parameters<typeof WorkerBoardList>[0]> = {}) {
	return <WorkerBoardList sessions={sessions} contentBottomInset={0} contentInsetAdjustmentBehavior="automatic" refreshing={false} onRefresh={() => {}} {...props} />;
}

function shownOrder(): string[] {
	return renderer.root.findAllByType("WorkerListRow" as never).map((row) => row.props.session.id);
}

function pill() {
	return renderer.root.findAllByType("Pressable" as never).find((node) => String(node.props.accessibilityLabel).endsWith("Show latest."));
}

const older = worker("older", "2026-11-01T01:00:00Z");
const newer = worker("newer", "2026-11-01T02:00:00Z");

/** Mounts the board, then lets the older worker take news while it is held. */
function holdNews(props: Partial<Parameters<typeof WorkerBoardList>[0]> = {}) {
	act(() => { renderer = create(board([older, newer], props)); });
	act(() => { renderer.update(board([worker("older", "2026-11-01T03:00:00Z"), newer], props)); });
}

beforeEach(() => {
	fixtures.platform = "ios";
	fixtures.hostStates = [];
	fixtures.phoneOffline = false;
	fixtures.scrollToOffset.mockClear();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => {
	act(() => renderer?.unmount());
	// The folds are the phone's, kept for the life of the app: each case starts open.
	setSectionFolded("pinned", false);
	fixtures.storage.clear();
	vi.unstubAllGlobals();
});

describe("updatesPillTop", () => {
	it("keeps the pill below whichever is lower: the header's bottom or the bar", () => {
		expect(updatesPillTop({ overlayTopInset: 116, headerHeight: 52, scrollY: -116 })).toBe(176);
		expect(updatesPillTop({ overlayTopInset: 116, headerHeight: 52, scrollY: 200 })).toBe(124);
		expect(updatesPillTop({ overlayTopInset: 0, headerHeight: 0, scrollY: 0 })).toBe(8);
	});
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

describe("WorkerBoardList's updated pill", () => {
	it("holds the order behind the pill until it is tapped", () => {
		holdNews();
		expect(shownOrder()).toEqual(["newer", "older"]);
		expect(pill()?.props.accessibilityLabel).toBe("1 updated. Show latest.");
		act(() => pill()!.props.onPress());
		expect(shownOrder()).toEqual(["older", "newer"]);
		expect(pill()).toBeUndefined();
	});

	// At rest the pill sits on the first section header, which folds when it is
	// Pinned: a touch margin past the capsule took header taps that missed it.
	it("takes only the taps that land on the capsule", () => {
		holdNews();
		expect(pill()!.props.hitSlop).toBeUndefined();
	});

	// Uncapped, the largest text size grew it to 263pt wide, over the "Pinned"
	// label and chevron it rests beside.
	it("caps its label's text size as a pill, like the section label beside it", () => {
		holdNews();
		const label = pill()!.findByType("Text" as never);
		expect(label.props.maxFontSizeMultiplier).toBe(fontScaleCap.chrome);
	});

	it("scrolls to the top on a page that passes no list ref, as a project's page does", () => {
		fixtures.platform = "android";
		holdNews();
		act(() => pill()!.props.onPress());
		expect(fixtures.scrollToOffset).toHaveBeenCalledTimes(1);
		expect(fixtures.scrollToOffset).toHaveBeenCalledWith({ offset: 0, animated: false });
	});

	it("scrolls iOS's inset list to where it rests under a clear header, not under the bar", () => {
		holdNews();
		const listener = renderer.root.findByType("SafeAreaListener" as never);
		act(() => listener.props.onChange({ insets: { top: 116, bottom: 83 }, frame: { height: 852 } }));
		expect(renderer.root.findByType("FlatList" as never).props.scrollToOverflowEnabled).toBe(true);
		act(() => pill()!.props.onPress());
		expect(fixtures.scrollToOffset).toHaveBeenCalledWith({ offset: -116, animated: false });
	});

	// #7982: the pill sat at the bar's bottom, which is where the machine chip
	// row rests under the large title, and hid the chosen machine.
	describe("placement", () => {
		const top = () => [pill()!.props.style({ pressed: false })].flat().find((style: { top?: number }) => style && style.top !== undefined)?.top;
		const header = <View testID="chips" />;
		const scroll = (y: number) => act(() => renderer.root.findByType("FlatList" as never).props.onScroll({ nativeEvent: { contentOffset: { y } } }));
		const layoutHeader = (height: number) => act(() => renderer.root.findByProps({ testID: "chips" }).parent!.props.onLayout({ nativeEvent: { layout: { height } } }));

		it("rests below iOS's header rows, not over the chips under the large title", () => {
			holdNews({ overlayTopInset: 116, ListHeaderComponent: header });
			act(() => renderer.root.findByType("SafeAreaListener" as never).props.onChange({ insets: { top: 116, bottom: 83 }, frame: { height: 852 } }));
			layoutHeader(52);
			expect(top()).toBe(116 + 52 + 8);
		});

		it("follows the header up as the list scrolls, then stays below the bar", () => {
			holdNews({ overlayTopInset: 116, ListHeaderComponent: header });
			layoutHeader(52);
			scroll(-116 + 30);
			expect(top()).toBe(116 + 52 - 30 + 8);
			scroll(400);
			expect(top()).toBe(116 + 8);
		});

		it("rests below Android's header, whose bar spacer is inside it", () => {
			fixtures.platform = "android";
			holdNews({ overlayTopInset: 64, ListHeaderComponent: header });
			layoutHeader(64 + 52);
			expect(top()).toBe(64 + 52 + 8);
		});

		it("sits just below the bar when the page has no header rows", () => {
			holdNews({ overlayTopInset: 116 });
			expect(top()).toBe(116 + 8);
		});
	});

	it("scrolls once per tap and never again on a later re-sort", () => {
		holdNews();
		act(() => pill()!.props.onPress());
		expect(fixtures.scrollToOffset).toHaveBeenCalledTimes(1);
		// More news, accepted in place by the next poll: a new snapshot, no tap.
		act(() => { renderer.update(board([worker("older", "2026-11-01T04:00:00Z"), newer])); });
		expect(fixtures.scrollToOffset).toHaveBeenCalledTimes(1);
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

describe("WorkerBoardList's row freshness", () => {
	const hosted = (id: string, hostId: string) => ({ ...worker(id, "2026-11-01T01:00:00Z"), hostId } as DashboardSession);
	const freshnessFor = (id: string) => renderer.root.findAllByType("WorkerListRow" as never).find((row) => row.props.session.id === id)?.props.rowFreshness;

	it("marks cold-start saved, suspended, lagging, and offline rows non-live until a fresh poll answers", () => {
		const now = Date.now();
		fixtures.hostStates = [
			{ hostId: "saved-mac", connection: "connecting", loading: true, error: null, lastSyncAt: now - 5_000, rowsState: "saved" },
			{ hostId: "resumed-mac", connection: "open", loading: false, error: null, lastSyncAt: now - 5_000, rowsState: "suspended" },
			{ hostId: "lagging-mac", connection: "open", loading: false, error: null, lastSyncAt: now - 5 * 60_000, rowsState: "suspended" },
			{ hostId: "live-mac", connection: "open", loading: false, error: null, lastSyncAt: now - 1_000, rowsState: "live" },
		];
		const rows = [
			hosted("s-saved", "saved-mac"),
			hosted("s-resumed", "resumed-mac"),
			hosted("s-lagging", "lagging-mac"),
			hosted("s-live", "live-mac"),
		];
		act(() => { renderer = create(board(rows)); });
		expect(freshnessFor("s-saved")).toBe("stale");
		expect(freshnessFor("s-resumed")).toBe("unverified");
		expect(freshnessFor("s-lagging")).toBe("stale");
		expect(freshnessFor("s-live")).toBe("live");

		// Phone offline marks every row stale even while machine chips stay neutral.
		fixtures.phoneOffline = true;
		act(() => { renderer.update(board(rows)); });
		expect(freshnessFor("s-live")).toBe("stale");
	});
});
