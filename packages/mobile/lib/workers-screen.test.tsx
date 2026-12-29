import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardSession } from "./api";
import { hostedProjectKey, type HostedProject } from "./hostedRows";
import type { HostSnapshot } from "./otherHosts";

const fixtures = vi.hoisted(() => {
	const push = vi.fn(), navigate = vi.fn();
	return {
		scrollToOffset: vi.fn(),
		platform: "ios",
		back: new Set<() => boolean>(),
		focused: true,
		keyboardUp: false,
		headerHeight: 155,
		navigation: { setOptions: vi.fn() },
		hostStates: [] as HostSnapshot[],
		projects: [] as HostedProject[],
		refreshAll: vi.fn(async () => {}),
		refreshHost: vi.fn(async (_hostId: string) => {}),
		getArchivedSessions: vi.fn(async () => ({ sessions: [], nextCursor: null })),
		select: vi.fn(),
		showMenu: vi.fn(),
		push,
		navigate,
		// expo-router's router is one object for the app's lifetime.
		router: { push, navigate },
		configured: true,
		connection: "open" as "open" | "closed",
		cloudSessionsLoaded: false,
		cloudSessionsError: null as string | null,
		error: null as string | null,
		cloud: null as null | { hostId: string; name: string; appearance: { symbol: string }; connection: "open"; projects: []; sessions: []; orchestrators: [] },
		notificationsUnread: 0,
		stripOrderLoaded: true,
		sharedEntries: [] as unknown[],
		theme: new Proxy({}, { get: (_, key) => `#${String(key)}` }),
	};
});

