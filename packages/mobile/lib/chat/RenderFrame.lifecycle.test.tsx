import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
	View: "View",
	Text: "Text",
	Pressable: "Pressable",
	Platform: { OS: "ios" },
	StyleSheet: { create: (styles: object) => styles, absoluteFill: {} },
	useWindowDimensions: () => ({ width: 390, height: 800 }),
}));
const router = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("expo-router", () => ({ useRouter: () => router }));
vi.mock("react-native-webview", () => ({ WebView: "WebView" }));
// Like the real hook, focus changes re-render through a subscription, past React.memo.
const navigation = vi.hoisted(() => ({ focused: true, listeners: new Set<() => void>() }));
vi.mock("expo-router/react-navigation", async () => {
	const React = await import("react");
	const subscribe = (listener: () => void) => { navigation.listeners.add(listener); return () => { navigation.listeners.delete(listener); }; };
	return { useIsFocused: () => React.useSyncExternalStore(subscribe, () => navigation.focused) };
});
vi.mock("expo-linking", () => ({ openURL: vi.fn() }));
vi.mock("../config", () => ({ authHeaders: () => ({ Authorization: "Bearer test" }), httpBase: () => "http://lab:3011", machineIdentity: () => "host.lab-host" }));
vi.mock("../haptics", () => ({ haptics: { tap: () => {} } }));
vi.mock("../store", () => {
	const app = { config: { host: "lab", httpPort: "3011", muxPort: "", password: "test" }, currentHostId: "lab-host" };
	return {
		useApp: () => app,
		useAppSelector: <T,>(selector: (state: typeof app) => T) => selector(app),
	};
});
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: () => "#000" });
	return { useTheme: () => theme, useThemeState: () => ({ scheme: "dark" }), useThemedStyles: (factory: (t: unknown) => unknown) => factory(theme) };
});
vi.mock("./RenderSkeleton", () => ({ RenderSkeleton: "RenderSkeleton" }));
vi.mock("./renderHeightStore", () => ({ startRenderHeightStore: () => {} }));

import { RenderDocument, RenderFrame, useRenderSource } from "./RenderFrame";
import { notifyRenderViewport } from "./renderFrameModel";

function Expanded({ path }: { path: string }) {
	return <RenderDocument pageSource={useRenderSource(path)} displayMode="fullscreen" onReady={() => {}} onGone={() => {}} onFailed={() => {}} />;
}

const render = { id: "page", title: "Page", height: 300, path: "/api/v1/sessions/s/renders/page" };
// Where the frame sits in the window; measureInWindow reads it.
let frameTop = 100;
let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	frameTop = 100;
	navigation.focused = true;
	act(() => {
		renderer = create(<RenderFrame render={render} />, {
			createNodeMock: () => ({
				measureInWindow: (callback: (x: number, y: number, w: number, h: number) => void) => callback(0, frameTop, 350, 300),
				injectJavaScript: () => {},
			}),
		});
	});
	// Layout gives the frame a width and a first measure; it is on screen, so its page mounts.
	act(() => frame().props.onLayout({ nativeEvent: { layout: { width: 350 } } }));
});

