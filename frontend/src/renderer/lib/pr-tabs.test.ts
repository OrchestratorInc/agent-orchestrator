import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { useUiStore } from "../stores/ui-store";
import { closePRTab, deactivatePRTab, movePRTabToCenter, movePRTabToSidebar, notePRTabSection, openPR, openPRTab, prSidebarView, resetPRTabs, usePRTabs } from "./pr-tabs";

const url = "https://github.com/org/repo/pull/7";

describe("openPR", () => {
	beforeEach(() => {
		resetPRTabs();
		useUiStore.setState({ developerMode: false, modularSidebar: false, prView: false, inspectorSessions: {} });
	});

	it("opens the PR's own tab beside the chat with the modular sidebar off, Developer mode or not", () => {
		const tabs = renderHook(() => usePRTabs("s1"));
		act(() => { openPR("s1", url); });
		expect(tabs.result.current).toMatchObject({ open: [url], active: url });
		expect(tabs.result.current.sidebar).toBeUndefined();
		expect(useUiStore.getState().inspectorSessions.s1?.isOpen).not.toBe(true);
	});

	it("keeps a sidebar PR opened before the session is first entered in front", () => {
		useUiStore.setState({ developerMode: true, modularSidebar: true });
		act(() => { openPR("s1", url); });
		act(() => { useUiStore.getState().initializeInspectorSession("s1", false, true); });
		expect(useUiStore.getState().inspectorSessions.s1).toMatchObject({ initialized: true, isOpen: true, view: `pr:${url}` });
	});

	it("opens the right sidebar on its PR tab with the modular sidebar on", () => {
		useUiStore.setState({ developerMode: true, modularSidebar: true });
		const tabs = renderHook(() => usePRTabs("s1"));
		act(() => { openPR("s1", url, "comments"); });
		expect(tabs.result.current.open).toEqual([]);
		expect(tabs.result.current.sidebar).toMatchObject({ url, section: "comments" });
		expect(useUiStore.getState().inspectorSessions.s1).toMatchObject({ isOpen: true, view: `pr:${url}` });
		expect(useUiStore.getState().inspectorSessions.s1?.openTabs).toContain(`pr:${url}`);
	});

	it("opens each PR in a sidebar tab of its own, reusing one already open", () => {
		useUiStore.setState({ developerMode: true, modularSidebar: true });
		const other = "https://github.com/org/repo/pull/8";
		act(() => { openPR("s1", url); });
		act(() => { openPR("s1", other); });
		expect(useUiStore.getState().inspectorSessions.s1).toMatchObject({ view: `pr:${other}` });
		// The same PR under another spelling of its URL goes back to its tab.
		act(() => { openPR("s1", `${url}?tab=files`); });
		const state = useUiStore.getState().inspectorSessions.s1;
		expect(state?.view).toBe(`pr:${url}`);
		expect(state?.openTabs?.filter((tab) => tab.startsWith("pr:"))).toEqual([`pr:${url}`, `pr:${other}`]);
	});

	it("asks again each time, so the sidebar's PR returns to the part asked for", () => {
		useUiStore.setState({ developerMode: true, modularSidebar: true });
		const tabs = renderHook(() => usePRTabs("s1"));
		act(() => { openPR("s1", url); });
		const first = tabs.result.current.sidebar?.key;
		act(() => { openPR("s1", url); });
		expect(tabs.result.current.sidebar?.key).not.toBe(first);
	});

	it("keeps the sidebar's PR when centre tabs open and close", () => {
		useUiStore.setState({ developerMode: true, modularSidebar: true });
		const tabs = renderHook(() => usePRTabs("s1"));
		act(() => { openPR("s1", url); });
		act(() => { openPRTab("s1", "https://github.com/org/repo/pull/8"); });
		act(() => { closePRTab("s1", "https://github.com/org/repo/pull/8"); });
		expect(tabs.result.current.sidebar?.url).toBe(url);
	});
});

