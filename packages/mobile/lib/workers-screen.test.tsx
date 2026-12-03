import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardSession } from "./api";
import type { HostedProject } from "./hostedRows";
import type { HostSnapshot } from "./otherHosts";

const fixtures = vi.hoisted(() => {
	const push = vi.fn(), navigate = vi.fn();
	return {
		/** The screen's header options, as it set them last. */
		options: {} as Record<string, unknown>,
		openSidebar: vi.fn(),
		platform: "ios",
		headerHeight: 155,
		hostStates: [] as HostSnapshot[],
		projects: [] as HostedProject[],
		refreshAll: vi.fn(async () => {}),
		refreshHost: vi.fn(async (_hostId: string) => {}),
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
		cloud: null as null | { hostId: string; name: string; appearance: { symbol: string }; connection: "open"; projects: []; sessions: []; orchestrators: [] },
		notificationsUnread: 0,
		theme: new Proxy({}, { get: (_, key) => `#${String(key)}` }),
	};
});

vi.mock("expo-router", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		useRouter: () => fixtures.router,
		useNavigation: () => ({ setOptions: (options: Record<string, unknown>) => { fixtures.options = { ...fixtures.options, ...options }; } }),
		// Focused for the whole of a test: the effect runs once, as on mount.
		useFocusEffect: (effect: () => void | (() => void)) => React.useEffect(effect, [effect]),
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
	ActivityIndicator: "ActivityIndicator", FlatList: "FlatList", ScrollView: "ScrollView", View: "View", Text: "Text", Pressable: "Pressable", Platform: { get OS() { return fixtures.platform; } },
	Keyboard: { dismiss: vi.fn() }, StyleSheet: { create: (styles: object) => styles },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
// The board's expired-session banner is under test in AccountExpiredBanner.test.tsx.
vi.mock("./AccountExpiredBanner", () => ({ AccountExpiredBanner: "AccountExpiredBanner" }));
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
vi.mock("./store", () => ({ useApp: () => ({
	configured: fixtures.configured, configResolved: true, connection: fixtures.connection, loading: false, error: null, cloud: fixtures.cloud,
	config: { hostId: "mac" },
	refreshAll: fixtures.refreshAll, refreshHost: fixtures.refreshHost,
	allSessions: fixtures.hostStates.flatMap((host) => host.sessions.map((session) => ({ ...session, hostId: host.hostId }))), allProjects: fixtures.projects,
	hostStates: fixtures.hostStates, notificationsUnread: fixtures.notificationsUnread,
	phoneNetwork: { connected: true, internet: true },
}) }));
vi.mock("./FreshnessLine", () => ({ FreshnessLine: "FreshnessLine" }));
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
	return { WorkerBoardList: ({ ListHeaderComponent, ListEmptyComponent, ...props }: { ListHeaderComponent: React.ReactNode; ListEmptyComponent: React.ReactNode; sessions: unknown[] }) =>
		React.createElement("WorkerBoardList", props, ListHeaderComponent, props.sessions.length === 0 ? ListEmptyComponent : null) };
});
// The real one draws nothing on iOS; this stands in for Android's FAB on both.
vi.mock("./workers-idle-state", () => ({ WorkersIdleState: "WorkersIdleState" }));
vi.mock("./archive/useLatestArchivedAt", () => ({ useLatestArchivedAt: () => undefined }));
vi.mock("./frost", () => ({ useTabBarFrost: () => ({ inset: 0, frost: null }) }));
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
vi.mock("./BoardSidebar", () => ({ useBoardSidebar: () => ({ open: fixtures.openSidebar, close: () => {} }) }));
vi.mock("./WorkerSearchField", () => ({ WorkerSearchField: "WorkerSearchField" }));
vi.mock("./stackScreenOptions", () => ({ SYSTEM_GLASS_HEADER: false }));
vi.mock("./WorkerProjectTitle", () => ({ WorkerProjectTitle: "WorkerProjectTitle", workerBoardTitle: (_options: unknown, projectId: string) => projectId === "all" ? "All" : projectId }));
vi.mock("./RouteErrorBoundary", () => ({ RouteErrorBoundary: () => null }));