afterEach(() => {
	act(() => renderer?.unmount());
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const frame = () => renderer!.root.findAll((node) => node.type === ("View" as never) && typeof node.props.onLayout === "function")[0];
const webView = () => renderer!.root.findAll((node) => node.type === ("WebView" as never))[0];
const skeletonShown = () => renderer!.root.findAll((node) => node.type === ("RenderSkeleton" as never)).length > 0;
// Viewport checks run on the next frame.
const moveFrame = (top: number) => act(() => { frameTop = top; notifyRenderViewport(); vi.advanceTimersByTime(20); });
const setFocused = (focused: boolean) => act(() => { navigation.focused = focused; for (const listener of navigation.listeners) listener(); });

it("keeps the skeleton for a page that returns after leaving range mid-load", () => {
	expect(webView()).toBeDefined();
	// The page's document loads, which arms the fallback that shows a page that never reports a height.
	act(() => webView().props.onLoadEnd());
	// Scrolled far out of range before the page reported its height: the WebView goes.
	moveFrame(10_000);
	act(() => { vi.advanceTimersByTime(500); });
	expect(webView()).toBeUndefined();
	// The old page's fallback would have fired by now.
	act(() => { vi.advanceTimersByTime(5_000); });
	// Back in range: a fresh WebView loads, and the skeleton covers it until its height arrives.
	moveFrame(100);
	expect(webView()).toBeDefined();
	expect(skeletonShown()).toBe(true);
});

it("keeps the skeleton for a page remounted after its process died", () => {
	act(() => webView().props.onLoadEnd());
	// The OS ends the page's process; the frame mounts the page afresh.
	act(() => webView().props.onRenderProcessGone());
	expect(webView()).toBeDefined();
	act(() => { vi.advanceTimersByTime(5_000); });
	expect(skeletonShown()).toBe(true);
});

it("still shows a page that loads but never reports a height", () => {
	act(() => webView().props.onLoadEnd());
	expect(skeletonShown()).toBe(true);
	act(() => { vi.advanceTimersByTime(5_000); });
	expect(skeletonShown()).toBe(false);
});

it("shows the page as soon as it reports its height", () => {
	act(() => webView().props.onLoadEnd());
	act(() => webView().props.onMessage({ nativeEvent: { data: JSON.stringify({ type: "height", height: 280 }) } }));
	expect(skeletonShown()).toBe(false);
});

it("keeps a page through a moment out of range, as when earlier history loads above it", () => {
	const page = webView();
	act(() => page.props.onMessage({ nativeEvent: { data: JSON.stringify({ type: "height", height: 280 }) } }));
	// The list lays out with everything pushed down, then the scroll anchor puts it back.
	moveFrame(10_000);
	act(() => { vi.advanceTimersByTime(100); });
	moveFrame(100);
	act(() => { vi.advanceTimersByTime(1_000); });
	// The same WebView, still showing its page: nothing unloaded or reloaded.
	expect(webView()).toBe(page);
	expect(skeletonShown()).toBe(false);
});

it("lets a page go once it has really left range", () => {
	moveFrame(10_000);
	act(() => { vi.advanceTimersByTime(300); });
	expect(webView()).toBeDefined();
	act(() => { vi.advanceTimersByTime(200); });
	expect(webView()).toBeUndefined();
});

it("lets its page go under a pushed screen and loads it again on return", () => {
	act(() => webView().props.onMessage({ nativeEvent: { data: JSON.stringify({ type: "height", height: 280 }) } }));
	// Another screen is pushed over the session: the frame is still laid out "in view".
	setFocused(false);
	act(() => { vi.advanceTimersByTime(500); });
	expect(webView()).toBeUndefined();
	setFocused(true);
	expect(webView()).toBeDefined();
});

// The page opens larger as a route of its own, with a native header and the
// platform's own dismissal, rather than a modal drawn over the conversation.
it("expands into the viewer route for its page and machine", () => {
	const expand = renderer!.root.findAll((node) => node.type === ("Pressable" as never) && node.props.accessibilityLabel === "Expand Page")[0];
	act(() => expand.props.onPress());
	expect(router.push).toHaveBeenCalledWith({ pathname: "/render", params: { path: render.path, title: "Page", hostId: "lab-host" } });
	expect(renderer!.root.findAll((node) => node.type === ("Modal" as never))).toHaveLength(0);
});

// An inline frame stays live off screen and a tap opens the viewer instead of
// reaching the page, so it keeps the default policy (nothing plays with sound
// unprompted); the fullscreen viewer is the page on screen and plays inline.
it("plays media unprompted only in the viewer, never in an inline frame", () => {
	const inline = webView().props;
	expect(inline.allowsInlineMediaPlayback).toBeUndefined();
	expect(inline.mediaPlaybackRequiresUserAction).toBeUndefined();
	let viewer: ReactTestRenderer | undefined;
	act(() => {
		viewer = create(<Expanded path={render.path} />, { createNodeMock: () => ({ injectJavaScript: () => {} }) });
	});
	const fullscreen = viewer!.root.findAll((node) => node.type === ("WebView" as never))[0].props;
	expect(fullscreen).toMatchObject({ allowsInlineMediaPlayback: true, mediaPlaybackRequiresUserAction: false });
	act(() => viewer?.unmount());
});

it("keeps cloud HTML inside the sandbox and credentials outside the WebView", async () => {
	const { CloudRenderAccessProvider } = await import("./cloudRenderSource");
	const { readCloudRenderRef } = await import("./renderFrameModel");
	const cloudPath = "/api/cloud/v1/orgs/o/sessions/s/renders/r1";
	// The session's own conversation named it.
	readCloudRenderRef({ event: "render", render: { id: "r1", title: "Chart", height: 300, path: cloudPath } }, "o", "s");
	const access = vi.fn(async () => '<p title="sample">Chart</p></iframe><script>window.test = true</script>');
	let cloud: ReactTestRenderer | undefined;
	await act(async () => {
		cloud = create(
			<CloudRenderAccessProvider value={access}>
				<Expanded path={cloudPath} />
			</CloudRenderAccessProvider>,
			{ createNodeMock: () => ({ injectJavaScript: () => {} }) },
		);
	});
	expect(access).toHaveBeenCalledWith({ orgId: "o", sessionId: "s", renderId: "r1" }, expect.any(AbortSignal));
	const { source, onShouldStartLoadWithRequest } = cloud!.root.findAll((node) => node.type === ("WebView" as never))[0].props;
	expect(Object.keys(source)).toEqual(["html"]);
	expect(source.html).toContain('<iframe sandbox="allow-scripts allow-forms" srcdoc="&lt;p title=&quot;sample&quot;');
	expect(source.html).not.toContain("<script>window.test");
	expect(source.html).not.toContain("Bearer");
	expect(onShouldStartLoadWithRequest({ url: "https://example.test/" })).toBe(false);
	expect(onShouldStartLoadWithRequest({ url: "about:srcdoc" })).toBe(true);
	act(() => cloud?.unmount());
});

it("offers a retry for a cloud page this phone could not get, instead of loading anything", async () => {
	const { CloudRenderAccessProvider } = await import("./cloudRenderSource");
	const { readCloudRenderRef } = await import("./renderFrameModel");
	const cloudRender = readCloudRenderRef({ event: "render", render: { id: "r1", title: "Chart", height: 300, path: "/api/cloud/v1/orgs/o/sessions/s/renders/r1" } }, "o", "s")!;
	const access = vi.fn(async () => { throw new Error("refused"); });
	frameTop = 10_000;
	let cloud: ReactTestRenderer | undefined;
	await act(async () => {
		cloud = create(<CloudRenderAccessProvider value={access}><RenderFrame render={cloudRender} /></CloudRenderAccessProvider>, {
			createNodeMock: () => ({ measureInWindow: (cb: (...args: number[]) => void) => cb(0, frameTop, 350, 300) }),
		});
	});
	expect(access).not.toHaveBeenCalled();
	await act(async () => {
		frameTop = 100;
		const row = cloud!.root.findAll((node) => typeof node.props.onLayout === "function")[0];
		row.props.onLayout({ nativeEvent: { layout: { width: 350 } } });
	});
	expect(cloud!.root.findAll((node) => node.type === ("WebView" as never))).toHaveLength(0);
	const retry = cloud!.root.findAll((node) => node.type === ("Pressable" as never) && node.props.accessibilityLabel === "Retry loading Chart")[0];
	expect(retry.props.disabled).toBe(false);
	await act(async () => { retry.props.onPress(); });
	expect(access).toHaveBeenCalledTimes(2);
	act(() => cloud?.unmount());
});

// A machine's chat row, or a link, naming a cloud page no cloud conversation
// in this app named: the phone asks Cloud for nothing and loads nothing.
it("never asks Cloud for a cloud page its own conversation did not name", async () => {
	const { CloudRenderAccessProvider } = await import("./cloudRenderSource");
	const elsewhere = { id: "r9", title: "Elsewhere", height: 300, path: "/api/cloud/v1/orgs/o/sessions/other/renders/r9" };
	const access = vi.fn(async () => "<p>Other session</p>");
	let cloud: ReactTestRenderer | undefined;
	await act(async () => {
		cloud = create(
			<CloudRenderAccessProvider value={access}>
				<Expanded path={elsewhere.path} />
				<RenderFrame render={elsewhere} />
			</CloudRenderAccessProvider>,
			{ createNodeMock: () => ({ injectJavaScript: () => {}, measureInWindow: () => {} }) },
		);
	});
	expect(access).not.toHaveBeenCalled();
	for (const view of cloud!.root.findAll((node) => node.type === ("WebView" as never))) expect(view.props.source?.uri).toBeUndefined();
	act(() => cloud?.unmount());
});
