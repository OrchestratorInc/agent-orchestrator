import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ app: {} as Record<string, unknown> }));
vi.mock("react-native", () => ({ Pressable: "Pressable", Text: "Text", View: "View", StyleSheet: { create: (styles: object) => styles } }));
vi.mock("./store", () => ({ useApp: () => fixtures.app }));
vi.mock("./useNow", () => ({ useNow: () => 50_000_000 }));
vi.mock("./useMachineFreshness", () => ({ FRESHNESS_TICK_MS: 15_000 }));
vi.mock("./haptics", () => ({ haptics: { tap: vi.fn() } }));
vi.mock("./pressFeedback", () => ({ usePressFeedback: () => ({ pressed: {} }) }));
vi.mock("./chat/ShimmerText", () => ({ ShimmerText: "ShimmerText" }));
vi.mock("./ThemeProvider", () => ({ useTheme: () => ({}), useThemedStyles: (factory: (theme: object) => object) => factory({}) }));

import { ListAge } from "./ListAge";

const live = { hostId: "mac", name: "Studio", connection: "open", loading: false, error: null, errorStatus: null, lastSyncAt: 50_000_000 - 300_000 };
const down = { ...live, connection: "closed", error: "rejected the password", errorStatus: 401 };
let renderer: ReactTestRenderer | undefined;
const text = (type: string) => renderer!.root.findAllByType(type as never).map((node) => node.props.text ?? node.props.children);

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.app = { hostStates: [down], phoneNetwork: { connected: true, internet: true }, phoneOffline: false, linkHealth: "ok", getPrimaryLastSyncAt: () => undefined };
});
afterEach(() => { act(() => renderer?.unmount()); vi.unstubAllGlobals(); });

it("dates an unreachable machine's rows, and reads Reconnecting while its Retry runs", async () => {
	let answer!: () => void;
	const onRetry = vi.fn(() => new Promise<void>((resolve) => { answer = resolve; }));
	act(() => { renderer = create(<ListAge hostId="mac" onRetry={onRetry} />); });
	expect(text("Text")).toEqual(["As of 5m ago", "Retry"]);
	act(() => renderer!.root.findByType("Pressable" as never).props.onPress());
	expect(text("ShimmerText")).toEqual(["Reconnecting…"]);
	expect(renderer!.root.findAllByType("Pressable" as never)).toHaveLength(0);
	await act(async () => answer());
	expect(text("Text")).toEqual(["As of 5m ago", "Retry"]);
});

it("says the phone is offline, with nothing to retry", () => {
	fixtures.app.phoneOffline = true;
	act(() => { renderer = create(<ListAge hostId="mac" onRetry={vi.fn()} />); });
	expect(text("Text")).toEqual(["Offline · as of 5m ago"]);
});
