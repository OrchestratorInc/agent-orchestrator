import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PAGE_SCRIPT, xtermPageHtml } from "./xtermPage";

type Posted = { type: string; message?: string; str?: string };
type WebglMode = "ok" | "absent" | "throws-on-create" | "throws-on-load";

/**
 * Runs the page script against stand-ins for the WebView's DOM, xterm.js and its
 * addons, recording what the page posts to RN and which renderers it loads.
 */
function bootPage({ gpu, webgl = "ok", screen: startScreen }: { gpu: boolean; webgl?: WebglMode; screen?: { offsetWidth: number; offsetHeight: number } }) {
	const posted: Posted[] = [];
	const webgls: FakeWebgl[] = [];
	const listeners: Record<string, (event: { data: unknown }) => void> = {};
	const textarea = { setAttribute: vi.fn() };
	const body = { style: {} as Record<string, string> };
	// A phone-sized grid in CSS pixels; tests grow it to a desktop's.
	const screen = { offsetWidth: 390, offsetHeight: 600, ...startScreen };

	class FakeWebgl {
		disposed = false;
		lose?: () => void;
		constructor() {
			if (webgl === "throws-on-create") throw new Error("WebGL2 not supported");
			webgls.push(this);
		}
		onContextLoss(cb: () => void) {
			this.lose = cb;
		}
		dispose() {
			this.disposed = true;
		}
	}
	class FakeTerminal {
		options: Record<string, unknown>;
		writes: number[][] = [];
		size?: [number, number];
		input?: (str: string) => void;
		constructor(options: Record<string, unknown>) {
			this.options = options;
		}
		loadAddon(addon: unknown) {
			if (webgl === "throws-on-load" && addon instanceof FakeWebgl) throw new Error("WebGL2 not supported");
		}
		open() {}
		onData(cb: (str: string) => void) {
			this.input = cb;
		}
		write(bytes: Uint8Array) {
			this.writes.push([...bytes]);
		}
		resize(cols: number, rows: number) {
			this.size = [cols, rows];
		}
		clear() {}
		focus() {}
	}
	const fit = vi.fn();
	const window: Record<string, unknown> = {
		Terminal: FakeTerminal,
		FitAddon: { FitAddon: class { fit = fit; } },
		ReactNativeWebView: { postMessage: (s: string) => posted.push(JSON.parse(s) as Posted) },
		addEventListener: (type: string, cb: (event: { data: unknown }) => void) => {
			listeners[type] = cb;
		},
		removeEventListener: vi.fn(),
		devicePixelRatio: 3,
	};
	if (webgl !== "absent") window.WebglAddon = { WebglAddon: FakeWebgl };
	const document = {
		head: { appendChild: vi.fn() },
		body,
		createElement: () => ({}),
		getElementById: () => ({}),
		querySelector: (selector: string) => (selector === ".xterm-screen" ? screen : textarea),
	};
	// Node's own atob, which throws on bad input as the WebView's does.
	const atob = (s: string) => globalThis.atob(s);
	new Function("window", "document", "AO_XTERM_OPTIONS", "AO_XTERM_GPU", "atob", PAGE_SCRIPT)(window, document, { fontSize: 12, theme: { foreground: "#fff" } }, gpu, atob);
	(window.onload as () => void)();
	const term = window.terminal as FakeTerminal;
	return {
		window,
		term,
		posted,
		webgls,
		fit,
		textarea,
		body,
		screen,
		send: (data: unknown) => listeners.message({ data }),
		scale: (s: number) => (window.__aoTerminalScale as (s: number) => void)(s),
		live: () => webgls.filter((addon) => !addon.disposed),
	};
}

