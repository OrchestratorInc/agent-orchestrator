import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComputerRequest } from "../../../shared/cloud/computer-requests";

const visible = vi.hoisted(() => {
	const listeners = new Set<() => void>();
	const flags = { focused: true, foreground: true };
	return {
		subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
		read: (flag: keyof typeof flags) => flags[flag],
		set: (flag: keyof typeof flags, value: boolean) => { flags[flag] = value; listeners.forEach((listener) => listener()); },
	};
});
const useVisible = (flag: "focused" | "foreground") => useSyncExternalStore(visible.subscribe, () => visible.read(flag));
const fixtures = vi.hoisted(() => ({
	list: vi.fn(), read: vi.fn(), answer: vi.fn(), link: vi.fn(), open: vi.fn(async () => true), push: vi.fn(), back: vi.fn(),
}));
vi.mock("react-native", () => ({
	Alert: { alert: vi.fn() }, Linking: { openURL: fixtures.open }, ScrollView: "ScrollView", StyleSheet: { create: (styles: object) => styles }, Text: "Text", View: "View",
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("expo-router", () => ({ useIsFocused: () => useVisible("focused"), useRouter: () => ({ push: fixtures.push, back: fixtures.back, canGoBack: () => true, replace: vi.fn() }) }));
vi.mock("../useForeground", () => ({ useForeground: () => useVisible("foreground") }));
vi.mock("../ui", () => ({ Button: "Button", SheetHeader: "SheetHeader", SHEET_SCROLL_CONTENT: {} }));
vi.mock("../InlineBanner", () => ({ InlineBanner: "InlineBanner" }));
vi.mock("../LoadingState", () => ({ LoadingState: "LoadingState" }));
vi.mock("../ThemeProvider", () => ({ useThemedStyles: () => new Proxy({}, { get: () => ({}) }) }));
const cloud = { status: "ready", account: { id: "u1" }, client: { listComputerRequests: fixtures.list, getComputerRequest: fixtures.read, answerComputerRequest: fixtures.answer, computerSignInLink: fixtures.link } };
vi.mock("./CloudProvider", () => ({ useCloud: () => cloud }));

import { ComputerRequestBanner } from "./ComputerRequestBanner";
import { ComputerRequestSheet } from "./ComputerRequestSheet";
import { CloudError } from "./errors";

const task: ComputerRequest = {
	id: "r1", orgId: "o1", sessionId: "s1", hostId: "host-1", action: "start", digest: "d1", state: "waiting", signedOut: false, outsideFeedback: false,
	askedAt: "2026-12-29T00:00:00Z", expiresAt: "2026-12-30T00:00:00Z", computer: "build-box", sessionName: "Fix login", projectName: "acme", target: "api", harness: "codex", displayName: "Nightly tests", text: "Run the slow tests",
};

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.clearAllMocks();
	fixtures.answer.mockResolvedValue({ told: true });
});
afterEach(() => { act(() => renderer?.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); });

async function render(element: React.ReactElement) {
	await act(async () => { renderer = create(element); });
	return renderer!.root;
}
const of = (root: ReactTestInstance, name: string) => root.findAll((node) => (node.type as unknown) === name);
const words = (root: ReactTestInstance) => of(root, "Text").map((node) => [node.props.children].flat().join("")).join("\n");
const press = (root: ReactTestInstance, title: string) => act(async () => { await of(root, "Button").find((node) => node.props.title === title)!.props.onPress(); });

it("answers the exact task it showed", async () => {
	fixtures.read.mockResolvedValue(task);
	const root = await render(<ComputerRequestSheet id="r1" />);
	expect(words(root)).toContain("Run the slow tests");
	expect(words(root)).toContain("host-1");
	expect(words(root)).toContain("“Nightly tests” · codex");
	await press(root, "Allow once");
	expect(fixtures.answer).toHaveBeenCalledWith("r1", "d1", true);
	expect(fixtures.back).toHaveBeenCalled();
});

it("signs a headless machine in first, and never opens a link that isn't for its code", async () => {
	fixtures.read.mockResolvedValue({ ...task, signedOut: true });
	fixtures.link.mockResolvedValueOnce({ url: "https://evil.test/device?user_code=OTHER", code: "WXYZ-7788", expiresAt: "2026-12-29T00:10:00Z" });
	const root = await render(<ComputerRequestSheet id="r1" />);
	const titles = () => of(root, "Button").map((node) => node.props.title);
	expect(titles()).not.toContain("Allow once");
	await press(root, "Get sign-in link");
	expect(titles()).not.toContain("Open sign-in page");

	fixtures.link.mockResolvedValueOnce({ url: "https://auth.test/device?user_code=WXYZ-7788", code: "WXYZ-7788", expiresAt: "2026-12-29T00:10:00Z" });
	await press(root, "Get sign-in link");
	expect(words(root)).toContain("On auth.test, check");
	expect(words(root)).toContain("WXYZ-7788");
	await press(root, "Open sign-in page");
	expect(fixtures.open).toHaveBeenCalledWith("https://auth.test/device?user_code=WXYZ-7788");

	fixtures.read.mockResolvedValue({ ...task, signedOut: true, signIn: "wrong_account" });
	await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
	expect(words(root)).toContain("different account");
	expect(titles()).toContain("Get sign-in link");

	fixtures.read.mockResolvedValue({ ...task, signedOut: false, signIn: "done" });
	await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
	expect(titles()).toContain("Allow once");
	expect(words(root)).not.toContain("WXYZ-7788");
});

it.each(["focused", "foreground"] as const)("stops asking while the page isn't %s, and asks again after", async (flag) => {
	fixtures.list.mockReset().mockResolvedValue({ requests: [task] });
	await render(<ComputerRequestBanner />);
	expect(fixtures.list).toHaveBeenCalledTimes(1);
	await act(async () => visible.set(flag, false));
	await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
	expect(fixtures.list).toHaveBeenCalledTimes(1);
	await act(async () => visible.set(flag, true));
	expect(fixtures.list).toHaveBeenCalledTimes(2);
});

it("shows a session only its own tasks, and leaves an older Cloud alone", async () => {
	fixtures.list.mockResolvedValue({ requests: [task] });
	expect(of(await render(<ComputerRequestBanner sessionId="other" />), "InlineBanner")).toEqual([]);
	act(() => renderer?.unmount());
	const root = await render(<ComputerRequestBanner sessionId="s1" />);
	act(() => of(root, "InlineBanner")[0]!.props.onPress());
	expect(fixtures.push).toHaveBeenCalledWith({ pathname: "/sheets/computer-request", params: { id: "r1" } });
	act(() => renderer?.unmount());

	fixtures.list.mockReset().mockRejectedValue(new CloudError("", { status: 404 }));
	await render(<ComputerRequestBanner />);
	await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
	expect(fixtures.list).toHaveBeenCalledTimes(1);
});
