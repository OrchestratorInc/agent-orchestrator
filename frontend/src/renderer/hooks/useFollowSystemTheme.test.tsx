import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aoBridge } from "../lib/bridge";
import { useUiStore } from "../stores/ui-store";
import { useFollowSystemTheme } from "./useFollowSystemTheme";

describe("useFollowSystemTheme", () => {
	beforeEach(() => {
		window.localStorage.clear();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("re-reads main's appearance when the window regains focus, catching a change it missed", async () => {
		// The page still shows dark (the test media query never moves), but the
		// window material turned light while the app was in the background.
		useUiStore.setState({ themePreference: "dark", resolvedTheme: "dark" });
		const lookup = vi.spyOn(aoBridge.theme, "systemAppearance").mockResolvedValue("dark");
		useUiStore.getState().setThemePreference("system");
		await waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
		expect(useUiStore.getState().resolvedTheme).toBe("dark");
		lookup.mockResolvedValue("light");
		renderHook(() => useFollowSystemTheme());

		act(() => {
			window.dispatchEvent(new Event("focus"));
		});

		await waitFor(() => expect(useUiStore.getState().resolvedTheme).toBe("light"));
		expect(document.documentElement.dataset.theme).toBe("light");
		expect(window.localStorage.getItem("ao.theme")).toBe("system");
	});

	it("does not re-check while Light or Dark is chosen", () => {
		useUiStore.setState({ themePreference: "dark", resolvedTheme: "dark" });
		const lookup = vi.spyOn(aoBridge.theme, "systemAppearance").mockResolvedValue("light");
		renderHook(() => useFollowSystemTheme());

		act(() => {
			window.dispatchEvent(new Event("focus"));
			document.dispatchEvent(new Event("visibilitychange"));
		});

		expect(lookup).not.toHaveBeenCalled();
		expect(useUiStore.getState().resolvedTheme).toBe("dark");
	});
});
