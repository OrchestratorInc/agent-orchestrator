import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	sendMessage: vi.fn(),
	back: vi.fn(),
	navigation: { isFocused: () => true, setOptions: vi.fn() },
	config: { host: "desktop.local", port: 3001 },
}));

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() }, StyleSheet: { create: (styles: object) => styles }, Text: "Text", View: "View" }));
vi.mock("expo-router", () => ({ useLocalSearchParams: () => ({ sessionId: "session-1", hostId: "host-1" }), useNavigation: () => fixtures.navigation, useRouter: () => ({}) }));
vi.mock("./backNavigation", () => ({ backOr: fixtures.back }));
vi.mock("./store", () => ({ HostScope: ({ children }: { children: unknown }) => children, useApp: () => ({ config: fixtures.config, currentHostId: "host-1" }) }));
vi.mock("./files/QueuedComments", () => ({ QueuedComments: "QueuedComments" }));
vi.mock("./ThemeProvider", () => ({ useThemedStyles: (make: (theme: object) => object) => make({}) }));
vi.mock("./ui", () => ({ Button: "Button", SheetHeader: "SheetHeader" }));
vi.mock("./RouteErrorBoundary", () => ({ SheetErrorBoundary: () => null }));
vi.mock("./haptics", () => ({ haptics: { success: vi.fn(), error: vi.fn() } }));
vi.mock("./connectionError", () => ({ userFacingError: (_cause: unknown, fallback?: string) => fallback ?? "failed" }));
vi.mock("./api", () => ({ ApiError: class extends Error {}, sendMessage: fixtures.sendMessage }));

import PreviewReviewSheet from "../app/sheets/preview-review";
import { addPreviewComment, previewComments, removePreviewComments } from "./preview/previewComments";

const KEY = "host-1|session-1";
const context = (url: string) => ({ url, title: "Todo app", tag: "button", classes: [], selector: "button#save", size: { width: 80, height: 32 }, rect: { x: 0, y: 0, width: 80, height: 32 }, visibleText: "Save", computedStyle: {} });
let renderer: ReactTestRenderer | undefined;
const node = (type: string) => renderer!.root.findAll((found) => (found.type as unknown) === type)[0];

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.sendMessage.mockReset().mockResolvedValue(undefined);
	fixtures.back.mockReset();
	removePreviewComments(KEY, previewComments(KEY).map((comment) => comment.id));
});
afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.unstubAllGlobals();
});

it("lists the queued comments numbered as their markers, and removes one on request", async () => {
	addPreviewComment(KEY, context("http://app/"), "Green");
	const second = addPreviewComment(KEY, context("http://app/"), "Bigger");
	await act(async () => { renderer = create(<PreviewReviewSheet />); });
	expect(node("SheetHeader").props.title).toBe("Review comments");
	expect(node("QueuedComments").props.comments.map((row: { label: string; feedback: string }) => `${row.label}: ${row.feedback}`)).toEqual(["1 · Button · “Save”: Green", "2 · Button · “Save”: Bigger"]);
	expect(node("Button").props.title).toBe("Send 2 comments");
	act(() => node("QueuedComments").props.onRemove(second.id));
	expect(previewComments(KEY).map((comment) => comment.body)).toEqual(["Green"]);
});

it("sends them all and closes once nothing is left", async () => {
	addPreviewComment(KEY, context("http://app/"), "Green");
	await act(async () => { renderer = create(<PreviewReviewSheet />); });
	await act(async () => node("Button").props.onPress());
	expect(fixtures.sendMessage).toHaveBeenCalledOnce();
	expect(fixtures.sendMessage.mock.calls[0][2]).toContain("Comment: Green");
	expect(fixtures.back).toHaveBeenCalled();
});

it("stays open and says why when sending fails", async () => {
	fixtures.sendMessage.mockRejectedValue(new Error("offline"));
	addPreviewComment(KEY, context("http://app/"), "Green");
	await act(async () => { renderer = create(<PreviewReviewSheet />); });
	await act(async () => node("Button").props.onPress());
	expect(node("Text").props.children).toBe("Couldn't send the comments. Try again.");
	expect(fixtures.back).not.toHaveBeenCalled();
	expect(previewComments(KEY)).toHaveLength(1);
});
