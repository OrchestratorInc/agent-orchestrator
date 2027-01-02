import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { COMPUTER_REQUESTS_FALLBACK_POLL_MS, COMPUTER_REQUESTS_STREAM_SILENT_MS, type ComputerRequest } from "../../../shared/cloud/computer-requests";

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
	list: vi.fn(), stream: vi.fn(), read: vi.fn(), answer: vi.fn(), link: vi.fn(), open: vi.fn(async () => true), push: vi.fn(), back: vi.fn(),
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
const cloud = { status: "ready", org: { id: "o1" }, account: { id: "u1" }, client: { listComputerRequests: fixtures.list, openComputerRequestStream: fixtures.stream, getComputerRequest: fixtures.read, answerComputerRequest: fixtures.answer, computerSignInLink: fixtures.link } };
vi.mock("./CloudProvider", () => ({ useCloud: () => cloud }));

import { ComputerRequestBanner } from "./ComputerRequestBanner";
import { ComputerRequestSheet } from "./ComputerRequestSheet";
import { CloudError } from "./errors";

const task: ComputerRequest = {
	id: "r1", orgId: "o1", sessionId: "s1", hostId: "host-1", action: "start", digest: "d1", state: "waiting", signedOut: false, outsideFeedback: false,
	askedAt: "2026-12-29T00:00:00Z", expiresAt: "2026-12-30T00:00:00Z", computer: "build-box", sessionName: "Fix login", projectName: "acme", target: "api", harness: "codex", displayName: "Nightly tests", text: "Run the slow tests",
};

let renderer: ReactTestRenderer | undefined;
const streams: { org: string; signal: AbortSignal; write: (text: string) => void; end: () => void }[] = [];
const CHANGED = 'event: computer_requests.changed\ndata: {"type":"computer_requests.changed"}\n\n';
const write = (text: string) => act(async () => { streams.at(-1)!.write(text); await vi.advanceTimersByTimeAsync(0); });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** Idle time as a phone sees it: the server's keep-alives and nothing else. */
const idle = async (ms: number) => { for (let gone = 0; gone < ms; gone += 15_000) { await pass(15_000); await write(": keepalive\n\n"); } };
beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.clearAllMocks();
	fixtures.answer.mockResolvedValue({ told: true });
	cloud.account = { id: "u1" };
	streams.length = 0;
	fixtures.stream.mockReset().mockImplementation(async (org: string, signal: AbortSignal) => {
		const encoder = new TextEncoder();
		let sink!: ReadableStreamDefaultController<Uint8Array>;
		const body = new ReadableStream<Uint8Array>({ start: (controller) => { sink = controller; } });
		const stream = { org, signal, write: (text: string) => sink.enqueue(encoder.encode(text)), end: () => sink.close() };
		signal.addEventListener("abort", () => { try { sink.error(new Error("aborted")); } catch { /* ended */ } });
		streams.push(stream);
		return new Response(body);
	});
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

	fixtures.read.mockResolvedValue({ ...task, signedOut: true, signIn: "pending" });
	fixtures.link.mockResolvedValueOnce({ url: "https://auth.test/device?user_code=WXYZ-7788", code: "WXYZ-7788", expiresAt: "2026-12-29T00:10:00Z" });
	await press(root, "Get sign-in link");
	expect(titles()).toContain("Open sign-in page");
	fixtures.read.mockResolvedValue({ ...task, signedOut: false, signIn: "done" });
	await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
	expect(titles()).toContain("Allow once");
	expect(words(root)).not.toContain("WXYZ-7788");
	await write(CHANGED);
	const reads = fixtures.read.mock.calls.length;
	await idle(60_000);
	expect(fixtures.read).toHaveBeenCalledTimes(reads);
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