describe("xterm page", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("boots the contract the enhance script depends on", () => {
		const page = bootPage({ gpu: false });
		expect(page.term).toBeDefined();
		expect(page.window.fitAddon).toBeDefined();
		expect(page.fit).toHaveBeenCalledTimes(1);
		expect(page.term.options).toEqual({ fontSize: 12, theme: { foreground: "#fff" } });
		expect(page.posted).toEqual([]);
		vi.advanceTimersByTime(200);
		expect(page.textarea.setAttribute).toHaveBeenCalledWith("inputmode", "verbatim");
		expect(page.posted).toEqual([{ type: "initialized" }]);
	});

	it("ignores a second boot", () => {
		const page = bootPage({ gpu: false });
		(page.window.onload as () => void)();
		expect(page.posted).toContainEqual({ type: "debug", message: "bridge already installed; ignoring duplicate boot" });
	});

	it("draws with the DOM renderer when the GPU is off", () => {
		const page = bootPage({ gpu: false });
		expect(page.webgls).toHaveLength(0);
		page.scale(1);
		vi.advanceTimersByTime(1000);
		expect(page.webgls).toHaveLength(0);
	});

	it("draws with WebGL when the GPU is on", () => {
		const page = bootPage({ gpu: true });
		expect(page.live()).toHaveLength(1);
	});

	it.each(["absent", "throws-on-create", "throws-on-load"] as const)("falls back to the DOM renderer when WebGL is %s, and still boots", (webgl) => {
		const page = bootPage({ gpu: true, webgl });
		expect(page.live()).toHaveLength(0);
		if (webgl === "throws-on-load") expect(page.webgls[0].disposed).toBe(true);
		if (webgl !== "absent") expect(page.posted.some((m) => m.type === "debug" && m.message?.startsWith("AO_RENDERER dom"))).toBe(true);
		vi.advanceTimersByTime(200);
		expect(page.posted).toContainEqual({ type: "initialized" });
		// Never retried: the DOM renderer keeps drawing.
		page.scale(2);
		page.scale(1);
		vi.advanceTimersByTime(1000);
		expect(page.live()).toHaveLength(0);
	});

	it("gives the GPU up for good once its context is lost", () => {
		const page = bootPage({ gpu: true });
		page.webgls[0].lose?.();
		expect(page.live()).toHaveLength(0);
		expect(page.posted).toContainEqual({ type: "debug", message: "AO_RENDERER dom (GPU context lost)" });
		page.scale(2);
		page.scale(1);
		vi.advanceTimersByTime(1000);
		expect(page.live()).toHaveLength(0);
	});

	it("hands zoomed-in views to the DOM renderer and takes them back once the pinch settles", () => {
		const page = bootPage({ gpu: true });
		page.scale(0.6); // the fit-to-width overview stays on the GPU
		expect(page.live()).toHaveLength(1);
		page.scale(1.4);
		expect(page.live()).toHaveLength(0);
		page.scale(1.8);
		page.scale(1);
		vi.advanceTimersByTime(100);
		expect(page.live()).toHaveLength(0);
		// Back past 1:1 before it settled: no rebuild.
		page.scale(1.2);
		vi.advanceTimersByTime(1000);
		expect(page.live()).toHaveLength(0);
		page.scale(1);
		vi.advanceTimersByTime(150);
		expect(page.live()).toHaveLength(1);
		expect(page.webgls).toHaveLength(2);
	});

	it("checks the grid size before the first WebGL activation", () => {
		const page = bootPage({ gpu: true, screen: { offsetWidth: 1440, offsetHeight: 600 } });
		expect(page.webgls).toHaveLength(0);
		// Once the grid shrinks to fit, the GPU takes over.
		page.screen.offsetWidth = 390;
		page.scale(1);
		vi.advanceTimersByTime(150);
		expect(page.live()).toHaveLength(1);
	});

	it("leaves a grid too large for a full-resolution canvas to the DOM renderer", () => {
		const page = bootPage({ gpu: true });
		expect(page.live()).toHaveLength(1);
		// A co-viewing desktop's 200-column grid: 1440 CSS px, 4320 device px.
		page.screen.offsetWidth = 1440;
		page.scale(1);
		expect(page.live()).toHaveLength(0);
		page.scale(0.27); // its overview is still the same canvas
		vi.advanceTimersByTime(1000);
		expect(page.live()).toHaveLength(0);
		// Back to a phone-sized grid.
		page.screen.offsetWidth = 390;
		page.scale(1);
		vi.advanceTimersByTime(150);
		expect(page.live()).toHaveLength(1);
	});

	it("writes base64 output as bytes, in order", () => {
		const page = bootPage({ gpu: false });
		page.send({ type: "write", b64: Buffer.from([0x1b, 0x5b, 0xff]).toString("base64") });
		page.send({ type: "writeMany", chunks: [Buffer.from("ab").toString("base64"), Buffer.from([0]).toString("base64")] });
		expect(page.term.writes).toEqual([[0x1b, 0x5b, 0xff], [0x61, 0x62], [0]]);
	});

	it("resizes, and merges options without touching the grid", () => {
		const page = bootPage({ gpu: false });
		page.send({ type: "resize", cols: 120, rows: 40 });
		expect(page.term.size).toEqual([120, 40]);
		page.send({ type: "setOptions", opts: { cols: 1, rows: 1, fontSize: 14, theme: { background: "#111" } } });
		expect(page.term.options).toEqual({ fontSize: 14, theme: { foreground: "#fff", background: "#111" } });
		expect(page.body.style.backgroundColor).toBe("#111");
	});

	it("sends typed input to RN", () => {
		const page = bootPage({ gpu: false });
		page.term.input?.("ls\r");
		expect(page.posted).toContainEqual({ type: "input", str: "ls\r" });
	});

	it("reports a bad message instead of throwing", () => {
		const page = bootPage({ gpu: false });
		expect(() => page.send({ type: "write", b64: "%%%" })).not.toThrow();
		expect(page.posted.some((m) => m.message?.startsWith("message handler error"))).toBe(true);
		expect(() => page.send(null)).not.toThrow();
	});
});

describe("xtermPageHtml", () => {
	it("inlines the runtime and the boot options without letting either close the script", () => {
		const html = xtermPageHtml({ runtime: 'var a = "</script><b>";', options: { fontFamily: "</script>" }, gpu: true });
		expect(html.match(/<\/script>/g)).toHaveLength(2);
		expect(html).toContain("var AO_XTERM_GPU = true;");
		expect(html).toContain('<div id="terminal"');
	});

	it("turns the GPU off when asked", () => {
		expect(xtermPageHtml({ runtime: "", options: {}, gpu: false })).toContain("var AO_XTERM_GPU = false;");
	});

	it("paints the theme background, but only a plain colour", () => {
		expect(xtermPageHtml({ runtime: "", options: { theme: { background: "#0a0b0c" } }, gpu: false })).toContain("background-color: #0a0b0c");
		const hostile = xtermPageHtml({ runtime: "", options: { theme: { background: 'red"><script>x()</script>' } }, gpu: false });
		expect(hostile).not.toContain("background-color");
	});
});
