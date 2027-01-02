import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtifactsBackend } from "./artifactsBackend";

const fixtures = vi.hoisted(() => ({
	params: { sessionId: "session-1", hostId: "host-1", path: "report.html" },
	navigation: { setOptions: vi.fn() },
	router: { push: vi.fn(), navigate: vi.fn() },
	// No backend yet: a cold start from a notification, or the reconnect after an app switch.
	backend: null as Partial<ArtifactsBackend> | null,
	unavailable: undefined as string | undefined,
	unreachable: false,
	paired: true as boolean | null,
	// The board poll's last failure: none after an app switch.
	error: null as string | null,
	errorStatus: null as number | null,
	refreshHost: vi.fn(async (_hostId: string) => {}),
}));

const sharing = vi.hoisted(() => ({
	listArtifactShares: async () => ({ shares: [], privateLinks: true }),
	listSessionArtifacts: async () => ({
		artifacts: ["report.html", "next.html"].map((path) => ({ path, name: path, kind: "html" as const, sha256: "a".repeat(64), size: 12, updatedAt: "" })),
	}),
	shareSessionArtifact: vi.fn(async () => ({ share: { id: "new-link" } })),
}));

vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		ActivityIndicator: host("ActivityIndicator"), Pressable: host("Pressable"),
		FlatList: (props: { data: unknown[]; ListEmptyComponent?: React.ReactNode }) => React.createElement("FlatList", props, props.data.length ? null : props.ListEmptyComponent),
		AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
		RefreshControl: host("RefreshControl"), Text: host("Text"), View: host("View"),
		StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
		useWindowDimensions: () => ({ width: 390, height: 844 }),
	};
});
vi.mock("expo-router", async () => {
	const { useEffect } = await import("react");
	return {
		Stack: { Screen: () => null },
		useFocusEffect: (effect: () => () => void) => useEffect(effect, [effect]),
		useLocalSearchParams: () => fixtures.params,
		useNavigation: () => fixtures.navigation,
		useRouter: () => fixtures.router,
	};
});
vi.mock("./AppSymbol", () => ({ AppSymbol: () => null }));
vi.mock("./icons", () => ({ Feather: () => null }));
vi.mock("./AgentLogo", () => ({ AgentLogo: () => null }));
vi.mock("./ArtifactPoster", () => ({ ArtifactPoster: () => null }));
vi.mock("./artifact-menu", () => ({ useArtifactActions: () => ({ openMenu: vi.fn(), menu: null, toast: { current: undefined, show: vi.fn(), hide: vi.fn() } }) }));
vi.mock("./Toast", () => ({ ToastHost: "ToastHost" }));
vi.mock("./haptics", () => ({ haptics: { tap: vi.fn(), select: vi.fn(), success: vi.fn() } }));
vi.mock("expo-clipboard", () => ({}));
vi.mock("./api", () => ({ ApiError: class extends Error {} }));
vi.mock("./artifactsBackend", () => ({ artifactVersionHistory: async () => ({ versions: [], media: false }) }));
vi.mock("expo-crypto", () => ({ CryptoDigestAlgorithm: { SHA256: "SHA256" }, digest: async () => new Uint8Array(32).fill(0xaa).buffer }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: async () => null, setItem: async () => undefined } }));
vi.mock("./cloud/CloudProvider", () => ({ useCloud: () => ({ client: sharing, status: "ready", account: { id: "me" } }) }));
vi.mock("./cloud/sessionOrg", () => ({ useCloudSessionOrg: () => ({ orgId: "org" }) }));
vi.mock("./SettingsForm", () => ({
	SettingsForm: "Form", SettingsSection: "Section", SettingsValueRow: "Value",
	SettingsButtonRow: "Action", SettingsChoiceSection: "Access",
}));
vi.mock("./RouteErrorBoundary", () => ({ RouteErrorBoundary: () => null }));
vi.mock("./useArtifactsBackend", () => ({ useArtifactsBackend: () => ({ backend: fixtures.backend, unavailable: fixtures.unavailable, cloud: fixtures.backend?.cloud ?? Boolean(fixtures.unavailable) }) }));
vi.mock("./store", () => {
	const currentApp = () => ({
		currentHostId: "host-1",
		sessions: [],
		refresh: async () => {},
		refreshHost: fixtures.refreshHost,
		// What an app switch leaves behind: never read as offline (see machineState).
		connection: "closed",
		unreachable: fixtures.unreachable,
		paired: fixtures.paired,
		error: fixtures.error,
		errorStatus: fixtures.errorStatus,
		config: null,
	});
	return {
		HostScope: ({ children }: { children: React.ReactNode }) => children,
		useApp: currentApp,
		useAppSnapshot: () => currentApp,
		useAppSelector: <T,>(selector: (state: ReturnType<typeof currentApp>) => T) => selector(currentApp()),
	};
});
vi.mock("./ThemeProvider", () => {
	const theme = new Proxy({}, { get: () => "#888" });
	return { useTheme: () => theme, useThemedStyles: (factory: (value: unknown) => unknown) => factory(theme) };
});
vi.mock("./ui", async () => {
	const React = await import("react");
	return { SheetHeader: () => null, Button: (props: object) => React.createElement("Button", props), EmptyState: (props: object) => React.createElement("EmptyState", props) };
});

