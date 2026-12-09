import { describe, expect, it, vi } from "vitest";
import { ANNOTATE_MESSAGE_TYPE, ANNOTATE_PICKER_SCRIPT, annotateModeScript, parseAnnotatePick } from "./annotatePicker";

type Listener = (event: Record<string, unknown>) => void;

function fakeElement(tag: string, props: Partial<Record<string, unknown>> = {}) {
	const attributes = (props.attributes ?? {}) as Record<string, string>;
	return {
		nodeType: 1,
		tagName: tag.toUpperCase(),
		id: "",
		classList: [] as string[],
		innerText: "",
		parentElement: null as unknown,
		previousElementSibling: null,
		nextElementSibling: null,
		getAttribute: (name: string) => attributes[name] ?? null,
		getBoundingClientRect: () => ({ x: 10, y: 20, left: 10, top: 20, width: 120.4, height: 40 }),
		...props,
	};
}

/** Runs the picker in a fake page and returns what it posts and how to touch it. */
function installPicker(target: ReturnType<typeof fakeElement>) {
	const listeners = new Map<string, Listener[]>();
	const posted: string[] = [];
	const body = { appendChild: vi.fn() };
	const window: Record<string, unknown> = {
		addEventListener: (type: string, listener: Listener) => listeners.set(type, [...(listeners.get(type) ?? []), listener]),
		ReactNativeWebView: { postMessage: (data: string) => posted.push(data) },
	};
	const document = {
		title: "Checkout",
		body,
		documentElement: body,
		elementFromPoint: vi.fn(() => target),
		createElement: () => ({ style: {}, setAttribute: () => {}, parentNode: null }),
		getElementById: () => null,
	};
	const getComputedStyle = () => ({ display: "flex", color: "rgb(0, 0, 0)", fontSize: "14px" });
	const location = { href: "http://phone.local:3011/api/v1/sessions/s1/preview/files/index.html" };
	new Function("window", "document", "getComputedStyle", "location", ANNOTATE_PICKER_SCRIPT)(window, document, getComputedStyle, location);
	const fire = (type: string, event: Record<string, unknown>) => {
		const full = { cancelable: true, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn(), ...event };
		for (const listener of listeners.get(type) ?? []) listener(full);
		return full;
	};
	const tap = (x: number, y: number, endX = x, endY = y) => {
		fire("touchstart", { touches: [{ clientX: x, clientY: y }] });
		return fire("touchend", { changedTouches: [{ clientX: endX, clientY: endY }] });
	};
	const api = window.__aoAnnotate as { set(enabled: boolean, color?: string): void };
	return { posted, tap, fire, api, document };
}

describe("ANNOTATE_PICKER_SCRIPT", () => {
	it("leaves taps alone until comment mode is on", () => {
		const page = installPicker(fakeElement("button"));
		const click = page.fire("click", {});
		expect(page.tap(5, 5).preventDefault).not.toHaveBeenCalled();
		expect(click.stopPropagation).not.toHaveBeenCalled();
		expect(page.posted).toEqual([]);
	});

	it("picks the tapped element in comment mode and keeps it from the page", () => {
		const button = fakeElement("button", { id: "save", innerText: "  Save\n changes ", attributes: { role: "button", "aria-label": "Save changes" } });
		const page = installPicker(button);
		page.api.set(true, "#2563eb");
		const touchEnd = page.tap(50, 60);
		const click = page.fire("click", {});

		expect(touchEnd.preventDefault).toHaveBeenCalled();
		expect(click.preventDefault).toHaveBeenCalled();
		expect(click.stopImmediatePropagation).toHaveBeenCalled();
		expect(page.document.elementFromPoint).toHaveBeenCalledWith(50, 60);
		expect(page.posted).toHaveLength(1);
		const context = parseAnnotatePick(page.posted[0]);
		expect(context).toMatchObject({
			url: "http://phone.local:3011/api/v1/sessions/s1/preview/files/index.html",
			title: "Checkout",
			tag: "button",
			selector: "button#save",
			role: "button",
			ariaLabel: "Save changes",
			visibleText: "Save changes",
			size: { width: 120, height: 40 },
			computedStyle: { display: "flex", fontSize: "14px" },
		});
	});

	it("lets a drag scroll instead of picking", () => {
		const page = installPicker(fakeElement("div"));
		page.api.set(true);
		const touchEnd = page.tap(10, 10, 10, 80);
		expect(touchEnd.preventDefault).not.toHaveBeenCalled();
		expect(page.posted).toEqual([]);
	});

	it("builds a path selector for an element without an id", () => {
		const parent = fakeElement("section", { classList: ["card", "wide", "extra"] });
		const child = fakeElement("p", { parentElement: parent });
		const page = installPicker(child);
		page.api.set(true);
		page.tap(1, 1);
		expect(parseAnnotatePick(page.posted[0])?.selector).toBe("section.card.wide > p");
	});

	it("is turned on and off by annotateModeScript", () => {
		expect(annotateModeScript(true, "#2563eb")).toBe('window.__aoAnnotate && window.__aoAnnotate.set(true, "#2563eb"); true;');
		expect(annotateModeScript(false, "#2563eb")).toContain("set(false,");
	});
});

describe("parseAnnotatePick", () => {
	const valid = {
		type: ANNOTATE_MESSAGE_TYPE,
		context: { url: "http://x/", tag: "a", selector: "a#home", classes: ["nav", 3], size: { width: 1, height: 2 }, rect: { x: 0, y: 0, width: 1, height: 2 }, computedStyle: { color: "red", evil: "x" } },
	};

	it("rebuilds the context from known fields only", () => {
		const context = parseAnnotatePick(JSON.stringify(valid));
		expect(context?.classes).toEqual(["nav"]);
		expect(context?.computedStyle).toEqual({ color: "red" });
		expect(context && "evil" in context.computedStyle).toBe(false);
	});

	it("bounds what the page sends", () => {
		const context = parseAnnotatePick(JSON.stringify({ ...valid, context: { ...valid.context, visibleText: "x".repeat(10_000) } }));
		expect(context?.visibleText).toHaveLength(700);
	});

	it("ignores anything that is not a pick", () => {
		expect(parseAnnotatePick("not json")).toBeNull();
		expect(parseAnnotatePick(JSON.stringify({ type: "other", context: valid.context }))).toBeNull();
		expect(parseAnnotatePick(JSON.stringify({ type: ANNOTATE_MESSAGE_TYPE, context: { ...valid.context, selector: "" } }))).toBeNull();
		expect(parseAnnotatePick(JSON.stringify({ type: ANNOTATE_MESSAGE_TYPE, context: { ...valid.context, size: null } }))).toBeNull();
	});
});
