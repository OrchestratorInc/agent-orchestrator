import { describe, expect, it } from "vitest";
import { browserAddress } from "./browserAddress";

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
