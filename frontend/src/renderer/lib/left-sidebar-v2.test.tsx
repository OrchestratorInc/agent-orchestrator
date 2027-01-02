import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "../hooks/useSettings";
import { useUiStore } from "../stores/ui-store";
import { useLeftSidebarV2Enabled } from "./left-sidebar-v2";
import { setOrchestratorModeSnapshot } from "./orchestrator-mode-snapshot";

const settingsState = vi.hoisted(() => ({ settings: undefined as Partial<Settings> | undefined }));

vi.mock("../hooks/useSettings", () => ({ useSettings: () => ({ settings: settingsState.settings }) }));

afterEach(() => {
	settingsState.settings = undefined;
	window.localStorage.clear();
	useUiStore.setState({ legacySidebar: false });
});

describe("useLeftSidebarV2Enabled", () => {
	it("draws the V2 sidebar from the last known mode before settings load", () => {
		setOrchestratorModeSnapshot("v2");
		const { result, rerender } = renderHook(() => useLeftSidebarV2Enabled());
		expect(result.current).toBe(true);
		settingsState.settings = { orchestratorMode: "v2" };
		rerender();
		expect(result.current).toBe(true);
	});

	it("follows loaded settings over the last known mode", () => {
		setOrchestratorModeSnapshot("v2");
		settingsState.settings = { orchestratorMode: "v1" };
		const { result } = renderHook(() => useLeftSidebarV2Enabled());
		expect(result.current).toBe(false);
	});

	it("keeps the legacy sidebar before settings load without a last known mode", () => {
		const { result } = renderHook(() => useLeftSidebarV2Enabled());
		expect(result.current).toBe(false);
	});
});