vi.mock("expo-router", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		useRouter: () => fixtures.router,
		useNavigation: () => fixtures.navigation,
		// Focused for the whole of a test: the effect runs once, as on mount.
		useFocusEffect: (effect: () => void | (() => void)) => React.useEffect(() => fixtures.focused ? effect() : undefined, [effect, fixtures.focused]),
		Stack: {
			SearchBar: host("StackSearchBar"),
			Toolbar: Object.assign(host("StackToolbar"), {
				Button: host("StackToolbarButton"),
				Badge: host("StackToolbarBadge"),
				Menu: host("StackToolbarMenu"),
				MenuAction: host("StackToolbarMenuAction"),
			}),
		},
	};
});
vi.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => fixtures.headerHeight }));
vi.mock("react-native", () => ({
	ActivityIndicator: "ActivityIndicator", FlatList: "FlatList", ScrollView: "ScrollView", View: "View", Text: "Text", TextInput: "TextInput", Pressable: "Pressable", Platform: { get OS() { return fixtures.platform; } },
	useWindowDimensions: () => ({ fontScale: 1 }),
	Keyboard: { dismiss: vi.fn(), isVisible: () => fixtures.keyboardUp }, StyleSheet: { create: (styles: object) => styles },
	BackHandler: { addEventListener: (_event: string, handler: () => boolean) => { fixtures.back.add(handler); return { remove: () => fixtures.back.delete(handler) }; } },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
// The board's expired-session banner is under test in AccountExpiredBanner.test.tsx.
vi.mock("./AccountExpiredBanner", () => ({ AccountExpiredBanner: "AccountExpiredBanner" }));
vi.mock("./experiments/store", () => ({ useExperiment: () => false }));
vi.mock("./orchestrator/useLatestMessages", () => ({ useReadLatestMessages: () => {} }));
vi.mock("./orchestrator/useOrchestratorPresentation", () => { const nameOf = (project: { name: string }) => project.name; return { ORCHESTRATOR_V2_EXPERIMENT: "orchestrator-v2", useOrchestratorNames: () => nameOf }; });
vi.mock("./orchestrator/useProjectWords", async () => { const { PROJECT_WORDS } = await import("./orchestrator/words"); return { useProjectWords: () => PROJECT_WORDS, useFleetProjectWords: () => PROJECT_WORDS }; });
vi.mock("./haptics", () => ({ haptics: { tap: vi.fn(), select: fixtures.select } }));
vi.mock("./icons", () => ({ Feather: "Feather" }));
vi.mock("react-native-svg", () => ({ default: "Svg", Path: "Path", Rect: "Rect" }));
vi.mock("@expo/ui/community/menu", async () => {
	const React = await import("react");
	return { MenuView: React.forwardRef(function MenuView({ children, ...props }: { children?: React.ReactNode }, ref) {
		React.useImperativeHandle(ref, () => ({ show: fixtures.showMenu }));
		return React.createElement("MenuView", props, children);
	}) };
});
// vitest resolves the iOS helper; Metro hands Android the drawable variant.
vi.mock("./machine-menu-image", async (importOriginal) => {
	const real = await importOriginal<typeof import("./machine-menu-image")>();
	return { machineMenuImage: (symbol: Parameters<typeof real.machineMenuImage>[0]) => fixtures.platform === "android" ? `drawable:${symbol}` : real.machineMenuImage(symbol) };
});
// The machine chips are tested on their own (worker-environment-filter.test and
// its Android twin); here they are a host whose props are the board's wiring.
vi.mock("./worker-environment-filter", () => ({ WorkerEnvironmentFilter: "WorkerEnvironmentFilter" }));
// The picker is a SwiftUI menu or a Compose dropdown, tested in environment-picker.test.
vi.mock("./environment-picker", () => ({ EnvironmentPicker: "EnvironmentPicker" }));
vi.mock("./cloud/CloudProvider", () => ({ useCloud: () => ({
	status: fixtures.cloud ? "ready" : "signed-out", notificationsUnread: 0,
	sessionsLoaded: fixtures.cloudSessionsLoaded, sessionsError: fixtures.cloudSessionsError,
	refreshSessions: async () => {}, watch: () => () => {},
}) }));
vi.mock("./cloud/useSharedProjects", () => ({ useSharedProjects: () => ({ entries: fixtures.sharedEntries, loaded: true, error: null }) }));
vi.mock("./store", () => ({ useApp: () => ({
	configured: fixtures.configured, configResolved: true, connection: fixtures.connection, loading: false, error: fixtures.error, cloud: fixtures.cloud,
	config: { hostId: "mac" }, configForHost: (hostId: string) => ({ hostId }),
	refreshAll: fixtures.refreshAll, refreshHost: fixtures.refreshHost,
	allSessions: fixtures.hostStates.flatMap((host) => host.sessions.map((session) => ({ ...session, hostId: host.hostId }))), allProjects: fixtures.projects,
	hostStates: fixtures.hostStates, notificationsUnread: fixtures.notificationsUnread,
	phoneNetwork: { connected: true, internet: true },
}) }));
vi.mock("./FreshnessLine", () => ({ FreshnessLine: "FreshnessLine" }));
vi.mock("./orchestrator-strip", () => ({ OrchestratorStrip: "OrchestratorStrip" }));
vi.mock("./stripOrder", () => ({ useStripOrderLoaded: () => fixtures.stripOrderLoaded }));
vi.mock("./useOrchestratorLauncher", () => ({ useOrchestratorLauncher: () => ({ busyProjects: new Set(), openOrchestrator: vi.fn(), openSession: vi.fn() }) }));
vi.mock("./useMachineFreshness", () => ({ useMachineFreshness: () => new Map() }));
vi.mock("./useBoardFailure", () => ({ useBoardFailure: () => ({ icon: "wifi-off", title: "Can't connect", hint: "Try again" }), useBoardFailureKind: () => "unreachable" }));
vi.mock("./UnpairedState", () => ({ UnpairedState: "UnpairedState" }));
vi.mock("./ThemeProvider", () => ({
	useTheme: () => fixtures.theme,
	useThemeState: () => ({ scheme: "dark" }),
	useThemedStyles: (factory: (theme: object) => object) => factory(fixtures.theme),
}));
vi.mock("./ui", async () => {
	const React = await import("react");
	return {
		Button: "Button",
		EmptyState: (props: { action?: React.ReactNode }) => React.createElement("EmptyState", props, props.action),
	};
});
vi.mock("./worker-board-list", async () => {
	const React = await import("react");
	return { WorkerBoardList: ({ ListHeaderComponent, ListEmptyComponent, ...props }: { ListHeaderComponent: React.ReactNode; ListEmptyComponent: React.ReactNode; sessions: unknown[]; listRef?: { current: unknown } }) => {
		if (props.listRef) props.listRef.current = { scrollToOffset: fixtures.scrollToOffset };
		return React.createElement("WorkerBoardList", props, ListHeaderComponent, props.sessions.length === 0 ? ListEmptyComponent : null);
	} };
});
// The real one draws nothing on iOS; this stands in for Android's FAB on both.
vi.mock("./workers-idle-state", () => ({ WorkersIdleState: "WorkersIdleState" }));
// Every archive page read goes through this; the screen itself must make none.
vi.mock("./api", () => ({ getArchivedSessions: fixtures.getArchivedSessions }));
vi.mock("./frost", () => ({
	useTabBarFrost: () => ({ inset: 0, frost: null }),
	Frost: "Frost", FROST_TAIL: 56, frostStops: () => [], pillFrostStops: () => [],
}));
// As the real hook places the title's accessory: back to the page on iOS,
// pinned under the bar (inside the edge) on Android.
vi.mock("./largeTitle", async () => {
	const React = await import("react");
	return {
		useLargeTitle: (_title: string, onScroll?: unknown, options?: { accessory?: React.ReactNode; backdrop?: string }) => fixtures.platform === "android"
			? { header: null, edge: React.createElement("LargeTitleEdge", { backdrop: options?.backdrop }, options?.accessory), onScroll, topInset: 0, accessory: null }
			: { header: null, edge: null, onScroll, topInset: 0, accessory: options?.accessory ?? null },
	};
});
vi.mock("./RouteErrorBoundary", () => ({ RouteErrorBoundary: () => null }));

import { startNewTask } from "./newTaskAction";
import FleetScreen from "../app/(tabs)/(workers)/index";
import { WorkerBoardList } from "./worker-board-list";
import { SEARCH_KEYBOARD_RETRY_MS } from "./worker-search-bar";
import { WorkerEnvironmentFilter } from "./worker-environment-filter";
import { ALL_WORKER_ENVIRONMENTS } from "./worker-controls";

let renderer: ReactTestRenderer;

function toolbar(placement: "left" | "right"): ReactTestInstance | undefined {
	return renderer.root.findAllByType("StackToolbar" as never).find((node) => node.props.placement === placement);
}
/** The filter menu: it leads the bar on both platforms. */
function filterMenu(): ReactTestInstance {
	const bar = toolbar("left")!;
	// Depth first, so the root menu comes before the submenus inside it.
	return bar.findAllByType("StackToolbarMenu" as never)[0];
}
/** The machine chips over the board: the one place to choose a machine. */
function chips(): ReactTestInstance {
	return renderer.root.findByType(WorkerEnvironmentFilter);
}
function chooseMachine(name: string) {
	const strip = chips();
	const id = name === "All machines" ? ALL_WORKER_ENVIRONMENTS : strip.props.environments.find((environment: { name: string }) => environment.name === name)?.id;
	if (!id) throw new Error(`No "${name}" chip`);
	act(() => strip.props.onSelectEnvironment(id));
}
function choices(menu: ReactTestInstance): ReactTestInstance[] {
	return menu.findAllByType("StackToolbarMenuAction" as never).filter((node) => node.props.children !== "Search");
}
/** The board's search field, there only while a search is open. */
function searchField(): ReactTestInstance | undefined {
	return renderer.root.findAllByType("TextInput" as never).find((node) => node.props.testID === "worker-search-field");
}
/** The open search's spacer laying out, as it does once it has its place in the list. */
function layOutSearch() {
	act(() => renderer.root.findByProps({ testID: "worker-search-spacer" }).props.onLayout());
}
function searchAction(): ReactTestInstance {
	return filterMenu().findAllByType("StackToolbarMenuAction" as never).find((node) => node.props.children === "Search")!;
}
function choose(menu: ReactTestInstance, label: string) {
	const action = choices(menu).find((node) => node.props.children === label);
	if (!action) throw new Error(`No "${label}" in ${choices(menu).map((node) => node.props.children).join(", ")}`);
	act(() => action.props.onPress());
}
function selectedEnvironment(): string | undefined {
	const strip = chips();
	const id = strip.props.selectedEnvironmentId;
	return id === ALL_WORKER_ENVIRONMENTS ? "All machines" : strip.props.environments.find((environment: { id: string }) => environment.id === id)?.name;
}
function selectWindows() {
	act(() => { renderer = create(<FleetScreen />); });
	chooseMachine("Windows");
}
function emptyState() {
	const status = renderer.root.findAllByProps({ testID: "worker-machine-status" })[0];
	return status ? { props: { title: status.props.accessibilityLabel, message: renderer.root.findByProps({ testID: "worker-machine-hint" }).props.children } } : renderer.root.findByType("EmptyState" as never);
}

function session(id: string): DashboardSession {
	return {
		id, projectId: "project-1", status: "idle", mode: "chat", branch: null,
		issueId: null, issueTitle: null, userPrompt: null, displayName: null, summary: null,
		createdAt: "2026-10-09T00:00:00Z", lastActivityAt: "2026-10-09T00:00:00Z",
	};
}
// A machine's connection as the store publishes it: the reach the screen reads,
// with the `connection` and `loading` derived from it.
const CONNECTED = { reach: { phase: "connected", attempting: false }, connection: "open", loading: false } as const;
const CONNECTING = { reach: { phase: "connecting", attempting: true }, connection: "connecting", loading: true } as const;
const OFFLINE = { reach: { phase: "offline", attempting: false }, connection: "closed", loading: false } as const;
const RETRYING = { reach: { phase: "offline", attempting: true }, connection: "closed", loading: false } as const;
function snapshot(patch: Partial<HostSnapshot>): HostSnapshot {
	return {
		hostId: "windows", name: "Windows", appearance: { symbol: "desktop" },
		endpoints: [], config: null, ...OFFLINE, error: "Host is unreachable", errorStatus: null,
		projects: [], projectsKnown: false, sessions: [], orchestrators: [], orchestratorId: null,
		stats: {}, notificationsUnread: 0, lastSyncAt: 0, ...patch,
	};
}
function project(id: string, name: string, hostId: string, hostName: string): HostedProject {
	return { id, name, hostId, hostName } as HostedProject;
}

beforeEach(() => {
	fixtures.platform = "ios";
	fixtures.focused = true;
	fixtures.keyboardUp = false;
	fixtures.configured = true;
	fixtures.connection = "open";
	fixtures.error = null;
	fixtures.cloud = null;
	fixtures.stripOrderLoaded = true;
	fixtures.cloudSessionsLoaded = false;
	fixtures.cloudSessionsError = null;
	fixtures.notificationsUnread = 0;
	fixtures.projects = [];
	fixtures.sharedEntries = [];
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.refreshAll.mockClear();
	fixtures.scrollToOffset.mockClear();
	fixtures.refreshHost.mockClear();
	fixtures.getArchivedSessions.mockClear();
	fixtures.select.mockClear();
	fixtures.showMenu.mockClear();
	fixtures.push.mockClear();
	fixtures.navigate.mockClear();
	fixtures.hostStates = [
		snapshot({ hostId: "mac", name: "Mac", ...CONNECTED, error: null, sessions: [session("worker-1")] }),
		snapshot({}),
	];
});
afterEach(() => { act(() => renderer?.unmount()); vi.unstubAllGlobals(); });

describe("Workers header", () => {
	function headerButtons() {
		return toolbar("right")!.findAllByType("StackToolbarButton" as never);
	}

	// The header is the native bar's: its title comes from the tab's stack, and
	// its actions are bar items the page declares, not a row drawn in the page.
	it("declares Settings, Pull Requests and Notifications as trailing header items", () => {
		act(() => { renderer = create(<FleetScreen />); });
		const [settings, prs, notifications] = headerButtons();
		expect([settings, prs, notifications].map((button) => button.props.accessibilityLabel)).toEqual(["Settings", "Pull Requests", "Notifications"]);
		act(() => prs.props.onPress());
		expect(fixtures.navigate).toHaveBeenCalledWith("/prs");
		expect(notifications.findAllByType("StackToolbarBadge" as never)).toHaveLength(0);
		act(() => settings.props.onPress());
		expect(fixtures.navigate).toHaveBeenCalledWith("/settings");
		act(() => notifications.props.onPress());
		expect(fixtures.navigate).toHaveBeenCalledWith("/notifications");
	});

	it("badges Notifications with the unread count across machines", () => {
		fixtures.hostStates = fixtures.hostStates.map((host) => ({ ...host, notificationsUnread: 2 }));
		act(() => { renderer = create(<FleetScreen />); });
		const notifications = headerButtons()[2];
		expect(notifications.props.accessibilityLabel).toBe("Notifications, 4 unread");
		expect(notifications.findByType("StackToolbarBadge" as never).props.children).toBe("4");
	});

	// Android's toolbar reads the badge after the label, so the count is said once.
	it("leaves the count to the badge on Android", () => {
		fixtures.platform = "android";
		fixtures.hostStates = fixtures.hostStates.map((host) => ({ ...host, notificationsUnread: 2 }));
		act(() => { renderer = create(<FleetScreen />); });
		const notifications = renderer.root.findAllByType("StackToolbarButton" as never).find((node) => node.props.icon === "bell")!;
		expect(notifications.props.accessibilityLabel).toBe("Unread notifications");
		expect(notifications.findByType("StackToolbarBadge" as never).props.children).toBe("4");
	});

	// Settings is where pairing starts, so an unpaired board still offers it, and
	// there is nothing yet to search, filter or spawn.
	it("keeps Settings alone in the header before a machine is paired", () => {
		fixtures.configured = false;
		fixtures.hostStates = [];
		act(() => { renderer = create(<FleetScreen />); });
		expect(renderer.root.findByType("UnpairedState" as never)).toBeTruthy();
		// An account that only used Cloud is unpaired once its session expires: the banner still says so.
		expect(renderer.root.findAllByType("AccountExpiredBanner" as never)).toHaveLength(1);
		expect(headerButtons().map((button) => button.props.accessibilityLabel)).toEqual(["Settings"]);
		expect(toolbar("left")).toBeUndefined();
		expect(renderer.root.findAllByType("StackSearchBar" as never)).toHaveLength(0);
	});

});

describe("Workers filter menu", () => {
	// iOS leads the bar with the filter, across from the actions. It holds the
	// projects alone: machines are the chip row's.
	it("leads the iOS bar with the project choices, the current one checked, and no machines", () => {
		fixtures.projects = [project("ao", "AO", "mac", "Mac"), project("game", "Game", "windows", "Windows")];
		act(() => { renderer = create(<FleetScreen />); });
		expect(filterMenu().props.accessibilityLabel).toBe("Filter workers");
		expect(filterMenu().findAllByType("StackToolbarMenu" as never).flatMap((node) => node.props.title ? [node.props.title] : [])).toEqual(["Project"]);
		expect(choices(filterMenu()).map((node) => [node.props.children, node.props.isOn])).toEqual([
			["All projects", true],
			["AO · Mac", false],
			["Game · Windows", false],
		]);
		expect(JSON.stringify(choices(filterMenu()).map((node) => node.props.children))).not.toMatch(/All machines/);
	});

	// The state is in the glyph, not in colour alone; a chosen machine is the
	// chips' to show, not the filter's.
	it("fills the iOS filter symbol once a project filters the board", () => {
		fixtures.projects = [project("ao", "AO", "mac", "Mac"), project("game", "Game", "windows", "Windows")];
		act(() => { renderer = create(<FleetScreen />); });
		chooseMachine("Windows");
		expect(filterMenu().props.icon).toBe("line.3.horizontal.decrease.circle");
		choose(filterMenu(), "Game");
		expect(filterMenu().props).toMatchObject({ icon: "line.3.horizontal.decrease.circle.fill", accessibilityLabel: "Filter workers, filtered to Game" });
		expect(filterMenu().findAllByType("StackToolbarBadge" as never)).toHaveLength(0);
	});

	// Android's top app bar has no leading actions, and badges a filtered board.
	it("leads the Android bar, across from its actions, and badges a project-filtered board", () => {
		fixtures.platform = "android";
		fixtures.projects = [project("ao", "AO", "mac", "Mac"), project("web", "Web", "mac", "Mac")];
		act(() => { renderer = create(<FleetScreen />); });
		expect(filterMenu().props.accessibilityLabel).toBe("Filter workers");
		expect(toolbar("right")!.findAllByType("StackToolbarMenu" as never)).toHaveLength(0);
		expect(filterMenu().findAllByType("StackToolbarBadge" as never)).toHaveLength(0);
		choose(filterMenu(), "AO");
		expect(filterMenu().findAllByType("StackToolbarBadge" as never)).toHaveLength(1);
		expect(filterMenu().props.accessibilityLabel).toBe("Filter workers, filtered to AO");
	});

	it("holds Search alone with one project, however many machines", () => {
		fixtures.projects = [project("ao", "AO", "mac", "Mac")];
		act(() => { renderer = create(<FleetScreen />); });
		expect(filterMenu().findAllByType("StackToolbarMenuAction" as never).map((node) => node.props.children)).toEqual(["Search"]);
		expect(filterMenu().findAllByType("StackToolbarMenu" as never).filter((node) => node.props.title)).toHaveLength(0);
		expect(renderer.root.findAllByType(WorkerEnvironmentFilter)).toHaveLength(1);
	});

	// Nothing of the search is on the board until Search is chosen: no header
	// search bar on either platform, and Cancel takes the field and its query away.
	it.each(["ios", "android"] as const)("shows the %s search field only once Search is chosen, and takes it away on Cancel", (platform) => {
		fixtures.platform = platform;
		fixtures.projects = [project("ao", "AO", "mac", "Mac"), project("game", "Game", "windows", "Windows")];
		const focus = vi.fn();
		act(() => { renderer = create(<FleetScreen />, { createNodeMock: (element) => element.type === "TextInput" ? { focus } : null }); });
		expect(renderer.root.findAllByType("StackSearchBar" as never)).toHaveLength(0);
		expect(searchField()).toBeUndefined();
		act(() => searchAction().props.onPress());
		expect(searchField()!.props.autoFocus).toBe(platform === "ios");
		// The field is pinned on the page, not in the list, so scrolling the
		// results never takes it away; a spacer holds its place in the list.
		const bar = renderer.root.findByProps({ testID: "worker-search" });
		expect(Object.assign({}, ...[bar.props.style].flat(Infinity))).toMatchObject({ position: "absolute" });
		expect(renderer.root.findByType(WorkerBoardList).findAllByProps({ testID: "worker-search" })).toHaveLength(0);
		// Rows pass under the pinned field into a fade, not a hard edge.
		expect(renderer.root.findAllByType("Frost" as never)).toHaveLength(1);
		// The board scrolls to the field once it has its height, and only then.
		expect(fixtures.scrollToOffset).not.toHaveBeenCalled();
		layOutSearch();
		layOutSearch();
		expect(fixtures.scrollToOffset).toHaveBeenCalledTimes(1);
		expect(fixtures.scrollToOffset).toHaveBeenCalledWith({ offset: 0, animated: true });
		// Search again with the field open brings it back into view at once.
		act(() => searchAction().props.onPress());
		expect(fixtures.scrollToOffset).toHaveBeenCalledTimes(2);
		if (platform === "ios") expect(focus).toHaveBeenCalledTimes(1);
		act(() => searchField()!.props.onChangeText("fix"));
		expect(renderer.root.findByType(WorkerBoardList).props.query).toBe("fix");
		act(() => renderer.root.findByProps({ testID: "worker-search-cancel" }).props.onPress());
		expect(searchField()).toBeUndefined();
		expect(renderer.root.findAllByType("Frost" as never)).toHaveLength(0);
		expect(renderer.root.findByType(WorkerBoardList).props.query).toBe("");
		// Opened again, it starts empty.
		act(() => searchAction().props.onPress());
		expect(searchField()!.props.value).toBe("");
	});

	// The filter menu's popup drops a keyboard asked for before it has gone.
	it("raises the Android keyboard once the menu has gone, and again only if it isn't up", () => {
		vi.useFakeTimers();
		try {
			fixtures.platform = "android";
			fixtures.projects = [project("ao", "AO", "mac", "Mac"), project("game", "Game", "windows", "Windows")];
			const focus = vi.fn();
			const blur = vi.fn();
			act(() => { renderer = create(<FleetScreen />, { createNodeMock: (element) => element.type === "TextInput" ? { focus, blur } : null }); });
			act(() => searchAction().props.onPress());
			expect(focus).not.toHaveBeenCalled();
			act(() => { vi.advanceTimersByTime(SEARCH_KEYBOARD_RETRY_MS[0]); });
			expect(blur).toHaveBeenCalledTimes(1);
			expect(focus).toHaveBeenCalledTimes(1);
			act(() => { vi.advanceTimersByTime(SEARCH_KEYBOARD_RETRY_MS[1]); });
			expect(focus).toHaveBeenCalledTimes(2);
			// Chosen again with the field open and the keys already up, nothing more is asked.
			act(() => searchAction().props.onPress());
			fixtures.keyboardUp = true;
			act(() => { vi.advanceTimersByTime(SEARCH_KEYBOARD_RETRY_MS[1]); });
			expect(focus).toHaveBeenCalledTimes(2);
			// Cancelled before the menu has gone, nothing is asked for.
			fixtures.keyboardUp = false;
			act(() => searchAction().props.onPress());
			act(() => renderer.root.findByProps({ testID: "worker-search-cancel" }).props.onPress());
			act(() => { vi.advanceTimersByTime(SEARCH_KEYBOARD_RETRY_MS[1]); });
			expect(focus).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("closes the Android search on Back", () => {
		fixtures.platform = "android";
		fixtures.projects = [project("ao", "AO", "mac", "Mac"), project("game", "Game", "windows", "Windows")];
		act(() => { renderer = create(<FleetScreen />); });
		expect(fixtures.back.size).toBe(0);
		act(() => searchAction().props.onPress());
		act(() => searchField()!.props.onChangeText("fix"));
		let handled = false;
		act(() => { handled = [...fixtures.back].some((handler) => handler()); });
		expect(handled).toBe(true);
		expect(searchField()).toBeUndefined();
		expect(renderer.root.findByType(WorkerBoardList).props.query).toBe("");
		expect(fixtures.back.size).toBe(0);
	});

	// A worker opened from the results keeps Back for itself, and the board it
	// returns to still shows the query it is filtered by.
	it("leaves Back to a screen pushed over an open Android search", () => {
		fixtures.platform = "android";
		fixtures.projects = [project("ao", "AO", "mac", "Mac"), project("game", "Game", "windows", "Windows")];
		act(() => { renderer = create(<FleetScreen />); });
		act(() => searchAction().props.onPress());
		act(() => searchField()!.props.onChangeText("pitstop"));
		fixtures.focused = false;
		act(() => { renderer.update(<FleetScreen />); });
		expect(fixtures.back.size).toBe(0);
		fixtures.focused = true;
		act(() => { renderer.update(<FleetScreen />); });
		expect(fixtures.back.size).toBe(1);
		expect(searchField()!.props.value).toBe("pitstop");
		expect(renderer.root.findByType(WorkerBoardList).props.query).toBe("pitstop");
	});

	it("ends the search when the board is unpaired", () => {
		fixtures.projects = [project("ao", "AO", "mac", "Mac"), project("game", "Game", "windows", "Windows")];
		act(() => { renderer = create(<FleetScreen />); });
		act(() => searchAction().props.onPress());
		act(() => searchField()!.props.onChangeText("fix"));
		const { configured, hostStates } = fixtures;
		fixtures.configured = false;
		fixtures.hostStates = [];
		act(() => { renderer.update(<FleetScreen />); });
		expect(searchField()).toBeUndefined();
		fixtures.configured = configured;
		fixtures.hostStates = hostStates;
		act(() => { renderer.update(<FleetScreen />); });
		expect(searchField()).toBeUndefined();
		expect(renderer.root.findByType(WorkerBoardList).props.query).toBe("");
	});

	// A project filter can put every row on one machine while All machines stays
	// chosen; the line under the title then speaks for that machine.
	it("points the freshness line at the filtered project's machine", () => {
		fixtures.hostStates = [snapshot({ hostId: "mac", name: "Mac" }), snapshot({ hostId: "windows", name: "Windows" })];
		fixtures.projects = [project("ao", "AO", "mac", "Mac"), project("game", "Game", "windows", "Windows")];
		act(() => { renderer = create(<FleetScreen />); });
		const line = () => renderer.root.findByType("FreshnessLine" as never);
		expect(line().props.hostId).toBeUndefined();
		choose(filterMenu(), "Game · Windows");
		expect(selectedEnvironment()).toBe("All machines");
		expect(line().props.hostId).toBe("windows");
	});

	// Android's title is in the bar, whose frost dimmed a line placed right under
	// it; the chips draw above the frost, so there the line goes beneath them.
	// Android's bar frost washed out a line placed in the page whenever nothing
	// (the machine chips) came first: there it is the title's accessory, pinned
	// under the bar. On iOS it sits under the large title, above the chips.
	it("pins the freshness line under the Android bar and puts it above the chips on iOS", () => {
		const pinned = () => renderer.root.findAllByType("LargeTitleEdge" as never).flatMap((edge) => edge.findAllByType("FreshnessLine" as never));
		const inList = () => renderer.root.findByType(WorkerBoardList).findAllByType("FreshnessLine" as never);
		for (const machines of [[snapshot({ hostId: "mac", name: "Mac" })], [snapshot({ hostId: "mac", name: "Mac" }), snapshot({ hostId: "windows", name: "Windows" })]]) {
			fixtures.hostStates = machines;
			fixtures.platform = "ios";
			act(() => { renderer = create(<FleetScreen />); });
			const order = renderer.root.findByType(WorkerBoardList).findAll((node) => node.type === ("FreshnessLine" as never) || node.type === WorkerEnvironmentFilter)
				.map((node) => (node.type === WorkerEnvironmentFilter ? "chips" : "line"));
			expect(order).toEqual(machines.length > 1 ? ["line", "chips"] : ["line"]);
			expect(pinned()).toHaveLength(0);
			act(() => renderer.unmount());
			fixtures.platform = "android";
			act(() => { renderer = create(<FleetScreen />); });
			expect(pinned()).toHaveLength(1);
			expect(inList()).toHaveLength(0);
			// The default (lifted) frost: its tail comes up only once the list moves.
			expect(renderer.root.findByType("LargeTitleEdge" as never).props.backdrop).toBeUndefined();
			act(() => renderer.unmount());
		}
		act(() => { renderer = create(<FleetScreen />); });
	});

	// An empty board explains itself, but a project or idle empty state would not
	// say the phone is offline: the line stays, limited to that (no machine).
	it("keeps only the phone-offline line on an empty board", () => {
		fixtures.hostStates = [snapshot({ hostId: "mac", name: "Mac", ...CONNECTED })];
		act(() => { renderer = create(<FleetScreen />); });
		const line = () => renderer.root.findAllByType("FreshnessLine" as never);
		expect(line()[0].props.hostId).toBe("mac");
		act(() => renderer.root.findByType(WorkerBoardList).props.onEmptyChange(true));
		expect(line()).toHaveLength(1);
		expect(line()[0].props.hostId).toBeUndefined();
	});

	it("scopes the project choices to the chosen machine and drops one it does not have", () => {
		fixtures.projects = [project("ao", "AO", "mac", "Mac"), project("game", "Game", "windows", "Windows")];
		act(() => { renderer = create(<FleetScreen />); });
		choose(filterMenu(), "Game · Windows");
		expect(choices(filterMenu()).find((node) => node.props.isOn)?.props.children).toBe("Game · Windows");
		chooseMachine("Mac");
		expect(selectedEnvironment()).toBe("Mac");
		expect(choices(filterMenu()).map((node) => node.props.children)).toEqual(["All projects", "AO"]);
	});

	// Rebuilding the menu re-registers the header, which can close it under the
	// finger, so a poll that changes only machine state leaves it alone.
	it("keeps the header items across polls that change only machine state", () => {
		fixtures.projects = [project("ao", "AO", "mac", "Mac"), project("game", "Game", "windows", "Windows")];
		act(() => { renderer = create(<FleetScreen />); });
		const menu = toolbar("left")!.props.children;
		const trailing = toolbar("right")!.props;
		fixtures.hostStates = fixtures.hostStates.map((host) => ({ ...host, lastSyncAt: host.lastSyncAt + 8_000, sessions: [...host.sessions] }));
		act(() => renderer.update(<FleetScreen />));
		expect(toolbar("left")!.props.children).toBe(menu);
		expect(toolbar("right")!.props).toBe(trailing);
	});
});

describe("Workers spawn action", () => {
	// iOS has no floating action button: the create action ends the header.
	// New task is the tab bar's own round button on iOS; the board keeps
	// settings and alerts in its header, and hands the button its own filters.
	it("starts a task from the tab bar's button on the board's own filters", () => {
		act(() => { renderer = create(<FleetScreen />); });
		expect(toolbar("right")!.findAllByType("StackToolbarButton" as never).map((node) => node.props.accessibilityLabel)).toEqual(["Settings", "Pull Requests", "Notifications"]);
		act(() => startNewTask(() => fixtures.push("/spawn")));
		expect(fixtures.push).toHaveBeenCalledWith({ pathname: "/spawn", params: { hostId: "mac" } });
	});

	// Android lays its header out as iOS does: New task is the board bar's
	// round button, and Settings and Pull Requests open from the header.
	it("keeps Settings and Pull Requests in the Android header, and floats no button", () => {
		fixtures.platform = "android";
		act(() => { renderer = create(<FleetScreen />); });
		expect(toolbar("right")!.findAllByType("StackToolbarButton" as never).map((node) => node.props.accessibilityLabel)).toEqual(["Settings", "Pull Requests", "Notifications"]);
		act(() => startNewTask(() => fixtures.push("/spawn")));
		expect(fixtures.push).toHaveBeenCalledWith({ pathname: "/spawn", params: { hostId: "mac" } });
	});

	// With the default machine offline and nothing else connected, New task
	// opens on Orchestrator Cloud rather than on a machine it cannot reach.
	it("starts on Orchestrator Cloud when no machine is connected and Cloud is signed in", () => {
		fixtures.connection = "closed";
		for (const host of fixtures.hostStates) Object.assign(host, { ...OFFLINE, error: "Host is unreachable" });
		act(() => { renderer = create(<FleetScreen />); });
		act(() => startNewTask(() => fixtures.push("/spawn")));
		expect(fixtures.push).toHaveBeenLastCalledWith({ pathname: "/spawn", params: { hostId: "mac" } });
		act(() => renderer.unmount());

		fixtures.cloud = { hostId: "orchestrator-cloud", name: "Cloud", appearance: { symbol: "cloud" }, connection: "open", projects: [], sessions: [], orchestrators: [] };
		act(() => { renderer = create(<FleetScreen />); });
		act(() => startNewTask(() => fixtures.push("/spawn")));
		expect(fixtures.push).toHaveBeenLastCalledWith({ pathname: "/spawn", params: { hostId: "orchestrator-cloud" } });
	});

	it("narrows the orchestrator strip to the filtered project", () => {
		fixtures.hostStates = [
			snapshot({ hostId: "mac", name: "Mac", ...CONNECTED, error: null, projects: [{ id: "ao", name: "AO" }, { id: "web", name: "Web" }] as never }),
			snapshot({ hostId: "windows", name: "Windows", ...CONNECTED, error: null, projects: [{ id: "game", name: "Game" }] as never }),
		];
		fixtures.projects = [project("ao", "AO", "mac", "Mac"), project("web", "Web", "mac", "Mac"), project("game", "Game", "windows", "Windows")];
		act(() => { renderer = create(<FleetScreen />); });
		const strip = () => renderer.root.findByType("OrchestratorStrip" as never).props as { rows: { project: { id: string } }[]; selectedProjectKey?: string };
		expect(strip().rows.map((row) => row.project.id).sort()).toEqual(["ao", "game", "web"]);
		choose(filterMenu(), "Game · Windows");
		expect(strip().rows.map((row) => row.project.id)).toEqual(["game"]);
		expect(strip().selectedProjectKey).toBe(hostedProjectKey({ id: "game", hostId: "windows" }));
		choose(filterMenu(), "All projects");
		expect(strip().rows).toHaveLength(3);
	});

	it("redraws the strip when only an orchestrator's name or look changes", () => {
		const identity = { name: "Release Captain", nameSet: true, color: "teal.trumpeter", setUp: true, chatUnsupported: false };
		const look = () => (renderer.root.findByType("OrchestratorStrip" as never).props as { rows: { project: { identity?: { color: string } } }[] }).rows[0].project.identity?.color;
		const show = (value?: typeof identity) => {
			fixtures.hostStates = [snapshot({ hostId: "mac", name: "Mac", ...CONNECTED, error: null, projects: [{ id: "ao", name: "AO", ...(value ? { identity: value } : {}) }] as never })];
		};
		show();
		act(() => { renderer = create(<FleetScreen />); });
		expect(look()).toBeUndefined();
		show(identity);
		act(() => renderer.update(<FleetScreen />));
		expect(look()).toBe("teal.trumpeter");
		show({ ...identity, color: "blue" });
		act(() => renderer.update(<FleetScreen />));
		expect(look()).toBe("blue");
	});

	it("shows the strip for a Cloud user's one project, keeping the title until it can draw", () => {
		fixtures.configured = false;
		fixtures.hostStates = [];
		fixtures.projects = [];
		fixtures.cloud = { hostId: "orchestrator-cloud", name: "Cloud", appearance: { symbol: "cloud" }, connection: "open", projects: [{ id: "site", name: "Site" }] as never, sessions: [], orchestrators: [] };
		fixtures.stripOrderLoaded = false;
		act(() => { renderer = create(<FleetScreen />); });
		expect(fixtures.navigation.setOptions).toHaveBeenLastCalledWith(expect.objectContaining({ headerLargeTitleEnabled: true }));
		fixtures.stripOrderLoaded = true;
		act(() => renderer.update(<FleetScreen />));
		const strip = renderer.root.findByType("OrchestratorStrip" as never).props as { rows: { project: { id: string; hostId: string } }[] };
		expect(strip.rows.map((row) => [row.project.hostId, row.project.id])).toEqual([["orchestrator-cloud", "site"]]);
		expect(fixtures.navigation.setOptions).toHaveBeenLastCalledWith(expect.objectContaining({ headerLargeTitleEnabled: false }));
	});

	it("carries the project filter into the spawn sheet", () => {
		fixtures.projects = [project("ao", "AO", "mac", "Mac"), project("game", "Game", "windows", "Windows")];
		act(() => { renderer = create(<FleetScreen />); });
		choose(filterMenu(), "Game · Windows");
		act(() => startNewTask(() => fixtures.push("/spawn")));
		expect(fixtures.push).toHaveBeenCalledWith({ pathname: "/spawn", params: { hostId: "windows", projectId: "game" } });
	});
});

// Filtered to Cloud, the board shows Cloud's rows alone: the machines'
// workers elsewhere must not turn a Cloud list still loading, or one that
// failed, into "No workers on Cloud".
describe("Workers filtered to Cloud", () => {
	const signIn = () => { fixtures.cloud = { hostId: "orchestrator-cloud", name: "Cloud", appearance: { symbol: "cloud" }, connection: "open", projects: [], sessions: [], orchestrators: [] }; };

	it("waits for Cloud's first list rather than saying it has no workers", () => {
		signIn();
		act(() => { renderer = create(<FleetScreen />); });
		chooseMachine("Cloud");
		expect(renderer.root.findAllByType("ActivityIndicator" as never)).toHaveLength(1);
		expect(renderer.root.findAllByType("EmptyState" as never)).toHaveLength(0);
	});

	// A session someone shared with this person is one of its Cloud workers here,
	// as the desktop lists it with the person's own.
	it("lists sessions shared with the person under All machines and Cloud, not under a machine", () => {
		signIn();
		fixtures.cloudSessionsLoaded = true;
		const shared = { ...session("w-shared"), projectId: "p2", hostId: "orchestrator-cloud", cloudShare: { orgId: "o2", role: "viewer" } };
		fixtures.sharedEntries = [{ row: { project: { id: "p2", hostId: "orchestrator-cloud", name: "billing-service" } }, sessions: [shared] }];
		act(() => { renderer = create(<FleetScreen />); });
		const ids = () => renderer.root.findByType(WorkerBoardList).props.sessions.map((row: DashboardSession) => row.id);
		expect(ids()).toEqual(["worker-1", "w-shared"]);
		expect(renderer.root.findByType(WorkerBoardList).props.extraProjects).toEqual([{ id: "p2", hostId: "orchestrator-cloud", name: "billing-service" }]);
		chooseMachine("Cloud");
		expect(ids()).toEqual(["w-shared"]);
		chooseMachine("Mac");
		expect(ids()).toEqual(["worker-1"]);
	});

	it("offers Retry when Cloud's first list failed", () => {
		signIn();
		fixtures.cloudSessionsError = "Couldn't reach Orchestrator Cloud.";
		act(() => { renderer = create(<FleetScreen />); });
		chooseMachine("Cloud");
		expect(emptyState().props.title).toBe("Couldn't load cloud workers");
	});
});

describe("Workers environment chips", () => {
	// The one place to choose a machine, on both platforms: Material's filter
	// chips on Android, the app's own pills on iOS.
	it("offers the machine chips only once two machines are paired", () => {
		act(() => { renderer = create(<FleetScreen />); });
		expect(renderer.root.findAllByType(WorkerEnvironmentFilter)).toHaveLength(1);
		expect(renderer.root.findAllByProps({ testID: "worker-environment-strip" })).toHaveLength(0);

		fixtures.hostStates = fixtures.hostStates.slice(0, 1);
		act(() => renderer.update(<FleetScreen />));
		expect(renderer.root.findAllByType(WorkerEnvironmentFilter)).toHaveLength(0);
	});

	it("lists the machine chips by name", () => {
		fixtures.hostStates = [snapshot({ hostId: "z", name: "Zeta" }), snapshot({ hostId: "a", name: "alpha" })];
		act(() => { renderer = create(<FleetScreen />); });
		const chips = renderer.root.findByType(WorkerEnvironmentFilter);
		expect(chips.props.environments.map((environment: { id: string }) => environment.id)).toEqual(["a", "z"]);
		act(() => chips.props.onSelectEnvironment("z"));
		expect(selectedEnvironment()).toBe("Zeta");
		expect(renderer.root.findByType(WorkerEnvironmentFilter).props.selectedEnvironmentId).toBe("z");
	});
});

describe("Workers machine label", () => {
	// No heading names the machine: one paired, or one chosen in the filter,
	// and the rows leave its name off, since it would be the same on every row.
	it("names no machine over the rows, which leave it off when all share one", () => {
		fixtures.hostStates[1] = snapshot({ ...CONNECTED, error: null, sessions: [session("worker-2")] });
		act(() => { renderer = create(<FleetScreen />); });
		expect(renderer.root.findAllByProps({ testID: "worker-machine-heading" })).toHaveLength(0);
		expect(renderer.root.findByType(WorkerBoardList).props.showMachine).toBe(true);
		chooseMachine("Windows");
		expect(renderer.root.findAllByProps({ testID: "worker-machine-heading" })).toHaveLength(0);
		expect(renderer.root.findByType(WorkerBoardList).props.showMachine).toBe(false);

		fixtures.hostStates = fixtures.hostStates.slice(0, 1);
		act(() => { renderer = create(<FleetScreen />); });
		expect(renderer.root.findAllByProps({ testID: "worker-machine-heading" })).toHaveLength(0);
		expect(renderer.root.findByType(WorkerBoardList).props.showMachine).toBe(false);
	});
});

// Every machine down, nothing saved: the board used to spin whenever any one
// of them was being retried, which an offline machine is for 15-35 s of every
// ~50 s, so the spinner and "No machines connected" took turns forever.
describe("Workers board with every machine offline", () => {
	beforeEach(() => {
		fixtures.connection = "closed";
		fixtures.hostStates = [
			snapshot({ hostId: "mac", name: "Mac", ...OFFLINE }),
			snapshot({ hostId: "windows", name: "Windows", ...OFFLINE }),
		];
	});
	const spinners = () => renderer.root.findAllByType("ActivityIndicator" as never).length;

	it("says no machines are connected while one of them is being retried", () => {
		Object.assign(fixtures.hostStates[1], RETRYING);
		act(() => { renderer = create(<FleetScreen />); });
		expect(spinners()).toBe(0);
		expect(renderer.root.findByType("EmptyState" as never).props.title).toBe("No machines connected");
		// Every later retry, of either machine: the board stays put.
		Object.assign(fixtures.hostStates[0], RETRYING);
		Object.assign(fixtures.hostStates[1], OFFLINE);
		act(() => renderer.update(<FleetScreen />));
		expect(spinners()).toBe(0);
		expect(renderer.root.findByType("EmptyState" as never).props.title).toBe("No machines connected");
	});

	it("still waits for a machine that has not been reached yet", () => {
		Object.assign(fixtures.hostStates[1], CONNECTING);
		act(() => { renderer = create(<FleetScreen />); });
		expect(spinners()).toBe(1);
	});

	// Back from the background, a connected machine's route is checked again
	// before a credential goes to it. That is not the machine connecting again.
	it("keeps a connected machine's board while its route is checked again", () => {
		Object.assign(fixtures.hostStates[1], { ...CONNECTED, connection: "connecting", reach: { phase: "connected", attempting: true }, error: null });
		selectWindows();
		expect(renderer.root.findAllByProps({ testID: "worker-machine-status" })).toHaveLength(0);
		expect(emptyState().props.title).toBe("No workers on Windows");
	});
});

// One machine paired and it isn't answering at launch: the store has no error
// of its own yet, and the board used to say the machine was merely idle.
describe("Workers board with its only machine offline", () => {
	beforeEach(() => {
		fixtures.connection = "closed";
		fixtures.hostStates = [snapshot({ hostId: "mac", name: "Mac", ...OFFLINE })];
	});

	it("says it can't reach the machine and offers Retry, with no machine to switch to", async () => {
		act(() => { renderer = create(<FleetScreen />); });
		expect(emptyState().props.title).toBe("Can't reach Mac");
		expect(renderer.root.findAllByType("WorkersIdleState" as never)).toHaveLength(0);
		expect(renderer.root.findAllByType("EnvironmentPicker" as never)).toHaveLength(0);
		const retry = renderer.root.findAllByType("Button" as never).find((node) => node.props.title === "Retry")!;
		await act(async () => retry.props.onPress());
		expect(fixtures.refreshAll).toHaveBeenCalledTimes(1);
	});
	it("keeps Scan beside Retry when the machine turned the phone away", () => {
		fixtures.error = "Unauthorized";
		act(() => { renderer = create(<FleetScreen />); });
		expect(renderer.root.findAllByType("Button" as never).map((node) => node.props.title)).toEqual(["Retry", "Scan"]);
	});
	it("leaves Cloud's board alone when signed in", () => {
		fixtures.cloud = { hostId: "cloud", name: "Orchestrator Cloud", appearance: { symbol: "cloud" }, connection: "open", projects: [], sessions: [], orchestrators: [] };
		fixtures.cloudSessionsLoaded = true;
		act(() => { renderer = create(<FleetScreen />); });
		expect(renderer.root.findAllByProps({ testID: "worker-machine-status" })).toHaveLength(0);
	});
});

describe("Workers filtered to nothing", () => {
	it("shows every machine again from an empty machine's board", () => {
		Object.assign(fixtures.hostStates[1], { ...CONNECTED, error: null });
		selectWindows();
		const showAll = renderer.root.findByType("EmptyState" as never).findByType("Button" as never);
		expect(showAll.props.title).toBe("Show all machines");
		act(() => showAll.props.onPress());
		expect(selectedEnvironment()).toBe("All machines");
	});
	it("shows every project again from an empty project's board", () => {
		fixtures.projects = [project("project-1", "Web", "mac", "Mac"), project("project-2", "Docs", "mac", "Mac")];
		act(() => { renderer = create(<FleetScreen />); });
		choose(filterMenu(), "Docs");
		const empty = renderer.root.findByType("EmptyState" as never);
		expect(empty.props.title).toBe("No workers in Docs");
		act(() => empty.findByType("Button" as never).props.onPress());
		expect(renderer.root.findAllByType("EmptyState" as never)).toHaveLength(0);
	});
});

describe("Workers selected-machine reachability", () => {
	it.each(["open", "closed"] as const)("targets the selected environment when creating work, even when %s", (connection) => {
		fixtures.hostStates[1].connection = connection;
		selectWindows();
		act(() => startNewTask(() => fixtures.push("/spawn")));
		expect(fixtures.push).toHaveBeenCalledWith({ pathname: "/spawn", params: { hostId: "windows" } });
	});
	it("does not claim an unreachable machine has no workers while another machine is online", () => {
		selectWindows();
		expect(emptyState().props.title).toBe("Can't reach Windows");
		expect(emptyState().props.message).toContain("workers");
	});
	it("shows connecting instead of an empty board during the selected machine's initial connection", () => {
		Object.assign(fixtures.hostStates[1], { ...CONNECTING, error: null });
		selectWindows();
		expect(emptyState().props.title).toBe("Connecting to Windows");
	});
	it("updates the selected-machine message as connection attempts finish", () => {
		fixtures.hostStates[0].sessions = [];
		Object.assign(fixtures.hostStates[1], { ...CONNECTING, error: null });
		selectWindows();
		expect(emptyState().props.title).toBe("Connecting to Windows");
		Object.assign(fixtures.hostStates[1], { ...OFFLINE, error: "Host is unreachable" });
		act(() => renderer.update(<FleetScreen />));
		expect(emptyState().props.title).toBe("Can't reach Windows");
		Object.assign(fixtures.hostStates[1], { ...CONNECTED, error: null });
		act(() => renderer.update(<FleetScreen />));
		expect(emptyState().props.title).toBe("No workers on Windows");
	});
	// The refresh control gives each platform's own feedback, and the Retry
	// actions that share the handler buzz once rather than twice.
	it("refreshes from a pull without a haptic of its own", async () => {
		const { haptics } = await import("./haptics");
		vi.mocked(haptics.tap).mockClear();
		act(() => { renderer = create(<FleetScreen />); });
		await act(async () => renderer.root.findByType(WorkerBoardList).props.onRefresh());
		expect(fixtures.refreshAll).toHaveBeenCalled();
		expect(haptics.tap).not.toHaveBeenCalled();
	});
	it("offers a retry for the selected machine only", async () => {
		selectWindows();
		await act(async () => renderer.root.findByProps({ title: "Retry" }).props.onPress());
		expect(fixtures.refreshHost).toHaveBeenCalledWith("windows");
		expect(fixtures.refreshAll).not.toHaveBeenCalled();
	});
	// iOS's refresh control scrolls the list down by its spinner's height when
	// `refreshing` turns on without a pull, and never scrolls it back, so each
	// Retry left the board ~60 pt lower until Retry slid under the tab bar.
	it("retries the machine with its own spinner, never the pull-to-refresh one", async () => {
		let answer!: () => void;
		fixtures.refreshHost.mockImplementationOnce(() => new Promise<void>((resolve) => { answer = resolve; }));
		selectWindows();
		const retry = () => renderer.root.findByProps({ title: "Retry" });
		await act(async () => { retry().props.onPress(); });
		expect(fixtures.refreshHost).toHaveBeenCalledWith("windows");
		expect(renderer.root.findByType(WorkerBoardList).props.refreshing).toBe(false);
		expect(retry().props.loading).toBe(true);
		await act(async () => answer());
		expect(retry().props.loading).toBe(false);
		expect(renderer.root.findByType(WorkerBoardList).props.refreshing).toBe(false);
	});
	it("retries from the freshness line without turning on the pull-to-refresh spinner", async () => {
		let answer!: () => void;
		fixtures.refreshAll.mockImplementationOnce(() => new Promise<void>((resolve) => { answer = resolve; }));
		fixtures.hostStates = [fixtures.hostStates[0]];
		act(() => { renderer = create(<FleetScreen />); });
		await act(async () => { renderer.root.findByType("FreshnessLine" as never).props.onRetry(); });
		expect(fixtures.refreshAll).toHaveBeenCalledTimes(1);
		expect(renderer.root.findByType(WorkerBoardList).props.refreshing).toBe(false);
		await act(async () => answer());
	});
	it("shows the pull-to-refresh spinner for a pull until the refresh lands", async () => {
		let answer!: () => void;
		fixtures.refreshAll.mockImplementationOnce(() => new Promise<void>((resolve) => { answer = resolve; }));
		act(() => { renderer = create(<FleetScreen />); });
		await act(async () => { renderer.root.findByType(WorkerBoardList).props.onRefresh(); });
		expect(renderer.root.findByType(WorkerBoardList).props.refreshing).toBe(true);
		await act(async () => answer());
		expect(renderer.root.findByType(WorkerBoardList).props.refreshing).toBe(false);
	});
	// The same picker on both platforms; its native menus are tested on their own.
	it("offers every environment from the unreachable machine's picker and applies a choice immediately", () => {
		selectWindows();
		const picker = renderer.root.findByType("EnvironmentPicker" as never);
		expect(picker.props.environments.map((environment: { name: string }) => environment.name)).toEqual(["Mac", "Windows"]);
		expect(picker.props.selectedEnvironmentId).toBe("windows");
		act(() => picker.props.onSelectEnvironment("mac"));
		expect(selectedEnvironment()).toBe("Mac");
	});
	it("keeps the small connecting indicator beside its status and away from the picker", () => {
		Object.assign(fixtures.hostStates[1], { ...CONNECTING, error: null, appearance: { symbol: "laptop" } });
		selectWindows();
		const status = renderer.root.findByProps({ testID: "worker-machine-status" });
		expect(status.findByType("ActivityIndicator" as never).props.size).toBe("small");
		expect(status.findByType("Text" as never).props.children).toBe("Connecting…");
		expect(status.findAllByType("EnvironmentPicker" as never)).toHaveLength(0);
		expect(renderer.root.findAllByType("SymbolView" as never).some((node) => node.props.name?.android === "laptop")).toBe(true);
		expect(renderer.root.findByType("EnvironmentPicker" as never).props.environments[1].appearance).toEqual({ symbol: "laptop" });
	});
	// One unanswered poll on the selected machine is a blip, not a machine that is down.
	it("says reconnecting, not can't reach, after a single unanswered poll", async () => {
		const { EMPTY_LINK_TRACKER, recordPoll } = await import("./linkHealth");
		Object.assign(fixtures.hostStates[1], { ...OFFLINE, linkTracker: recordPoll(EMPTY_LINK_TRACKER, "no-answer", Date.now()) });
		selectWindows();
		const status = renderer.root.findByProps({ testID: "worker-machine-status" });
		expect(status.findByType("Text" as never).props.children).toBe("Reconnecting…");
		expect(status.props.accessibilityLabel).toBe("Reconnecting to Windows");
		expect(renderer.root.findByProps({ testID: "worker-machine-hint" }).props.children).toMatch(/^Still trying to reach/);
	});
	it("uses the no-workers state only once the selected machine is connected", () => {
		Object.assign(fixtures.hostStates[1], { ...CONNECTED, error: null });
		selectWindows();
		expect(emptyState().props.title).toBe("No workers on Windows");
	});
	it("keeps already loaded workers visible when their machine becomes unreachable", () => {
		fixtures.hostStates[1].sessions = [session("cached")];
		selectWindows();
		expect(renderer.root.findByType("WorkerBoardList" as never).props.sessions).toHaveLength(1);
		expect(renderer.root.findAllByType("EmptyState" as never)).toHaveLength(0);
	});
});

describe("Workers idle line", () => {
	const idleLine = () => renderer.root.findByType(WorkerBoardList).props.ListEmptyComponent.props;

	// A machine that pages its archive sends only counts with the poll. Nothing is
	// read from an archive until Archive is opened, an idle board included, so the
	// line names no finish time for it rather than reading pages to find one.
	it("reads nothing from a paged archive while the board is idle", async () => {
		fixtures.hostStates = [snapshot({ hostId: "mac", name: "Mac", ...CONNECTED, error: null, archive: { total: 3, byProject: { "project-1": 3 } } })];
		act(() => { renderer = create(<FleetScreen />); });
		await act(async () => { await Promise.resolve(); });
		expect(renderer.root.findAllByType("WorkersIdleState" as never)).toHaveLength(1);
		expect(idleLine().lastFinishedAt).toBeUndefined();
		expect(fixtures.getArchivedSessions).not.toHaveBeenCalled();
	});

	// An older machine sends its archived workers with the poll: those say when.
	it("names the newest finish a machine sent with its poll", () => {
		const done = { ...session("done"), status: "terminated", isTerminated: true, lastEventAt: "2026-10-30T15:00:00Z" } as DashboardSession;
		fixtures.hostStates = [snapshot({ hostId: "mac", name: "Mac", ...CONNECTED, error: null, sessions: [done] })];
		act(() => { renderer = create(<FleetScreen />); });
		expect(idleLine().lastFinishedAt).toBe("2026-10-30T15:00:00Z");
		expect(fixtures.getArchivedSessions).not.toHaveBeenCalled();
	});
});
