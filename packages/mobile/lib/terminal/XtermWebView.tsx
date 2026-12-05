import type React from "react";
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { xtermPageHtml, type XtermInbound, type XtermOutbound } from "./xtermPage";
import { loadedXtermRuntime, loadXtermRuntime } from "./xtermRuntime";

/**
 * The phone's xterm, in a WebView. It replaces @fressh/react-native-xtermjs-webview
 * 0.0.8 with the same props and handle, so the terminal screens kept their code,
 * and keeps its behaviour: output is batched to one write per frame (sooner past
 * 8 KB), options are re-sent when they change, and the page's input and debug
 * messages reach `onData` and `logger.log`.
 *
 * What changed is underneath. The page runs xterm.js 5.5 (the version the old
 * package bundled) from an asset the build ships, draws through the GPU where
 * that is safe (see xtermPage), and output crosses into it with the platform's
 * own base64 rather than a JavaScript one.
 */

type TerminalOptions = Record<string, unknown>;
type WebViewOptions = React.ComponentProps<typeof WebView>;
type UserControllableWebViewProps = Omit<WebViewOptions, "source" | "style" | "injectedJavaScriptBeforeContentLoaded">;

export type XtermWebViewHandle = {
	/** Bytes for the terminal, batched to one write per frame. */
	write: (data: Uint8Array) => void;
	/** Many chunks in one message, after anything still batched. */
	writeMany: (chunks: Uint8Array[]) => void;
	/** Sends batched output now. */
	flush: () => void;
	clear: () => void;
	focus: () => void;
	resize: (size: { cols: number; rows: number }) => void;
	fit: () => void;
	injectJavaScript: (script: string) => void;
};

export type XtermJsWebViewProps = {
	ref: React.RefObject<XtermWebViewHandle | null>;
	style?: WebViewOptions["style"];
	webViewOptions?: UserControllableWebViewProps;
	xtermOptions?: TerminalOptions;
	onInitialized?: () => void;
	onData?: (data: string) => void;
	logger?: {
		debug?: (...args: unknown[]) => void;
		log?: (...args: unknown[]) => void;
		warn?: (...args: unknown[]) => void;
		error?: (...args: unknown[]) => void;
	};
	coalescingThreshold?: number;
	autoFit?: boolean;
	/**
	 * Draw through WebGL where the page can (see xtermPage). On by default on
	 * iOS only: Android's WebView has blanked GPU-composited terminals on some
	 * devices before (see the androidLayerType note in TerminalSessionScreen).
	 */
	gpu?: boolean;
	/** The terminal could not load at all (its bundled xterm.js was unreadable). */
	onUnavailable?: () => void;
};

const DEFAULT_COALESCING_THRESHOLD = 8 * 1024;

const DEFAULT_WEBVIEW_PROPS: WebViewOptions = {
	// iOS
	keyboardDisplayRequiresUserAction: false,
	pullToRefreshEnabled: false,
	bounces: false,
	textInteractionEnabled: false,
	allowsLinkPreview: false,
	// Android
	setSupportMultipleWindows: false,
	overScrollMode: "never",
	setBuiltInZoomControls: false,
	setDisplayZoomControls: false,
	textZoom: 100,
	// both
	originWhitelist: ["*"],
	scalesPageToFit: false,
	contentMode: "mobile",
};

const DEFAULT_XTERM_OPTIONS: TerminalOptions = {
	allowProposedApi: true,
	convertEol: true,
	scrollback: 10000,
	cursorBlink: true,
	fontFamily: "Menlo, ui-monospace, monospace",
	fontSize: 10,
};

/** Base64 for bytes, through the platform's btoa in chunks small enough for `apply`. */
export function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000) as unknown as number[]);
	}
	return btoa(binary);
}

function optionsEqual(a: TerminalOptions | null, b: TerminalOptions | null): boolean {
	if (a === b) return true;
	if (a == null || b == null) return false;
	for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) if (a[key] !== b[key]) return false;
	return true;
}

