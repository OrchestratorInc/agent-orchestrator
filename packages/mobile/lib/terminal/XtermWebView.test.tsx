import { createElement, createRef } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true });

const fixtures = vi.hoisted(() => ({
	platform: { OS: "ios" },
	loaded: undefined as string | undefined,
	load: vi.fn<() => Promise<string>>(),
}));

vi.mock("react-native", () => ({ Platform: fixtures.platform, View: "View" }));
vi.mock("react-native-webview", () => ({ WebView: "WebView" }));
vi.mock("./xtermRuntime", () => ({ loadedXtermRuntime: () => fixtures.loaded, loadXtermRuntime: fixtures.load }));

import { bytesToBase64, XtermJsWebView, type XtermJsWebViewProps, type XtermWebViewHandle } from "./XtermWebView";

type Sent = { type: string; b64?: string; chunks?: string[]; cols?: number; rows?: number; opts?: Record<string, unknown> };

let frames: Array<() => void> = [];
let webView: { injectJavaScript: ReturnType<typeof vi.fn>; requestFocus: ReturnType<typeof vi.fn> };
let renderer: ReactTestRenderer | undefined;

/** Every bridge message RN has injected into the page so far. */
function sent(): Sent[] {
	return webView.injectJavaScript.mock.calls.map(([js]) => {
		const match = /data:(.*)\}\)\); true;$/.exec(String(js));
		return JSON.parse(match ? match[1] : "null") as Sent;
	});
}

function runFrames() {
	const due = frames;
	frames = [];
	for (const frame of due) frame();
}

async function mount(props: Partial<XtermJsWebViewProps> = {}) {
	const ref = createRef<XtermWebViewHandle>() as XtermJsWebViewProps["ref"];
	await act(async () => {
		renderer = create(createElement(XtermJsWebView, { ref, ...props }), {
			createNodeMock: (element) => (element.type === "WebView" ? webView : null),
		});
	});
	return { ref, view: () => renderer!.root.findByType("WebView" as never) as unknown as { props: Record<string, any> } };
}

beforeEach(() => {
	frames = [];
	let id = 0;
	vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
		frames.push(cb);
		return ++id;
	});
	vi.stubGlobal("cancelAnimationFrame", () => {
		frames = [];
	});
	webView = { injectJavaScript: vi.fn(), requestFocus: vi.fn() };
	fixtures.platform.OS = "ios";
	fixtures.loaded = "/*runtime*/";
	fixtures.load.mockReset();
});

afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.unstubAllGlobals();
});

describe("bytesToBase64", () => {
	it("matches standard base64 for every length, including past one apply chunk", () => {
		for (const length of [0, 1, 2, 3, 4, 0x7fff, 0x8000, 0x8001, 70_001]) {
			const bytes = new Uint8Array(length).map((_, i) => (i * 131 + 7) & 0xff);
			expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
		}
	});
});

