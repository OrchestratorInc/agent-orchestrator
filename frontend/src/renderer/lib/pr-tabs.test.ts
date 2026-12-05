import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { useUiStore } from "../stores/ui-store";
import { closePRTab, openPR, openPRTab, resetPRTabs, usePRTabs } from "./pr-tabs";

const url = "https://github.com/org/repo/pull/7";

describe("openPR", () => {
	beforeEach(() => {
		resetPRTabs();
		useUiStore.setState({ developerMode: false, modularSidebar: false, prView: false, inspectorSessions: {} });
	});

	it("opens the right sidebar on its PR tab with Developer mode off", () => {
		const tabs = renderHook(() => usePRTabs("s1"));
		act(() => { openPR("s1", url); });
		expect(tabs.result.current.open).toEqual([]);
		expect(tabs.result.current.sidebar).toMatchObject({ url, section: "summary" });
		expect(useUiStore.getState().inspectorSessions.s1).toMatchObject({ isOpen: true, view: `pr:${url}` });
	});

	it("keeps a PR opened before the session is first entered in front", () => {
		act(() => { openPR("s1", url); });
		act(() => { useUiStore.getState().initializeInspectorSession("s1", false, true); });
		expect(useUiStore.getState().inspectorSessions.s1).toMatchObject({ initialized: true, isOpen: true, view: `pr:${url}` });
	});

	it("keeps the PR view preview's own tab beside the chat with the modular sidebar off", () => {
		useUiStore.setState({ developerMode: true, prView: true });
		const tabs = renderHook(() => usePRTabs("s1"));
		act(() => { openPR("s1", url); });
		expect(tabs.result.current).toMatchObject({ open: [url], active: url });
		expect(tabs.result.current.sidebar).toBeUndefined();
		expect(useUiStore.getState().inspectorSessions.s1?.isOpen).not.toBe(true);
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
