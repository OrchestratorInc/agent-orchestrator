import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const CODE = "Ab3dEf6hIj9kLm2nOp5qRs";

const fixtures = vi.hoisted(() => ({
	focused: true,
	params: {} as Record<string, string | undefined>,
	cloud: {
		status: "ready" as string,
		account: { id: "a" },
		me: { user: { id: "a", email: "a@example.invalid" }, organizations: [{ id: "o" }] },
		org: { id: "o" },
		client: { baseUrl: "https://cp.example", createShareLink: vi.fn(), getShareAccess: vi.fn(), listShareLinks: vi.fn() },
	},
	share: vi.fn(async () => undefined),
	store: vi.fn(async () => undefined),
}));

vi.mock("react-native", () => ({
	Share: { share: fixtures.share },
	Platform: { OS: "android" },
	Pressable: "Pressable",
	ScrollView: "ScrollView",
	Text: "Text",
	TextInput: "TextInput",
	View: "View",
	StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
}));
vi.mock("expo-router", () => ({
	Stack: { Screen: "StackScreen" },
	useLocalSearchParams: () => fixtures.params,
	useRouter: () => ({}),
}));
vi.mock("expo-router/react-navigation", () => ({ useIsFocused: () => fixtures.focused }));
vi.mock("../useForeground", () => ({ useForeground: () => true }));
vi.mock("../useHeaderOverlap", () => ({ useGlassBarInset: () => 0 }));
vi.mock("../AccountAvatar", () => ({ accountInitials: () => "" }));
vi.mock("../AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("./ShareMenu", () => ({ ShareMenu: "ShareMenu" }));
vi.mock("expo-secure-store", () => ({
	setItemAsync: fixtures.store,
	getItemAsync: async (id: string) => id.endsWith(".l") ? JSON.stringify({ baseUrl: "https://cp.example", userId: "a", url: "first" }) : null,
}));
vi.mock("./CloudProvider", () => ({ useCloud: () => fixtures.cloud }));
vi.mock("../haptics", () => ({ haptics: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../Spinner", () => ({ Spinner: "Spinner" }));
vi.mock("../ThemeProvider", () => ({ useTheme: () => ({}), useThemedStyles: () => new Proxy({}, { get: () => ({}) }) }));
vi.mock("../textSelection", () => ({ textSelectionColors: () => ({}) }));
vi.mock("../ui", () => ({ Button: "Button" }));
vi.mock("../RouteErrorBoundary", () => ({ RouteErrorBoundary: () => null }));

import ShareSessionRoute from "../../app/cloud/share-session";
import { forgetCloudAccountCaches } from "./accountCaches";
import { SHARE_COPY } from "./shareCopy";
import { CloudError } from "./errors";

let renderer: ReactTestRenderer | undefined;

const textOf = (renderer: ReactTestRenderer) => JSON.stringify(renderer.toJSON());

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	fixtures.params = { orgId: "o", projectId: "p", sessionId: "s" };
	fixtures.cloud.status = "ready";
	fixtures.focused = true;
	fixtures.cloud.account.id = "a";
	fixtures.cloud.me.user.id = "a";
	fixtures.cloud.org.id = "o";
	fixtures.cloud.client.getShareAccess.mockReset();
	fixtures.cloud.client.listShareLinks.mockReset();
	fixtures.cloud.client.createShareLink.mockReset();
	fixtures.share.mockClear();
	fixtures.store.mockClear();
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
});

afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it("drops the previous owner's access, local link and input before reading the same session again", async () => {
	const { client } = fixtures.cloud;
	client.getShareAccess.mockResolvedValue({ entries: [], owner: { name: "First owner" } });
	client.listShareLinks.mockResolvedValue({ links: [{ id: "l", sessionId: "s", role: "viewer", status: "active", accessScope: "anyone", modeCap: "read-only" }] });
	await act(async () => { renderer = create(<ShareSessionRoute />); });
	expect(textOf(renderer!)).toContain("First owner");
	expect(textOf(renderer!)).toContain(SHARE_COPY.onThisDevice);
	act(() => renderer!.root.findByType("TextInput" as never).props.onChangeText("private"));
	fixtures.cloud.account.id = "b";
	fixtures.cloud.me.user.id = "b";
	let finish!: (access: unknown) => void;
	client.getShareAccess.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
	await act(async () => renderer!.update(<ShareSessionRoute />));
	expect(textOf(renderer!)).not.toContain("First owner");
	expect(textOf(renderer!)).not.toContain(SHARE_COPY.onThisDevice);
	expect(textOf(renderer!)).not.toContain("private");
	await act(async () => finish({ entries: [], owner: { name: "Second owner" } }));
	expect(textOf(renderer!)).toContain("Second owner");
	fixtures.focused = false;
	act(() => renderer!.update(<ShareSessionRoute />));
	client.getShareAccess.mockRejectedValueOnce(new CloudError("Denied", { status: 403 }));
	fixtures.focused = true;
	await act(async () => renderer!.update(<ShareSessionRoute />));
	expect(textOf(renderer!)).not.toContain("Second owner");
	expect(textOf(renderer!)).not.toContain("share-link-l");
	expect(textOf(renderer!)).toContain("share-access-failed");
	await act(async () => renderer!.update(<ShareSessionRoute />));
	expect(client.getShareAccess).toHaveBeenCalledTimes(3);
	client.getShareAccess.mockResolvedValue({ entries: [], owner: { name: "Restored owner" } });
	await act(async () => { renderer!.root.findByProps({ title: SHARE_COPY.retry }).props.onPress(); });
	expect(textOf(renderer!)).toContain("Restored owner");
});

it("never opens the Android share sheet for a delayed creation after losing access", async () => {
	const { client } = fixtures.cloud;
	const link = { id: "another", sessionId: "s", role: "viewer", status: "active", accessScope: "anyone", modeCap: "read-only" };
	client.getShareAccess.mockResolvedValue({ entries: [] });
	client.listShareLinks.mockResolvedValue({ links: [link] });
	let finish!: (value: unknown) => void;
	client.createShareLink.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
	await act(async () => { renderer = create(<ShareSessionRoute />); });
	await act(async () => { renderer!.root.findAllByProps({ title: SHARE_COPY.shareNewLink })[0]!.props.onPress(); });
	expect(client.createShareLink).toHaveBeenCalledTimes(1);
	forgetCloudAccountCaches();
	fixtures.cloud.status = "signed-out";
	await act(async () => renderer!.update(<ShareSessionRoute />));
	await act(async () => finish({ link: { ...link, id: "created", code: CODE } }));
	expect(fixtures.share).not.toHaveBeenCalled();
	expect(fixtures.store).not.toHaveBeenCalled();
	expect(client.listShareLinks).toHaveBeenCalledTimes(2);
});

it.each(["orgId", "projectId", "sessionId"])("resets the form on a change of %s and waits for the selected organization", async (field) => {
	const { client } = fixtures.cloud;
	client.getShareAccess.mockResolvedValue({ entries: [], owner: { name: "Old owner" } });
	client.listShareLinks.mockResolvedValue({ links: [] });
	await act(async () => { renderer = create(<ShareSessionRoute />); });
	client.getShareAccess.mockResolvedValue({ entries: [], owner: { name: "Next owner" } });
	act(() => renderer!.root.findByType("TextInput" as never).props.onChangeText("private"));
	fixtures.params[field] = "next";
	if (field === "orgId") {
		await act(async () => renderer!.update(<ShareSessionRoute />));
		expect(client.getShareAccess).toHaveBeenCalledTimes(1);
		expect(textOf(renderer!)).not.toContain("Old owner");
		fixtures.cloud.org.id = "next";
	}
	await act(async () => renderer!.update(<ShareSessionRoute />));
	expect(client.getShareAccess).toHaveBeenCalledTimes(2);
	expect(textOf(renderer!)).toContain("Next owner");
	expect(textOf(renderer!)).not.toContain("private");
});

it.each(["getShareAccess", "listShareLinks"] as const)("withholds a stored URL when %s fails on return and recovers on one retry", async (read) => {
	const { client } = fixtures.cloud;
	client.getShareAccess.mockResolvedValue({ entries: [], owner: { name: "First owner" } });
	client.listShareLinks.mockResolvedValue({ links: [{ id: "l", sessionId: "s", role: "viewer", status: "active", accessScope: "anyone", modeCap: "read-only" }] });
	await act(async () => { renderer = create(<ShareSessionRoute />); });
	expect(textOf(renderer!)).toContain(SHARE_COPY.onThisDevice);
	act(() => renderer!.root.findByType("TextInput" as never).props.onChangeText("draft"));
	fixtures.focused = false;
	act(() => renderer!.update(<ShareSessionRoute />));
	client[read].mockRejectedValueOnce(new CloudError("Offline", { status: 503 }));
	fixtures.focused = true;
	await act(async () => renderer!.update(<ShareSessionRoute />));
	expect(textOf(renderer!)).toContain("draft");
	expect(textOf(renderer!)).not.toContain(SHARE_COPY.onThisDevice);
	expect(renderer!.root.findAllByProps({ title: SHARE_COPY.shareLink })).toHaveLength(0);
	await act(async () => renderer!.root.findByProps({ title: SHARE_COPY.retry }).props.onPress());
	expect(client.getShareAccess).toHaveBeenCalledTimes(3);
	expect(client.listShareLinks).toHaveBeenCalledTimes(3);
	expect(textOf(renderer!)).toContain(SHARE_COPY.onThisDevice);
});