import { ArtifactHistorySheet } from "./ArtifactHistorySheet";
import SessionArtifactsScreen from "../app/artifacts/[sessionId]";
import ArtifactShareScreen from "../app/artifact-share/[sessionId]";
import { MachineOfflineState } from "./MachineOfflineState";

let screen: ReactTestRenderer;
const nodes = (name: string) => screen.root.findAll((node) => (node.type as unknown) === name);
const titles = () => nodes("EmptyState").map((node) => node.props.title);

async function openArtifacts() {
	await act(async () => { screen = create(<SessionArtifactsScreen />); });
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.params.path = "report.html";
	fixtures.backend = null;
	fixtures.unavailable = undefined;
	fixtures.unreachable = false;
	fixtures.paired = true;
	fixtures.error = null;
	fixtures.errorStatus = null;
});

afterEach(() => {
	act(() => { screen?.unmount(); });
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("does not publish the previous page or carry public access to the next file during a slow read", async () => {
	const page = Promise.withResolvers<ArrayBuffer>();
	const bytes = vi.fn(() => page.promise);
	const publish = () => nodes("Action").find((row) => row.props.label === "Publish")!.props;
	fixtures.backend = {
		cloud: true, canChange: true, key: "cloud", bytes,
		list: async () => (await sharing.listSessionArtifacts()).artifacts,
	};
	await act(async () => { screen = create(<ArtifactShareScreen />); });
	await act(async () => { nodes("Access")[0].props.onValueChange("anyone"); });
	expect(nodes("Access")[0].props.selectedValue).toBe("anyone");
	await act(async () => { publish().onPress(); });
	expect(bytes).toHaveBeenCalled();

	fixtures.params.path = "next.html";
	await act(async () => { screen.update(<ArtifactShareScreen />); });
	await act(async () => { page.resolve(new TextEncoder().encode("<p>hello</p>").buffer); });
	expect(sharing.shareSessionArtifact).not.toHaveBeenCalled();
	expect(nodes("Access")[0].props.selectedValue).toBe("restricted");
	expect(publish().disabled).toBe(false);
	await act(async () => { publish().onPress(); });
	expect(sharing.shareSessionArtifact).toHaveBeenCalledExactlyOnceWith("org", "session-1", expect.objectContaining({ path: "next.html", access: "restricted" }));
});

it("explains unavailable Cloud history instead of waiting for a request that cannot start", async () => {
	fixtures.unavailable = "Sign in to Orchestrator Cloud in Settings to see these files.";
	await act(async () => { screen = create(<ArtifactHistorySheet sessionId="session-1" path="report.md" name="report.md" onSelect={vi.fn()} />); });
	expect(nodes("Text").map((node) => node.props.children)).toContain(fixtures.unavailable);
	expect(nodes("ActivityIndicator")).toHaveLength(0);
	expect(nodes("Button")).toHaveLength(0);
});

it("keeps the history error until a backend can retry", async () => {
	const versions = vi.fn().mockRejectedValueOnce(new Error("Service is busy.")).mockResolvedValueOnce([]);
	fixtures.backend = { versions };
	const sheet = () => <ArtifactHistorySheet sessionId="session-1" path="report.md" name="report.md" onSelect={vi.fn()} />;
	await act(async () => { screen = create(sheet()); });
	expect(nodes("Button")).toHaveLength(1);
	fixtures.backend = null;
	await act(async () => { screen.update(sheet()); });
	expect(nodes("Button")).toHaveLength(0);
	expect(nodes("Text").map((node) => node.props.children)).toContain("Service is busy.");
	expect(nodes("ActivityIndicator")).toHaveLength(0);
	expect(versions).toHaveBeenCalledTimes(1);

	fixtures.backend = { versions };
	await act(async () => { screen.update(sheet()); });
	expect(versions).toHaveBeenCalledTimes(2);
	expect(nodes("Text")[0]?.props.children).toBe("No earlier versions yet.");
});

describe("session artifacts while the connection is away", () => {
	it("waits for the reconnect instead of saying the machine is offline", async () => {
		await openArtifacts();
		expect(titles()).not.toContain("Machine offline");
		expect(nodes("ActivityIndicator")).toHaveLength(1);
	});

	it("waits while a cold start has not read the pairing yet", async () => {
		fixtures.paired = null;
		await openArtifacts();
		expect(titles()).not.toContain("Machine offline");
	});

	it("says the machine is offline once it really is, or when no machine is paired", async () => {
		fixtures.unreachable = true;
		await openArtifacts();
		expect(titles()).toEqual(["Machine offline"]);
		// Retry asks that machine again rather than waiting for the next reconnect.
		await act(async () => nodes("EmptyState")[0].props.action.props.onPress());
		expect(fixtures.refreshHost).toHaveBeenCalledWith("host-1");
		act(() => { screen.unmount(); });
		fixtures.unreachable = false;
		fixtures.paired = false;
		await openArtifacts();
		expect(titles()).toEqual(["Machine offline"]);
	});

	// A password change or a removed device: the machine answered 401/403, the
	// board's poll stopped for good, and the screen used to spin forever.
	it.each([401, 403])("says the machine rejected this phone after a %s, and offers a new code for it", async (status) => {
		fixtures.error = "Your machine rejected this phone's password.";
		fixtures.errorStatus = status;
		await openArtifacts();
		expect(nodes("ActivityIndicator")).toHaveLength(0);
		expect(titles()).toEqual(["Your machine rejected this phone"]);
		const buttons = [nodes("EmptyState")[0]!.props.action].flat();
		// The repair only: no Retry, which would spend an attempt toward the lockout.
		expect(buttons.map((button) => button.props.title)).toEqual(["Scan new code"]);
		act(() => buttons[0]!.props.onPress());
		expect(fixtures.router.push).toHaveBeenCalledWith({ pathname: "/pair", params: { repairHostId: "host-1" } });
	});

	// Screens that gate on a closed connection (project, device) reach the
	// offline state for a refusal too; its Retry would resend the rejected
	// credential toward the lockout.
	it("shows the refusal, not Retry, when the offline state's machine rejected this phone", async () => {
		fixtures.error = "Your machine rejected this phone's password.";
		fixtures.errorStatus = 401;
		await act(async () => { screen = create(<MachineOfflineState message="This project loads once the app reconnects." />); });
		expect(titles()).toEqual(["Your machine rejected this phone"]);
		expect([nodes("EmptyState")[0]!.props.action].flat().map((button) => button.props.title)).toEqual(["Scan new code"]);
	});

	it("says the machine is pausing this phone under the lockout, with nothing to press", async () => {
		fixtures.error = "Too many attempts.";
		fixtures.errorStatus = 429;
		await openArtifacts();
		expect(titles()).toEqual(["Too many attempts"]);
		expect(nodes("EmptyState")[0]!.props.action).toBeUndefined();
	});

	it("keeps waiting for an answered error the poll keeps going through", async () => {
		fixtures.error = "Something went wrong on your machine.";
		fixtures.errorStatus = 500;
		await openArtifacts();
		expect(titles()).toEqual([]);
		expect(nodes("ActivityIndicator")).toHaveLength(1);
	});
});

it("keeps the gallery retry busy through a failed poll and recovers after another failure", async () => {
	vi.useFakeTimers();
	const poll = Promise.withResolvers<never>();
	const retry = Promise.withResolvers<never>();
	const file = { name: "report.md", path: "report.md", kind: "markdown", size: 12, updatedAt: "2026-01-01T00:00:00Z" };
	const list = vi.fn()
		.mockRejectedValueOnce(new Error("Unavailable"))
		.mockReturnValueOnce(poll.promise)
		.mockReturnValueOnce(retry.promise)
		.mockResolvedValue([file]);
	fixtures.backend = { list };
	await openArtifacts();
	expect(titles()).toEqual(["Couldn't load artifacts"]);
	act(() => { vi.advanceTimersByTime(10_000); });
	await act(async () => { nodes("EmptyState")[0]!.props.action.props.onPress(); });
	expect(titles()).toEqual([]);
	expect(nodes("ActivityIndicator")[0]!.props.accessibilityLabel).toBe("Loading artifacts");
	await act(async () => { poll.reject(new Error("Poll failed")); });
	expect(titles()).toEqual([]);
	expect(nodes("ActivityIndicator")).toHaveLength(1);
	await act(async () => { retry.reject(new Error("Unavailable")); });
	expect(titles()).toEqual(["Couldn't load artifacts"]);
	await act(async () => { nodes("EmptyState")[0]!.props.action.props.onPress(); });
	expect(nodes("FlatList")[0]!.props.data).toEqual([file]);
});