import { startNewTask } from "./newTaskAction";
import FleetScreen from "../app/(tabs)/(workers)/index";
import { WorkerBoardList } from "./worker-board-list";
import { WorkerEnvironmentFilter } from "./worker-environment-filter";
import { ALL_WORKER_ENVIRONMENTS, workerProjectOptions } from "./worker-controls";

let renderer: ReactTestRenderer;

function toolbar(placement: "left" | "right"): ReactTestInstance | undefined {
	return renderer.root.findAllByType("StackToolbar" as never).find((node) => node.props.placement === placement);
}
/** The filter menu: leading on iOS, the first trailing item on Android. */
function filterMenu(): ReactTestInstance {
	const bar = fixtures.platform === "ios" ? toolbar("left")! : toolbar("right")!;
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
	return menu.findAllByType("StackToolbarMenuAction" as never);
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
	fixtures.options = {};
	fixtures.openSidebar.mockReset();
	fixtures.platform = "ios";
	fixtures.configured = true;
	fixtures.connection = "open";
	fixtures.cloud = null;
	fixtures.cloudSessionsLoaded = false;
	fixtures.cloudSessionsError = null;
	fixtures.notificationsUnread = 0;
	fixtures.projects = [];
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.refreshAll.mockClear();
	fixtures.refreshHost.mockClear();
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

/** The menu button leading the bar, which opens the board's sidebar. */
function menuButton(): ReactTestInstance {
	return toolbar("left")!.findAllByType("StackToolbarButton" as never).find((node) => String(node.props.accessibilityLabel).startsWith("Menu"))!;
}
/** iOS's project filter: the bar's centred title, a menu of projects (WorkerProjectTitle). */
function projectTitle(): { props: { projects: never; environmentId: string; projectId: string; onSelectProject(id: string): void } } {
	const title = fixtures.options.headerTitle;
	if (typeof title !== "function") throw new Error("No title menu in the header");
	return (title as () => { props: never })() as never;
}
/** The project choices and which is on: the title's on iOS, the header menu's on Android. */
function projectChoices(): [string, boolean][] {
	if (fixtures.platform === "android") return choices(filterMenu()).map((node) => [node.props.children, Boolean(node.props.isOn)]);
	const title = projectTitle();
	return workerProjectOptions(title.props.projects, title.props.environmentId).map((option) => [option.label, option.id === title.props.projectId]);
}
function chooseProject(label: string) {
	if (fixtures.platform === "android") { choose(filterMenu(), label); return; }
	const title = projectTitle();
	const option = workerProjectOptions(title.props.projects, title.props.environmentId).find((item) => item.label === label);
	if (!option) throw new Error(`No "${label}" project`);
	act(() => title.props.onSelectProject(option.id));
}

describe("Workers header", () => {
	// Pull Requests, Notifications and Settings live in the sidebar behind the
	// menu button, which leads the bar; the bar's trailing side carries none of them.
	it("leads the bar with the menu button, which opens the sidebar, and ends it with search", () => {
		act(() => { renderer = create(<FleetScreen />); });
		expect(menuButton().props.accessibilityLabel).toBe("Menu");
		expect(toolbar("right")!.findAllByType("StackToolbarButton" as never).map((node) => node.props.accessibilityLabel)).toEqual(["Search"]);
		act(() => menuButton().props.onPress());
		expect(fixtures.openSidebar).toHaveBeenCalledTimes(1);
	});

	// The header's search opens a field over the rows; the board narrows to what is typed.
	it("searches the board from the header's search button", () => {
		act(() => { renderer = create(<FleetScreen />); });
		expect(renderer.root.findAllByType("WorkerSearchField" as never)).toHaveLength(0);
		const search = toolbar("right")!.findAllByType("StackToolbarButton" as never).find((node) => node.props.accessibilityLabel === "Search")!;
		act(() => search.props.onPress());
		const field = () => renderer.root.findByType("WorkerSearchField" as never);
		act(() => field().props.onQuery("flaky"));
		expect(renderer.root.findByType(WorkerBoardList).props.query).toBe("flaky");
		// Open, the bar drops its search button; Cancel clears the query and puts the field away.
		expect(toolbar("right")!.findAllByType("StackToolbarButton" as never)).toHaveLength(0);
		act(() => field().props.onCancel());
		expect(renderer.root.findAllByType("WorkerSearchField" as never)).toHaveLength(0);
		expect(renderer.root.findByType(WorkerBoardList).props.query).toBe("");
	});

	it("badges the menu button with the unread count across machines, and hands it to the sidebar", () => {
		fixtures.hostStates = fixtures.hostStates.map((host) => ({ ...host, notificationsUnread: 2 }));
		act(() => { renderer = create(<FleetScreen />); });
		expect(menuButton().props.accessibilityLabel).toBe("Menu, 4 unread notifications");
		expect(menuButton().findByType("StackToolbarBadge" as never).props.children).toBe("4");
	});

	it("leads the Android bar with the menu button too", () => {
		fixtures.platform = "android";
		fixtures.hostStates = fixtures.hostStates.map((host) => ({ ...host, notificationsUnread: 2 }));
		act(() => { renderer = create(<FleetScreen />); });
		expect(menuButton().props.icon).toBe("line.3.horizontal");
		expect(menuButton().findByType("StackToolbarBadge" as never).props.children).toBe("4");
	});

	// Settings is where pairing starts, so an unpaired board still offers the
	// sidebar, which then holds Settings alone; there is nothing yet to filter or spawn.
	it("keeps the menu, with Settings alone behind it, before a machine is paired", () => {
		fixtures.configured = false;
		fixtures.hostStates = [];
		act(() => { renderer = create(<FleetScreen />); });
		expect(renderer.root.findByType("UnpairedState" as never)).toBeTruthy();
		// An account that only used Cloud is unpaired once its session expires: the banner still says so.
		expect(renderer.root.findAllByType("AccountExpiredBanner" as never)).toHaveLength(1);
		expect(menuButton()).toBeTruthy();
		expect(toolbar("right")!.findAllByType("StackToolbarButton" as never)).toHaveLength(0);
		expect(fixtures.options.headerTitle).toBe("Workers");
		expect(renderer.root.findAllByType("StackSearchBar" as never)).toHaveLength(0);
	});
});

describe("Workers project filter", () => {
	// iOS names the scope in the large title, "All" or a project, and the title
	// opens the projects alone: machines are the chip row's.
	it("centres the project filter in the iOS bar as its title, with no filter menu", () => {
		fixtures.projects = [project("ao", "AO", "mac", "Mac"), project("game", "Game", "windows", "Windows")];
		act(() => { renderer = create(<FleetScreen />); });
		expect(fixtures.options).toMatchObject({ headerLargeTitleEnabled: false, headerTitleAlign: "center" });
		expect(projectTitle().props.projectId).toBe("all");
		expect(renderer.root.findAllByType("StackToolbarMenu" as never)).toHaveLength(0);
		expect(projectChoices()).toEqual([["All projects", true], ["AO · Mac", false], ["Game · Windows", false]]);
		expect(JSON.stringify(projectChoices())).not.toMatch(/All machines/);
		chooseProject("Game · Windows");
		expect(projectTitle().props.projectId).not.toBe("all");
		expect(projectChoices().find(([, on]) => on)?.[0]).toBe("Game · Windows");
	});

	// Android's large title is the bar's own, so the filter stays a header menu
	// there, trailing, and badges a filtered board.
	it("keeps the Android filter as the bar's trailing menu and badges a project-filtered board", () => {
		fixtures.platform = "android";
		fixtures.projects = [project("ao", "AO", "mac", "Mac"), project("web", "Web", "mac", "Mac")];
		act(() => { renderer = create(<FleetScreen />); });
		expect(toolbar("right")!.props.children[0].props.accessibilityLabel).toBe("Filter workers");
		expect(filterMenu().findAllByType("StackToolbarBadge" as never)).toHaveLength(0);
		choose(filterMenu(), "AO");
		expect(filterMenu().findAllByType("StackToolbarBadge" as never)).toHaveLength(1);
		expect(filterMenu().props.accessibilityLabel).toBe("Filter workers, filtered to AO");
	});

	// Machines are filtered by the chips alone; with one project there is
	// nothing left for the filter to narrow.
	it("leaves the filter out with one project, however many machines", () => {
		fixtures.projects = [project("ao", "AO", "mac", "Mac")];
		act(() => { renderer = create(<FleetScreen />); });
		expect(renderer.root.findAllByType("StackToolbarMenu" as never)).toHaveLength(0);
		expect(projectChoices()).toEqual([["All projects", true], ["AO", false]]);
		expect(renderer.root.findAllByType(WorkerEnvironmentFilter)).toHaveLength(1);
	});

	// A project filter can put every row on one machine while All machines stays
	// chosen; the line under the title then speaks for that machine.
	it("points the freshness line at the filtered project's machine", () => {
		fixtures.hostStates = [snapshot({ hostId: "mac", name: "Mac" }), snapshot({ hostId: "windows", name: "Windows" })];
		fixtures.projects = [project("ao", "AO", "mac", "Mac"), project("game", "Game", "windows", "Windows")];
		act(() => { renderer = create(<FleetScreen />); });
		const line = () => renderer.root.findByType("FreshnessLine" as never);
		expect(line().props.hostId).toBeUndefined();
		chooseProject("Game · Windows");
		expect(selectedEnvironment()).toBe("All machines");
		expect(line().props.hostId).toBe("windows");
	});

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
		chooseProject("Game · Windows");
		expect(projectChoices().find(([, on]) => on)?.[0]).toBe("Game · Windows");
		chooseMachine("Mac");
		expect(selectedEnvironment()).toBe("Mac");
		expect(projectChoices()).toEqual([["All projects", true], ["AO", false]]);
	});

	// Rebuilding the header re-registers it, which can close a menu under the
	// finger, so a poll that changes only machine state leaves it alone.
	it("keeps the header items across polls that change only machine state", () => {
		fixtures.projects = [project("ao", "AO", "mac", "Mac"), project("game", "Game", "windows", "Windows")];
		act(() => { renderer = create(<FleetScreen />); });
		const leading = toolbar("left")!.props;
		const trailing = toolbar("right")!.props;
		fixtures.hostStates = fixtures.hostStates.map((host) => ({ ...host, lastSyncAt: host.lastSyncAt + 8_000, sessions: [...host.sessions] }));
		act(() => renderer.update(<FleetScreen />));
		expect(toolbar("left")!.props).toBe(leading);
		expect(toolbar("right")!.props).toBe(trailing);
	});
});

describe("Workers spawn action", () => {
	// New task is the tab bar's own round button; the board hands it its own filters.
	it("starts a task from the tab bar's button on the board's own filters", () => {
		act(() => { renderer = create(<FleetScreen />); });
		act(() => startNewTask(() => fixtures.push("/spawn")));
		expect(fixtures.push).toHaveBeenCalledWith({ pathname: "/spawn", params: { hostId: "mac" } });
	});

	// Android lays its header out as iOS does: New task is the board bar's
	// round button, and the menu button opens the sidebar.
	it("leads the Android header with the menu, and floats no button", () => {
		fixtures.platform = "android";
		act(() => { renderer = create(<FleetScreen />); });
		expect(menuButton()).toBeTruthy();
		expect(toolbar("right")!.findAllByType("StackToolbarButton" as never).map((node) => node.props.accessibilityLabel)).toEqual(["Search"]);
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

	it("carries the project filter into the spawn sheet", () => {
		fixtures.projects = [project("ao", "AO", "mac", "Mac"), project("game", "Game", "windows", "Windows")];
		act(() => { renderer = create(<FleetScreen />); });
		chooseProject("Game · Windows");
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