describe("XtermJsWebView", () => {
	it("loads the page with the runtime and boot options", async () => {
		const { view } = await mount({ xtermOptions: { fontSize: 13 } });
		const source = view().props.source as { html: string; baseUrl: string };
		expect(source.baseUrl).toBe("https://localhost/");
		expect(source.html).toContain("/*runtime*/");
		expect(source.html).toContain('\\"fontSize\\":13');
		// The old package's defaults still apply under the caller's options.
		expect(source.html).toContain('\\"convertEol\\":true');
	});

	it("uses the GPU by default on iOS only, and on request", async () => {
		expect(((await mount()).view().props.source as { html: string }).html).toContain("AO_XTERM_GPU = true");
		act(() => renderer?.unmount());
		fixtures.platform.OS = "android";
		expect(((await mount()).view().props.source as { html: string }).html).toContain("AO_XTERM_GPU = false");
		act(() => renderer?.unmount());
		expect(((await mount({ gpu: true })).view().props.source as { html: string }).html).toContain("AO_XTERM_GPU = true");
	});

	it("rebuilds the page with the current options, and only when its HTML inputs change", async () => {
		const { ref, view } = await mount({ xtermOptions: { fontSize: 11 } });
		const first = view().props.source.html as string;
		await act(async () => renderer!.update(createElement(XtermJsWebView, { ref, xtermOptions: { fontSize: 15 } })));
		expect(view().props.source.html).toBe(first);
		await act(async () => renderer!.update(createElement(XtermJsWebView, { ref, xtermOptions: { fontSize: 15 }, gpu: false })));
		expect(view().props.source.html).toContain('\\"fontSize\\":15');
	});

	it("treats a rebuilt page as new: options are re-sent once it is up", async () => {
		const { ref, view } = await mount({ autoFit: false, xtermOptions: { fontSize: 11 } });
		const message = (data: unknown) => act(() => view().props.onMessage({ nativeEvent: { data: JSON.stringify(data) } }));
		message({ type: "initialized" });
		expect(sent()).toHaveLength(1);
		ref.current!.write(new Uint8Array([7]));
		await act(async () => renderer!.update(createElement(XtermJsWebView, { ref, autoFit: false, xtermOptions: { fontSize: 11 }, gpu: false })));
		// Output batched for the old page is dropped, not written into the new one.
		runFrames();
		expect(sent()).toHaveLength(1);
		message({ type: "initialized" });
		expect(sent()).toEqual([sent()[0], { type: "setOptions", opts: expect.objectContaining({ fontSize: 11 }) }]);
	});

	it("holds the space until the runtime is read, then shows the page", async () => {
		fixtures.loaded = undefined;
		let resolve!: (text: string) => void;
		fixtures.load.mockReturnValue(new Promise((r) => (resolve = r)));
		await mount({ style: { flex: 1 } });
		expect(renderer!.root.findAllByType("WebView" as never)).toHaveLength(0);
		expect(renderer!.root.findByType("View" as never).props.style).toEqual({ flex: 1 });
		await act(async () => resolve("/*late*/"));
		expect((renderer!.root.findByType("WebView" as never).props.source as { html: string }).html).toContain("/*late*/");
	});

	it("says the terminal is unavailable when the runtime cannot be read", async () => {
		fixtures.loaded = undefined;
		fixtures.load.mockRejectedValue(new Error("gone"));
		const onUnavailable = vi.fn();
		await mount({ onUnavailable, logger: { error: vi.fn() } });
		expect(onUnavailable).toHaveBeenCalledTimes(1);
		expect(renderer!.root.findAllByType("WebView" as never)).toHaveLength(0);
	});

	it("batches the writes of one frame into one message, in order", async () => {
		const { ref } = await mount();
		ref.current!.write(new Uint8Array([1, 2]));
		ref.current!.write(new Uint8Array([3]));
		ref.current!.write(new Uint8Array([]));
		expect(sent()).toEqual([]);
		runFrames();
		expect(sent()).toEqual([{ type: "write", b64: Buffer.from([1, 2, 3]).toString("base64") }]);
		runFrames();
		expect(sent()).toHaveLength(1);
	});

	it("sends a batch at once past the threshold", async () => {
		const { ref } = await mount({ coalescingThreshold: 4 });
		ref.current!.write(new Uint8Array([1, 2]));
		ref.current!.write(new Uint8Array([3, 4, 5]));
		expect(sent()).toEqual([{ type: "write", b64: Buffer.from([1, 2, 3, 4, 5]).toString("base64") }]);
		runFrames();
		expect(sent()).toHaveLength(1);
	});

	it("flushes held output ahead of a writeMany", async () => {
		const { ref } = await mount();
		ref.current!.write(new Uint8Array([9]));
		ref.current!.writeMany([new Uint8Array([1]), new Uint8Array([2])]);
		expect(sent()).toEqual([
			{ type: "write", b64: Buffer.from([9]).toString("base64") },
			{ type: "writeMany", chunks: [Buffer.from([1]).toString("base64"), Buffer.from([2]).toString("base64")] },
		]);
	});

	it("passes resize, focus and scripts through, fitting only when asked to", async () => {
		const { ref } = await mount({ autoFit: false });
		ref.current!.resize({ cols: 80, rows: 24 });
		ref.current!.focus();
		ref.current!.injectJavaScript("window.x(); true;");
		expect(sent().slice(0, 2)).toEqual([{ type: "resize", cols: 80, rows: 24 }, { type: "focus" }]);
		expect(webView.requestFocus).toHaveBeenCalled();
		expect(webView.injectJavaScript).toHaveBeenLastCalledWith("window.x(); true;");
	});

	it("routes the page's messages", async () => {
		const onInitialized = vi.fn();
		const onData = vi.fn();
		const log = vi.fn();
		const { view } = await mount({ onInitialized, onData, logger: { log }, autoFit: false, xtermOptions: { fontSize: 11 } });
		const message = (data: unknown) => act(() => view().props.onMessage({ nativeEvent: { data: JSON.stringify(data) } }));
		message({ type: "input", str: "q" });
		expect(onData).toHaveBeenCalledWith("q");
		message({ type: "debug", message: "FRESSH_DIMS 80 24" });
		expect(log).toHaveBeenLastCalledWith("received debug msg from webview: ", "FRESSH_DIMS 80 24");
		expect(sent()).toEqual([]);
		message({ type: "initialized" });
		expect(onInitialized).toHaveBeenCalledTimes(1);
		// Options reach the page once it is up, as they did through the old package.
		expect(sent()).toEqual([{ type: "setOptions", opts: expect.objectContaining({ fontSize: 11, convertEol: true }) }]);
	});

	it("keeps its own message bridge when the caller passes onMessage", async () => {
		const onInitialized = vi.fn();
		const callerOnMessage = vi.fn();
		const { view } = await mount({ onInitialized, webViewOptions: { onMessage: callerOnMessage } });
		act(() => view().props.onMessage({ nativeEvent: { data: JSON.stringify({ type: "initialized" }) } }));
		expect(onInitialized).toHaveBeenCalledTimes(1);
		expect(callerOnMessage).not.toHaveBeenCalled();
		const other = { nativeEvent: { data: JSON.stringify({ type: "custom" }) } };
		act(() => view().props.onMessage(other));
		expect(callerOnMessage).toHaveBeenCalledWith(other);
	});

	it("keeps the caller's WebView options and crash handlers", async () => {
		const onRenderProcessGone = vi.fn();
		const { view } = await mount({ webViewOptions: { injectedJavaScript: "enhance()", onRenderProcessGone } });
		expect(view().props.injectedJavaScript).toBe("enhance()");
		expect(view().props.textZoom).toBe(100);
		view().props.onRenderProcessGone({ nativeEvent: {} });
		expect(onRenderProcessGone).toHaveBeenCalledTimes(1);
	});
});
