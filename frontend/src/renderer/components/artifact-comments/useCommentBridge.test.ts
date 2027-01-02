import { afterEach, describe, expect, it } from "vitest";
import { commentBridgeTheme, noteBridgeTheme } from "./useCommentBridge";

describe("noteBridgeTheme", () => {
	afterEach(() => delete document.documentElement.dataset.theme);

	it("keeps the comment accent in the dark theme, where the page's white pin numbers would not read on the primary", () => {
		document.documentElement.dataset.theme = "dark";
		expect(noteBridgeTheme()).toEqual(commentBridgeTheme());
	});

	it("uses the primary color in the light theme, as a chat annotation does", () => {
		document.documentElement.dataset.theme = "light";
		document.documentElement.style.setProperty("--primary", "rgb(20, 20, 20)");
		document.documentElement.style.setProperty("--color-brand-logo", "rgb(0, 0, 255)");
		try {
			expect(noteBridgeTheme().accent).not.toEqual(commentBridgeTheme().accent);
		} finally {
			document.documentElement.style.removeProperty("--primary");
			document.documentElement.style.removeProperty("--color-brand-logo");
		}
	});
});
