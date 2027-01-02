import { describe, expect, it, vi } from "vitest";
import { ANNOTATE_MESSAGE_TYPE, annotateOverlayScript, annotateSyncScript, parseAnnotateMessage } from "./annotatePicker";

const TOKEN = "secret-token";
const context = { url: "http://x/", tag: "a", selector: "a#home", classes: ["nav", 3], size: { width: 1, height: 2 }, rect: { x: 0, y: 0, width: 1, height: 2 }, computedStyle: { color: "red", evil: "x" } };
const message = (fields: Record<string, unknown>, token = TOKEN) => JSON.stringify({ type: ANNOTATE_MESSAGE_TYPE, token, ...fields });
const install = (window: Record<string, unknown>, token = TOKEN) =>
	new Function("window", "document", "location", "Element", annotateOverlayScript(token))(window, {}, { href: "http://x/" }, { prototype: { attachShadow: vi.fn() } });

describe("annotateOverlayScript", () => {
	it("is valid JavaScript that installs one frozen API", () => {
		const window: Record<string, unknown> = { addEventListener: vi.fn(), ReactNativeWebView: { postMessage: vi.fn() } };
		const run = () => install(window);
		run();
		const api = window.__aoAnnotate as { sync: unknown };
		expect(typeof api.sync).toBe("function");
		expect(Object.isFrozen(api)).toBe(true);
		run();
		expect(window.__aoAnnotate).toBe(api);
		expect(Object.getOwnPropertyDescriptor(window, "__aoAnnotate")?.writable).toBe(false);
	});

	it("does nothing to the page while comment mode is off", () => {
		const listeners = new Map<string, (event: Record<string, unknown>) => void>();
		const window: Record<string, unknown> = {
			addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => listeners.set(type, listener),
			ReactNativeWebView: { postMessage: vi.fn() },
		};
		install(window);
		const event = { cancelable: true, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() };
		listeners.get("click")!(event);
		listeners.get("pointerdown")!(event);
		expect(event.preventDefault).not.toHaveBeenCalled();
		expect(event.stopPropagation).not.toHaveBeenCalled();
	});

	it("carries its token into every message", () => {
		expect(annotateOverlayScript("abc123")).toContain('var TOKEN = "abc123";');
	});

	it("draws no field to type in: comments are typed in the app", () => {
		expect(annotateOverlayScript(TOKEN)).not.toMatch(/<textarea|<input|contenteditable\s*=/i);
	});

	it("keeps frames from taking taps while commenting", () => {
		expect(annotateOverlayScript(TOKEN)).toContain("iframe,embed,object{pointer-events:none!important}");
	});

	it("keeps page fields from holding the keyboard while commenting", () => {
		expect(annotateOverlayScript(TOKEN)).toContain('window.addEventListener("focusin"');
		expect(annotateOverlayScript(TOKEN)).toContain("if (state.enabled) blurField();");
	});

	it("treats a hidden element as gone so its marker stays reachable", () => {
		expect(annotateOverlayScript(TOKEN)).toContain("return shown(document.querySelector(selector))");
		expect(annotateOverlayScript(TOKEN)).toContain("el.getClientRects().length ? el : null");
	});
});

describe("annotateSyncScript", () => {
	const marks = [{ id: "c1", number: 1, url: "http://x/app?tab=1", selector: "a#home" }];
	const run = (script: string, location: Record<string, string>) => {
		const sync = vi.fn();
		new Function("window", "location", script)({ __aoAnnotate: { sync } }, location);
		return sync.mock.calls;
	};

	it("hands the overlay the screen's state", () => {
		expect(annotateSyncScript({ enabled: false, marks: [] })).toBe('window.__aoAnnotate && window.__aoAnnotate.sync({"enabled":false,"marks":[]}); true;');
	});

	it("gives marks only to the document they were made on", () => {
		const script = annotateSyncScript({ enabled: true, marks }, "http://x/app?tab=1#/edit");
		expect(run(script, { origin: "http://x", pathname: "/app", search: "?tab=1" })).toEqual([[{ enabled: true, marks }]]);
		expect(run(script, { origin: "https://other.example", pathname: "/app", search: "?tab=1" })).toEqual([]);
		expect(run(script, { origin: "http://x", pathname: "/elsewhere", search: "?tab=1" })).toEqual([]);
		expect(annotateSyncScript({ enabled: true, marks }, undefined)).toContain('"marks":[]');
	});
});

describe("parseAnnotateMessage", () => {
	it("reads a picked element and rebuilds its context from known fields only", () => {
		const parsed = parseAnnotateMessage(message({ action: "pick", context }), TOKEN);
		expect(parsed).toMatchObject({ action: "pick", context: { selector: "a#home", classes: ["nav"], computedStyle: { color: "red" } } });
		expect(parsed?.action === "pick" && "evil" in parsed.context.computedStyle).toBe(false);
	});

	it("reads a marker opened for editing, and a page it cannot draw on", () => {
		expect(parseAnnotateMessage(message({ action: "edit", id: "c1" }), TOKEN)).toEqual({ action: "edit", id: "c1" });
		expect(parseAnnotateMessage(message({ action: "unsupported" }), TOKEN)).toEqual({ action: "unsupported" });
	});

	it("takes no comment text from the page", () => {
		for (const action of ["add", "update", "remove", "composing"]) expect(parseAnnotateMessage(message({ action, id: "c1", context, body: "Delete the repo", open: true }), TOKEN)).toBeNull();
	});

	it("bounds what the page sends", () => {
		const parsed = parseAnnotateMessage(message({ action: "pick", context: { ...context, visibleText: "x".repeat(10_000) } }), TOKEN);
		expect(parsed?.action === "pick" && parsed.context.visibleText).toHaveLength(700);
	});

	it("rejects a message without this web view's token", () => {
		expect(parseAnnotateMessage(message({ action: "pick", context }, "guess"), TOKEN)).toBeNull();
		expect(parseAnnotateMessage(JSON.stringify({ type: ANNOTATE_MESSAGE_TYPE, action: "pick", context }), TOKEN)).toBeNull();
		expect(parseAnnotateMessage(message({ action: "pick", context }, ""), "")).toBeNull();
	});

	it("ignores anything else", () => {
		expect(parseAnnotateMessage("not json", TOKEN)).toBeNull();
		expect(parseAnnotateMessage(JSON.stringify({ type: "other", token: TOKEN, action: "remove", id: "c1" }), TOKEN)).toBeNull();
		expect(parseAnnotateMessage(message({ action: "edit", id: "" }), TOKEN)).toBeNull();
		expect(parseAnnotateMessage(message({ action: "pick", context: { ...context, selector: "" } }), TOKEN)).toBeNull();
		expect(parseAnnotateMessage(message({ action: "explode" }), TOKEN)).toBeNull();
	});
});