export function XtermJsWebView({
	ref,
	style,
	webViewOptions = DEFAULT_WEBVIEW_PROPS,
	xtermOptions = DEFAULT_XTERM_OPTIONS,
	onInitialized,
	onData,
	coalescingThreshold = DEFAULT_COALESCING_THRESHOLD,
	logger,
	autoFit = true,
	gpu = Platform.OS === "ios",
	onUnavailable,
}: XtermJsWebViewProps) {
	const webRef = useRef<WebView>(null);
	const [initialized, setInitialized] = useState(false);
	const [runtime, setRuntime] = useState(loadedXtermRuntime);

	const onUnavailableRef = useRef(onUnavailable);
	onUnavailableRef.current = onUnavailable;
	useEffect(() => {
		if (runtime !== undefined) return;
		let live = true;
		loadXtermRuntime().then(
			(text) => {
				if (live) setRuntime(text);
			},
			(error: unknown) => {
				logger?.error?.("xterm runtime failed to load", error);
				if (live) onUnavailableRef.current?.();
			},
		);
		return () => {
			live = false;
		};
	}, [runtime, logger]);

	const sendToWebView = useCallback((msg: XtermOutbound) => {
		const webView = webRef.current;
		if (!webView) return;
		webView.injectJavaScript(`window.dispatchEvent(new MessageEvent('message',{data:${JSON.stringify(msg)}})); true;`);
	}, []);

	// ---- One write per frame, or sooner once the batch passes the threshold.
	const bufRef = useRef<Uint8Array | null>(null);
	const rafRef = useRef<number | null>(null);

	const flush = useCallback(() => {
		const buf = bufRef.current;
		if (!buf) return;
		bufRef.current = null;
		if (rafRef.current != null) {
			cancelAnimationFrame(rafRef.current);
			rafRef.current = null;
		}
		sendToWebView({ type: "write", b64: bytesToBase64(buf) });
	}, [sendToWebView]);

	const schedule = useCallback(() => {
		if (rafRef.current != null) return;
		rafRef.current = requestAnimationFrame(() => {
			rafRef.current = null;
			flush();
		});
	}, [flush]);

	const write = useCallback(
		(data: Uint8Array) => {
			if (!data || data.length === 0) return;
			const held = bufRef.current;
			if (!held) {
				bufRef.current = data;
			} else {
				const merged = new Uint8Array(held.length + data.length);
				merged.set(held, 0);
				merged.set(data, held.length);
				bufRef.current = merged;
			}
			if (bufRef.current.length >= coalescingThreshold) flush();
			else schedule();
		},
		[coalescingThreshold, flush, schedule],
	);

	const writeMany = useCallback(
		(chunks: Uint8Array[]) => {
			if (!chunks || chunks.length === 0) return;
			flush();
			sendToWebView({ type: "writeMany", chunks: chunks.map(bytesToBase64) });
		},
		[flush, sendToWebView],
	);

	useEffect(
		() => () => {
			if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
			rafRef.current = null;
			bufRef.current = null;
		},
		[],
	);

	const fit = useCallback(() => sendToWebView({ type: "fit" }), [sendToWebView]);
	const autoFitFn = useCallback(() => {
		if (autoFit) fit();
	}, [autoFit, fit]);

	useImperativeHandle(ref, () => ({
		write,
		writeMany,
		flush,
		clear: () => sendToWebView({ type: "clear" }),
		focus: () => {
			sendToWebView({ type: "focus" });
			webRef.current?.requestFocus();
		},
		resize: (size: { cols: number; rows: number }) => {
			sendToWebView({ type: "resize", cols: size.cols, rows: size.rows });
			autoFitFn();
		},
		fit,
		injectJavaScript: (script: string) => webRef.current?.injectJavaScript(script),
	}));

	const mergedXtermOptions = useMemo(() => ({ ...DEFAULT_XTERM_OPTIONS, ...xtermOptions }), [xtermOptions]);

	// A page boots with the options current when its HTML is built; changes while
	// it is up reach it as setOptions, as they did through the old package. Not a
	// dependency of the HTML, so an option change alone never reloads the page.
	const bootOptionsRef = useRef(mergedXtermOptions);
	bootOptionsRef.current = mergedXtermOptions;
	const html = useMemo(
		() => (runtime === undefined ? undefined : xtermPageHtml({ runtime, options: bootOptionsRef.current, gpu })),
		[runtime, gpu],
	);

	const appliedOptionsRef = useRef<TerminalOptions | null>(null);
	// Whether the page now mounted has said it is up. A ref as well as state:
	// the reset below must stop the options effect in the same commit, before
	// the state update lands.
	const pageUpRef = useRef(false);
	// A new page (the runtime arriving, or the GPU setting changing) starts from
	// nothing: it is not up yet, has no options applied, and output batched for
	// the page it replaced must not land in it before it boots.
	useEffect(() => {
		setInitialized(false);
		pageUpRef.current = false;
		appliedOptionsRef.current = null;
		bufRef.current = null;
		if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
		rafRef.current = null;
	}, [html]);
	useEffect(() => {
		if (!initialized || !pageUpRef.current) return;
		if (optionsEqual(appliedOptionsRef.current, mergedXtermOptions)) return;
		logger?.log?.("setting options: ", mergedXtermOptions);
		sendToWebView({ type: "setOptions", opts: mergedXtermOptions });
		autoFitFn();
		appliedOptionsRef.current = mergedXtermOptions;
	}, [mergedXtermOptions, sendToWebView, logger, initialized, autoFitFn]);

	const onMessage = useCallback(
		(e: WebViewMessageEvent) => {
			try {
				const msg = JSON.parse(e.nativeEvent.data) as XtermInbound;
				logger?.log?.("received msg from webview: ", msg);
				if (msg.type === "initialized") {
					pageUpRef.current = true;
					onInitialized?.();
					autoFitFn();
					setInitialized(true);
					return;
				}
				if (msg.type === "input") {
					onData?.(msg.str);
					return;
				}
				if (msg.type === "debug") {
					logger?.log?.("received debug msg from webview: ", msg.message);
					return;
				}
				webViewOptions?.onMessage?.(e);
			} catch (error) {
				logger?.warn?.("received unknown msg from webview: ", e.nativeEvent.data, error);
			}
		},
		[logger, webViewOptions, onInitialized, autoFitFn, onData],
	);

	const onContentProcessDidTerminate = useCallback<NonNullable<WebViewOptions["onContentProcessDidTerminate"]>>(
		(e) => {
			logger?.warn?.("WebView Crashed on iOS! onContentProcessDidTerminate");
			webViewOptions?.onContentProcessDidTerminate?.(e);
		},
		[logger, webViewOptions],
	);
	const onRenderProcessGone = useCallback<NonNullable<WebViewOptions["onRenderProcessGone"]>>(
		(e) => {
			logger?.warn?.("WebView Crashed on Android! onRenderProcessGone");
			webViewOptions?.onRenderProcessGone?.(e);
		},
		[logger, webViewOptions],
	);
	const onLoadEnd = useCallback<NonNullable<WebViewOptions["onLoadEnd"]>>(
		(e) => {
			logger?.log?.("WebView onLoadEnd");
			webViewOptions?.onLoadEnd?.(e);
		},
		[logger, webViewOptions],
	);

	const mergedWebViewOptions = useMemo(
		() => ({ ...DEFAULT_WEBVIEW_PROPS, ...webViewOptions, onContentProcessDidTerminate, onRenderProcessGone, onLoadEnd }),
		[webViewOptions, onContentProcessDidTerminate, onRenderProcessGone, onLoadEnd],
	);

	// Until the runtime has been read (the first terminal of a launch), hold the
	// space with the terminal's own background.
	if (html === undefined) return <View style={style} />;

	return (
		<WebView
			ref={webRef}
			source={{ html, baseUrl: "https://localhost/" }}
			style={style}
			{...mergedWebViewOptions}
			// Last, so a caller's onMessage cannot replace the bridge; it still gets
			// the messages the bridge does not handle.
			onMessage={onMessage}
		/>
	);
}
