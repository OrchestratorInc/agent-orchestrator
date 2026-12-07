import { describe, expect, it } from "vitest";
import { browserAddress, isBlankAddress } from "./browserAddress";

describe("browserAddress", () => {
	it("shows a web page's host without www", () => {
		expect(browserAddress("https://www.facebook.com/login?next=%2F")).toBe("facebook.com");
		expect(browserAddress("https://accounts.google.com/")).toBe("accounts.google.com");
	});

	it("marks a page that isn't encrypted, except on this machine", () => {
		expect(browserAddress("http://example.com/")).toBe("Not secure · example.com");
		expect(browserAddress("http://localhost:8000/index.html")).toBe("localhost");
	});

	it("has none for a page that isn't on the web", () => {
		for (const url of [undefined, "", "about:blank", "data:text/html,hi", "chrome://newtab", "not a url"]) expect(browserAddress(url)).toBeUndefined();
	});
});

describe("isBlankAddress", () => {
	it("is a page with nothing to edit: none, about: pages and a browser's new tab", () => {
		for (const url of [undefined, "", "about:blank", "about:srcdoc", "chrome://newtab/", "chrome://new-tab-page/"]) expect(isBlankAddress(url)).toBe(true);
		for (const url of ["https://example.com/", "http://localhost:8000/", "data:text/html,hi"]) expect(isBlankAddress(url)).toBe(false);
	});
});