describe("moving a PR's tab between the center pane and the sidebar", () => {
	beforeEach(() => {
		resetPRTabs();
		useUiStore.setState({ developerMode: true, modularSidebar: true, prView: false, inspectorSessions: {} });
	});

	it("takes a center tab to the sidebar in front of the tab it was dropped before, and opens the sidebar", () => {
		const tabs = renderHook(() => usePRTabs("s1"));
		act(() => {
			useUiStore.getState().openInspectorTab("s1", "summary");
			useUiStore.getState().openInspectorTab("s1", "files");
			openPRTab("s1", url);
		});
		act(() => { movePRTabToSidebar("s1", url, "files"); });
		expect(tabs.result.current.open).toEqual([]);
		expect(tabs.result.current.sidebar?.url).toBe(url);
		const inspector = useUiStore.getState().inspectorSessions.s1;
		expect(inspector).toMatchObject({ isOpen: true, view: prSidebarView(url) });
		const openTabs = inspector?.openTabs ?? [];
		expect(openTabs.indexOf(prSidebarView(url))).toBe(openTabs.indexOf("files") - 1);
	});

	it("puts it last when dropped on the sidebar's body", () => {
		act(() => {
			useUiStore.getState().openInspectorTab("s1", "files");
			openPRTab("s1", url);
			movePRTabToSidebar("s1", url);
		});
		expect(useUiStore.getState().inspectorSessions.s1?.openTabs?.at(-1)).toBe(prSidebarView(url));
	});

	it("keeps the part of the PR the tab was showing, either way", () => {
		const tabs = renderHook(() => usePRTabs("s1"));
		act(() => { openPRTab("s1", url, "comments"); });
		act(() => { movePRTabToSidebar("s1", url); });
		expect(tabs.result.current.sidebar).toMatchObject({ url, section: "comments" });
		act(() => { movePRTabToCenter("s1", url); });
		expect(tabs.result.current.request).toMatchObject({ url, section: "comments" });
	});

	it("opens on the part the reader had on screen, not the one last asked for", () => {
		const tabs = renderHook(() => usePRTabs("s1"));
		act(() => { openPRTab("s1", url, "comments"); });
		// The reader went back to the description in the pane.
		notePRTabSection("s1", "tab", url, "summary");
		act(() => { movePRTabToSidebar("s1", url); });
		expect(tabs.result.current.sidebar).toMatchObject({ url, section: "summary" });
		notePRTabSection("s1", "sidebar", url, "comments");
		act(() => { movePRTabToCenter("s1", url); });
		expect(tabs.result.current.request).toMatchObject({ url, section: "comments" });
	});

	it("lets a later report replace one made under another spelling of the PR's URL", () => {
		const tabs = renderHook(() => usePRTabs("s1"));
		notePRTabSection("s1", "sidebar", "https://github.com/org/repo/issues/7", "comments");
		act(() => { openPR("s1", url); });
		notePRTabSection("s1", "sidebar", url, "summary");
		act(() => { movePRTabToCenter("s1", url); });
		expect(tabs.result.current.request).toMatchObject({ url, section: "summary" });
	});

	it("moves a tab on its own side's part when the PR is open on both", () => {
		const tabs = renderHook(() => usePRTabs("s1"));
		act(() => {
			openPRTab("s1", url);
			openPR("s1", url, "comments");
		});
		notePRTabSection("s1", "tab", url, "summary");
		notePRTabSection("s1", "sidebar", url, "comments");
		act(() => { movePRTabToSidebar("s1", url); });
		expect(tabs.result.current.sidebar).toMatchObject({ url, section: "summary" });
	});

	it("moves a tab the sidebar already has to the end on a body drop", () => {
		act(() => {
			openPR("s1", url);
			useUiStore.getState().openInspectorTab("s1", "files");
			openPRTab("s1", url);
		});
		expect(useUiStore.getState().inspectorSessions.s1?.openTabs?.at(-1)).toBe("files");
		act(() => { movePRTabToSidebar("s1", url); });
		expect(useUiStore.getState().inspectorSessions.s1?.openTabs?.at(-1)).toBe(prSidebarView(url));
	});

	it("brings a sidebar tab back beside the chat, in front, and closes it in the sidebar", () => {
		const tabs = renderHook(() => usePRTabs("s1"));
		act(() => {
			useUiStore.getState().openInspectorTab("s1", "files");
			openPR("s1", url);
		});
		act(() => { movePRTabToCenter("s1", url); });
		expect(tabs.result.current).toMatchObject({ open: [url], active: url });
		const inspector = useUiStore.getState().inspectorSessions.s1;
		expect(inspector?.openTabs).not.toContain(prSidebarView(url));
		expect(inspector?.view).toBe("files");
	});

	it("steps a named tab back only while it is still the one in front", () => {
		openPRTab("s", "a");
		openPRTab("s", "b");
		deactivatePRTab("s", "a");
		expect(renderHook(() => usePRTabs("s")).result.current.active).toBe("b");
		deactivatePRTab("s", "b");
		expect(renderHook(() => usePRTabs("s")).result.current.active).toBeNull();
	});
});
