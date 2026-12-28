import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";
import { useSideChatTab, useSideChatsAvailable } from "./side-chats";

const session: WorkspaceSession = {
	id: "chat", workspaceId: "project", workspaceName: "Project", title: "Chat",
	provider: "kimi", mode: "chat", status: "working", updatedAt: "", prs: [],
};

beforeEach(() => useUiStore.setState({ developerMode: false }));

it.each(["codex", "claude-code", "opencode", "opencode-v2", "droid", "kimi", "kimchi", "pi", "cursor", "omp", "qwen", "unreal-agent", "deepseek-harness", "command-code"] as const)(
	"allows admitted local Chat sessions for %s without a provider allowlist",
	(provider) => {
		const { result } = renderHook(() => useSideChatsAvailable({ ...session, provider }));
		expect(result.current).toBe(true);
	},
);

it("keeps side conversations accessible while their parent is idle", () => {
	const { result } = renderHook(() => useSideChatsAvailable({ ...session, status: "idle" }));
	expect(result.current).toBe(true);
});

const restrictions: Array<Partial<WorkspaceSession> & { host?: string }> = [
	{ host: "remote" }, { mode: "tui" }, { cloud: { orgId: "org" } }, { isTerminated: true },
	{ cloud: { orgId: "org", sideChats: { available: false, reason: "worker_update_required" } } },
	{ cloud: { orgId: "org", sideChats: { available: true } }, mode: "tui" },
	{ cloud: { orgId: "org", sideChats: { available: true } }, isTerminated: true },
];
it.each(restrictions)("keeps local live Chat restrictions: %j", (restriction) => {
	const { result } = renderHook(() => useSideChatsAvailable({ ...session, ...restriction }, restriction.host));
	expect(result.current).toBe(false);
});

it("allows a Cloud Chat session whose control plane offers side chats to this person", () => {
	const { result } = renderHook(() => useSideChatsAvailable({ ...session, cloud: { orgId: "org", sideChats: { available: true } } }));
	expect(result.current).toBe(true);
});

it.each([false, true])("is available whether Developer mode is on or not (on: %s)", (developerMode) => {
	useUiStore.setState({ developerMode });
	const { result } = renderHook(() => useSideChatsAvailable(session));
	expect(result.current).toBe(true);
});

describe("Side chat tab", () => {
	const key = "chat";
	const view = () => useUiStore.getState().inspectorSessions[key]?.view;
	beforeEach(() => useUiStore.getState().setInspectorView(key, "summary"));
	afterEach(() => useUiStore.setState({ inspectorSessions: {} }));

	it("stays hidden until the session has a side chat", () => {
		const { result } = renderHook(() => useSideChatTab(key, true));
		expect(result.current.showTab).toBe(false);
		act(() => result.current.onSideChatsChange({ present: false, creating: false }));
		expect(result.current.showTab).toBe(false);
		act(() => result.current.onSideChatsChange({ present: true, creating: false }));
		expect(result.current.showTab).toBe(true);
	});

	it("keeps Side chat selected when the first empty list lands while a side chat is being created", () => {
		const { result } = renderHook(() => useSideChatTab(key, true));
		// /btw selects the tab and starts creating before the list has loaded.
		act(() => useUiStore.getState().setInspectorView(key, "sideChat"));
		act(() => result.current.onSideChatsChange({ present: false, creating: true }));
		expect(view()).toBe("sideChat");
		expect(result.current.showTab).toBe(true);
		act(() => result.current.onSideChatsChange({ present: true, creating: false }));
		expect(view()).toBe("sideChat");
		expect(result.current.showTab).toBe(true);
	});

	it("returns to Summary when a creation fails and no side chat exists", () => {
		const { result } = renderHook(() => useSideChatTab(key, true));
		act(() => result.current.onSideChatsChange({ present: false, creating: false }));
		act(() => useUiStore.getState().setInspectorView(key, "sideChat"));
		act(() => result.current.onSideChatsChange({ present: false, creating: true }));
		expect(view()).toBe("sideChat");
		act(() => result.current.onSideChatsChange({ present: false, creating: false }));
		expect(view()).toBe("summary");
		expect(result.current.showTab).toBe(false);
	});

	it("closes the inspector when its only remaining tab is a deleted side chat", () => {
		const { result } = renderHook(() => useSideChatTab(key, true));
		act(() => {
			result.current.onSideChatsChange({ present: true, creating: false });
			const ui = useUiStore.getState();
			ui.setInspectorView(key, "sideChat");
			ui.closeInspectorTab(key, "summary");
			ui.setInspectorOpen(key, true);
		});
		act(() => result.current.onSideChatsChange({ present: false, creating: false }));
		expect(useUiStore.getState().inspectorSessions[key]?.isOpen).toBe(false);
	});

	it("returns to Summary when the last side chat closes", () => {
		const { result } = renderHook(() => useSideChatTab(key, true));
		act(() => result.current.onSideChatsChange({ present: true, creating: false }));
		act(() => useUiStore.getState().setInspectorView(key, "sideChat"));
		act(() => result.current.onSideChatsChange({ present: false, creating: false }));
		expect(view()).toBe("summary");
		expect(result.current.showTab).toBe(false);
	});

	it("hides a selected Side chat tab while the surface cannot host side chats, and offers it again after", () => {
		const { result } = renderHook(() => useSideChatTab(key, true));
		act(() => result.current.onSideChatsChange({ present: true, creating: false }));
		act(() => useUiStore.getState().setInspectorView(key, "sideChat"));
		// A shared session's role turns to viewer.
		act(() => result.current.onSideChatsChange({ present: false, creating: false, unavailable: true }));
		expect(result.current.showTab).toBe(false);
		expect(view()).toBe("summary");
		act(() => result.current.onSideChatsChange({ present: true, creating: false }));
		expect(result.current.showTab).toBe(true);
	});

	it("never shows the tab where side chats are unavailable", () => {
		const { result } = renderHook(() => useSideChatTab(key, false));
		act(() => result.current.onSideChatsChange({ present: true, creating: false }));
		expect(result.current.showTab).toBe(false);
	});
});
