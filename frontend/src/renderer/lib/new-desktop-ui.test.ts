import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aoBridge } from "./bridge";
import { developerModeStorageKey } from "./window-translucency";
import {
	applyNewDesktopUi,
	newDesktopUiEnabled,
	newDesktopUiStorageKey,
	readStoredNewDesktopUi,
} from "./new-desktop-ui";

describe("Interface v2 preference", () => {
	beforeEach(() => {
		window.localStorage.clear();
	});

	afterEach(() => {
		window.localStorage.clear();
		delete document.documentElement.dataset.newDesktopUi;
		vi.restoreAllMocks();
	});

	it("defaults to on independently of Developer Mode and honors an explicit opt-out", () => {
		expect(readStoredNewDesktopUi()).toBe(true);
		expect(newDesktopUiEnabled({ newDesktopUi: true })).toBe(true);
		expect(newDesktopUiEnabled({ newDesktopUi: false })).toBe(false);

		window.localStorage.setItem(developerModeStorageKey, "false");
		expect(readStoredNewDesktopUi()).toBe(true);

		window.localStorage.setItem(newDesktopUiStorageKey, "false");
		expect(readStoredNewDesktopUi()).toBe(false);

		window.localStorage.setItem(developerModeStorageKey, "true");
		expect(readStoredNewDesktopUi()).toBe(false);

		window.localStorage.setItem(newDesktopUiStorageKey, "true");
		expect(readStoredNewDesktopUi()).toBe(true);
	});

	it("marks the document and reports changes to main without duplicating unchanged values", () => {
		const setInterfaceV2 = vi.spyOn(aoBridge.theme, "setInterfaceV2");

		applyNewDesktopUi(true);
		applyNewDesktopUi(true);
		expect(document.documentElement.dataset.newDesktopUi).toBe("true");
		expect(setInterfaceV2).toHaveBeenCalledTimes(1);
		expect(setInterfaceV2).toHaveBeenLastCalledWith(true);

		applyNewDesktopUi(false);
		applyNewDesktopUi(false);
		expect(document.documentElement.dataset.newDesktopUi).toBeUndefined();
		expect(setInterfaceV2).toHaveBeenCalledTimes(2);
		expect(setInterfaceV2).toHaveBeenLastCalledWith(false);
	});
});