it("reads the tasks when the stream says so, and on a timer only without one", async () => {
	fixtures.list.mockReset().mockResolvedValue({ requests: [] });
	const root = await render(<ComputerRequestBanner />);
	const titles = () => of(root, "InlineBanner").map((node) => node.props.title);
	expect(streams).toHaveLength(1);
	expect(streams[0]!.org).toBe("o1");
	await write(CHANGED);
	expect(fixtures.list).toHaveBeenCalledTimes(2);
	await idle(5 * 60_000);
	expect(fixtures.list).toHaveBeenCalledTimes(2);

	fixtures.list.mockResolvedValue({ requests: [task] });
	await write(CHANGED);
	expect(titles()).toEqual(["Fix login wants to do a task on build-box"]);
	fixtures.list.mockResolvedValue({ requests: [] });
	await write(CHANGED.slice(0, 20));
	expect(titles()).toHaveLength(1);
	await write(CHANGED.slice(20));
	expect(titles()).toEqual([]);
	expect(fixtures.list).toHaveBeenCalledTimes(4);

	fixtures.list.mockResolvedValue({ requests: [task] });
	await act(async () => { streams[0]!.end(); await vi.advanceTimersByTimeAsync(1_000); });
	expect(streams).toHaveLength(2);
	await write(CHANGED);
	expect(titles()).toHaveLength(1);
	expect(fixtures.list).toHaveBeenCalledTimes(5);

	await pass(COMPUTER_REQUESTS_STREAM_SILENT_MS);
	expect(streams[1]!.signal.aborted).toBe(true);
	await pass(2_000);
	expect(streams).toHaveLength(3);
	await write(CHANGED);
	expect(fixtures.list).toHaveBeenCalledTimes(6);

	fixtures.list.mockRejectedValueOnce(new CloudError("", { status: 503 }));
	await write(CHANGED);
	await pass(COMPUTER_REQUESTS_FALLBACK_POLL_MS);
	expect(fixtures.list).toHaveBeenCalledTimes(8);

	fixtures.stream.mockRejectedValue(new CloudError("", { status: 429, retryAfterMs: 60_000 }));
	const opened = fixtures.stream.mock.calls.length;
	await act(async () => { streams[2]!.end(); });
	await pass(COMPUTER_REQUESTS_FALLBACK_POLL_MS);
	expect(fixtures.list).toHaveBeenCalledTimes(9);
	expect(fixtures.stream).toHaveBeenCalledTimes(opened + 1);
});

it("closes its stream in the background and on sign-out, and follows the next account alone", async () => {
	fixtures.list.mockReset().mockResolvedValue({ requests: [task] });
	const root = await render(<ComputerRequestBanner />);
	await write(CHANGED);
	await act(async () => visible.set("foreground", false));
	expect(streams[0]!.signal.aborted).toBe(true);
	await pass(5 * 60_000);
	expect([streams.length, fixtures.list.mock.calls.length]).toEqual([1, 2]);
	await act(async () => visible.set("foreground", true));
	expect([streams.length, fixtures.list.mock.calls.length]).toEqual([2, 3]);

	let answer!: (value: unknown) => void;
	fixtures.list.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
	await write(CHANGED);
	cloud.account = { id: "u2" };
	await act(async () => renderer!.update(<ComputerRequestBanner />));
	expect(streams[1]!.signal.aborted).toBe(true);
	expect(fixtures.list.mock.calls.at(-2)![0].aborted).toBe(true);
	expect(of(root, "InlineBanner")).toEqual([]);
	await act(async () => answer({ requests: [{ ...task, id: "r9", computer: "studio" }] }));
	expect(of(root, "InlineBanner").map((node) => node.props.title)).toEqual(["Fix login wants to do a task on studio"]);

	const before = [streams.length, fixtures.list.mock.calls.length];
	cloud.account = undefined as never;
	await act(async () => renderer!.update(<ComputerRequestBanner />));
	expect(streams.every((stream) => stream.signal.aborted)).toBe(true);
	await pass(5 * 60_000);
	expect([streams.length, fixtures.list.mock.calls.length]).toEqual(before);
});

it("keeps an open request up to date without asking on a timer", async () => {
	fixtures.read.mockReset().mockResolvedValue({ ...task, offline: true });
	const root = await render(<ComputerRequestSheet id="r1" />);
	expect(words(root)).toContain("build-box is offline");
	await write(CHANGED);
	expect(fixtures.read).toHaveBeenCalledTimes(2);
	await idle(5 * 60_000);
	expect(fixtures.read).toHaveBeenCalledTimes(2);

	fixtures.read.mockResolvedValue(task);
	await act(async () => visible.set("foreground", false));
	await act(async () => visible.set("foreground", true));
	expect(words(root)).not.toContain("is offline");

	fixtures.read.mockResolvedValue({ ...task, state: "allowed" });
	await write(CHANGED);
	expect(of(root, "Button").map((node) => node.props.title)).toEqual(["Take it back"]);
	fixtures.read.mockRejectedValue(new CloudError("", { status: 404 }));
	await write(CHANGED);
	expect(of(root, "SheetHeader")[0]!.props.title).toBe("Nothing to answer");
	expect(streams.at(-1)!.signal.aborted).toBe(true);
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
