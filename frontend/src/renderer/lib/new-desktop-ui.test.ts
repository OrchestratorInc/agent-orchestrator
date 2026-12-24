import { afterEach, describe, expect, it } from "vitest";
import { applyNewDesktopUi } from "./new-desktop-ui";

describe("applyNewDesktopUi", () => {
	afterEach(() => {
		delete document.documentElement.dataset.newDesktopUi;
	});

	it("marks the document, whatever was saved for the old Interface v2 switch", () => {
		window.localStorage.setItem("ao.newDesktopUi", "false");
		applyNewDesktopUi();
		applyNewDesktopUi();
		expect(document.documentElement.dataset.newDesktopUi).toBe("true");
		window.localStorage.clear();
	});
});
