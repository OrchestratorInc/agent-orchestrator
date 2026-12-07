import { Stack } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { AppState, Image, Platform, StyleSheet, Text, View, type LayoutChangeEvent } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { addNetworkStateListener, getNetworkStateAsync } from "expo-network";
import { scheduleOnRN } from "react-native-worklets";
import { LocalBrowserTransport } from "../browserLive";
import { BrowserStreamSupervisor } from "../browserStreamSupervisor";
import { commandSupported, type BrowserCommand, type BrowserFrame, type BrowserTransport, type BrowserViewState } from "../browserTransport";
import { browserJPEGDataURI, browserWheelDeltaFromDrag, containBrowserFrame, normalizedFramePoint, type BrowserFrameRect } from "../browserLiveProtocol";
import { machineState, rejectedMachineLine } from "../hostRoute";
import { useApp } from "../store";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import type { Theme } from "../theme";
import { ToastHost } from "../Toast";
import { duration, radius, space, type } from "../tokens";
import { Button, EmptyState } from "../ui";
import { useReducedMotion } from "../useReducedMotion";
import { useToast } from "../useToast";
import { bottomToolbarHeight, browserMenu, browserToolbar, hasBottomToolbar, type BrowserControls, type BrowserTab } from "./browserControls";
import { FRAME_ZOOM_SNAP, pinchZoom, unzoomed, unzoomPoint, type FramePoint, type FrameSize, type FrameZoom } from "./frameZoom";
import { emptyFrameLayers, frameFailed, frameLoaded, isLive, reconnected, withFrame, type FrameLayers } from "../frameLayers";
import { LoadingBar } from "./LoadingBar";
import { OpenURLPrompt } from "./OpenURLPrompt";
import { FrameQueue } from "./frameQueue";
import { adjustStreamQuality, initialStreamQuality, streamLink, type StreamLink } from "./streamQuality";
import { StreamStats } from "./StreamStats";

type BrowserStatus = "connecting" | "open" | "reconnecting" | "error";
type NavigateAction = "back" | "forward" | "reload" | "stop";

/** How far a finger may wander before a tap becomes a scroll. */
const DRAG_SLOP = 7;
/** A held finger still clicks when it lifts, as it always has here. */
const TAP_MAX_MS = 10_000;
/**
 * Debug builds measure the stream (StreamStats HUD and log), and so does a
 * release build made for measuring with EXPO_PUBLIC_AO_STREAM_STATS=1 at build
 * time (Expo inlines it). Store builds measure only what quality needs.
 */
const MEASURE_STREAM = (typeof __DEV__ !== "undefined" && __DEV__) || process.env.EXPO_PUBLIC_AO_STREAM_STATS === "1";
/** The Hermes JS heap in KB, for the debug log's 10-minute heap check; null off Hermes. */
function hermesHeapKB(): number | null {
	const stats = (globalThis as { HermesInternal?: { getInstrumentedStats?: () => { js_heapSize?: number } } }).HermesInternal?.getInstrumentedStats?.();
	return typeof stats?.js_heapSize === "number" ? Math.round(stats.js_heapSize / 1024) : null;
}
/** How often the stream's quality follows the bandwidth it uses. */
const QUALITY_INTERVAL_MS = 2_000;
/** The mark a tap leaves on the frame: about a fingertip. */
const TOUCH_MARK = 36;
const ignoreActivation = () => {};
const BROWSER_UNPAIRED_COPY = "Pair this phone with the desktop app first.";
const RECONNECTING_COPY = "Reconnecting…";
const BROWSER_OFFLINE_COPY = "This machine is offline. The browser connects once the app reconnects.";

const subscribeAppState = (listener: (state: string) => void) => {
	const subscription = AppState.addEventListener("change", listener);
	return () => subscription.remove();
};
const currentAppState = () => AppState.currentState;
const subscribeNetwork = (listener: (connected: boolean) => void) => {
	const subscription = addNetworkStateListener((state) => listener(state.isConnected !== false));
	return () => subscription.remove();
};

export type BrowserLivePaneProps = {
	sessionID: string;
	onDisabled?(): void;
	/** The desktop page's title as it changes, or undefined while there is none to show. */
	onTitle?(title: string | undefined): void;
	/** The page's address as it changes, or undefined while there is none to show. */
	onAddress?(url: string | undefined): void;
	/**
	 * The page's own trailing header item, memoised. A screen has one right
	 * toolbar and the pane draws it while it shows, because on iOS the
	 * browser's controls go there too, so the page hands its item over.
	 */
	headerItem?: ReactElement | null;
	/**
	 * Makes the stream to show, memoised: a new one is made on every
	 * (re)connect. Without it the pane streams this machine's desktop browser,
	 * and waits for the paired connection to do so.
	 */
	transport?: () => BrowserTransport;
	/** What the pane calls the browser it shows, in its own copy. */
	browserName?: "desktop browser" | "agent browser";
};

export function BrowserLivePane({ sessionID, onDisabled, onTitle, onAddress, headerItem = null, transport, browserName = "desktop browser" }: BrowserLivePaneProps) {
	const app = useApp();
	const { config } = app;
	// A supplied stream doesn't go through the paired machine, so that
	// machine's reconnects don't restart it.
	const localConfig = transport ? null : config;
	// Why there is no verified connection to stream over, while there is none.
	// The app drops it every time it goes to the background, and Preview keeps
	// this pane on screen through that when it holds an app preview, so a
	// missing connection is a reconnect unless the machine is really gone or
	// refused this phone (by the same rule as every other screen, see
	// machineState) or none is paired. Null with a connection, so nothing here
	// restarts the stream.
	const state = config ? "ok" : machineState(app);
	const away = localConfig || transport ? null : app.paired === false ? "unpaired" : state === "ok" ? "reconnecting" : state;
	// The board's words for the refusal, as one line.
	const rejection = away === "rejected" ? rejectedMachineLine(app.errorStatus) : undefined;
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const insets = useSafeAreaInsets();
	const reduceMotion = useReducedMotion();
	const toast = useToast();
	const showNotice = toast.show;
	const client = useRef<BrowserStreamSupervisor | null>(null);
	// Where this session's stream last opened. After the app moves to another
	// of the host's addresses, that address saying "sharing is off" is not the
	// host's answer: the stream keeps retrying until the primary is back.
	const openedOn = useRef<{ sessionID: string; endpoint: string } | null>(null);
	const [attempt, setAttempt] = useState(0);
	const [status, setStatus] = useState<BrowserStatus>("connecting");
	// The frame on screen may be out of date: the stream went quiet, or it is
	// reconnecting. It stays up, untouchable, under "Reconnecting…".
	const [stale, setStale] = useState(false);
	// The host turned sharing off: no automatic retries, but Check again starts over.
	const [sharingOff, setSharingOff] = useState(false);
	// The stream now starting is the person's own Check again after the host
	// stopped it: until it opens, a failure waits for them instead of retrying.
	const byHand = useRef(false);
	const [error, setError] = useState<string>();
	const [page, setPage] = useState<BrowserViewState | null>(null);
	const [frameURI, setFrameURI] = useState<string>();
	// Two images take turns showing the frame. Changing one <Image>'s source
	// blanks it on Android until the new bitmap decodes, and fades it in over
	// 300 ms: at several frames a second the page cycled grey and black. A new
	// frame loads behind the one on screen and takes over once it has loaded
	// (the device viewer's fix, see frameLayers.ts).
	const [frameLayers, setFrameLayers] = useState<FrameLayers>(emptyFrameLayers);
	const layersRef = useRef<FrameLayers>(emptyFrameLayers);
	const showLayers = useCallback((next: FrameLayers) => {
		layersRef.current = next;
		setFrameLayers(next);
	}, []);
	// Whether the frame on screen came from the stream that is running now. The
	// last stream's frame stays up through a reconnect so the page doesn't blank,
	// but the desktop page may have moved meanwhile: a tap on it could land on
	// another control, so it takes no gestures until this stream draws its own.
	// Input goes to the page only while the frame in front is from the stream
	// running now (see frameLayers.ts).
	const frameIsLive = isLive(frameLayers);
	const [frameSize, setFrameSize] = useState({ width: 1, height: 1 });
	// The page part of a padded fullscreen frame; the frame's size is that part's.
	const [frameCrop, setFrameCrop] = useState<BrowserFrame["crop"]>();
	const [viewportSize, setViewportSize] = useState({ width: 1, height: 1 });
	const frameRect = useMemo(() => containBrowserFrame(viewportSize, frameSize), [frameSize, viewportSize]);
	const frameRectRef = useRef<BrowserFrameRect>(frameRect);
	frameRectRef.current = frameRect;
	// Width of the desktop page in its own pixels. A frame can be captured at a
	// different resolution than the page is laid out at, so prefer the reported
	// viewport and fall back to the frame until the first state arrives.
	const pageWidth = useRef(0);
	const frameWidth = useRef(1);
	frameWidth.current = frameSize.width;
	const blank = page !== null && !page.url;
	// The stream is measured (StreamStats) to pick its quality. Debug builds
	// also show a HUD line and log a line every 5 s for recording baselines.
	const stats = useRef<StreamStats | null>(new StreamStats());
	// When each recent frame source arrived, until its image loads: a newer
	// frame can replace one before it shows.
	const arrivedAt = useRef(new Map<string, number>());
	const [statsLine, setStatsLine] = useState("");
	useEffect(() => {
		if (!MEASURE_STREAM) return;
		let ticks = 0;
		const timer = setInterval(() => {
			const now = performance.now();
			setStatsLine(stats.current?.line(now) ?? "");
			if (++ticks % 5 === 0) console.log(`[stream-stats] ${JSON.stringify({ ...stats.current?.snapshot(now), heapKB: hermesHeapKB() })}`);
		}, 1_000);
		return () => clearInterval(timer);
	}, []);
	// This stream's frames: one decoding in the Image, the newest waiting.
	const frames = useRef<FrameQueue<BrowserFrame & { arrived: number }> | null>(null);
	const shownURI = useRef<string | undefined>(undefined);
	// The source the Image has finished loading: the same source again loads nothing.
	const loadedSource = useRef<string | undefined>(undefined);
	const frameShown = useCallback((uri: string) => {
		loadedSource.current = uri;
		const at = arrivedAt.current.get(uri);
		if (at === undefined) return;
		// It and every frame that arrived before it are done with.
		for (const key of arrivedAt.current.keys()) {
			arrivedAt.current.delete(key);
			if (key === uri) break;
		}
		const now = performance.now();
		stats.current?.shown(now, now - at);
	}, []);
	// The Image finished with its source, loaded or not: the next frame may go.
	const frameDone = useCallback((uri: string) => {
		// A late load of an image that is no longer shown (the last stream's,
		// after a reconnect) must not release this stream's queue.
		if (uri !== shownURI.current) return;
		frameShown(uri);
		frames.current?.decoded();
	}, [frameShown]);

	// The last frame is kept only for the session that drew it.
	const frameSession = useRef(sessionID);
	useEffect(() => {
		if (frameSession.current === sessionID) return;
		frameSession.current = sessionID;
		setFrameURI(undefined);
		showLayers(emptyFrameLayers);
	}, [sessionID, showLayers]);

	useEffect(() => {
		setPage(null);
		showLayers(reconnected(layersRef.current));
		if (!localConfig && !transport) {
			if (away === "reconnecting") {
				setStatus("connecting");
				setError(undefined);
				return;
			}
			setStatus("error");
			setError(away === "unpaired" ? BROWSER_UNPAIRED_COPY : rejection ?? BROWSER_OFFLINE_COPY);
			return;
		}
		if (!sessionID) {
			setStatus("error");
			setError("This preview doesn't identify a session.");
			return;
		}
		let disposed = false;
		// Only frames that reach the screen are encoded; one that arrives while
		// another decodes replaces the one waiting (Review focus 4).
		const queue = new FrameQueue<BrowserFrame & { arrived: number }>((frame) => {
			if (disposed) return;
			try {
				setFrameSize({ width: frame.width, height: frame.height });
				setFrameCrop(frame.crop);
				const uri = browserJPEGDataURI(frame.jpeg);
				if (stats.current && uri === loadedSource.current && uri === shownURI.current) {
					// The image on screen already is this frame (a static page's
					// first frame after a reconnect): the Image won't load again,
					// so it shows now, with nothing to decode.
					stats.current.shown(frame.arrived, null);
				} else if (stats.current) {
					// The same source again, still loading, is one image request: it
					// keeps the time it first arrived (its bytes still count on
					// arrival). After another source it is a new request: timed afresh.
					if (uri !== shownURI.current || !arrivedAt.current.has(uri)) {
						arrivedAt.current.delete(uri);
						arrivedAt.current.set(uri, frame.arrived);
					}
					// Bounded: sources that never load are forgotten.
					if (arrivedAt.current.size > 8) arrivedAt.current.delete(arrivedAt.current.keys().next().value!);
				}
				shownURI.current = uri;
				setFrameURI(uri);
				const current = layersRef.current;
				const next = withFrame(current, uri);
				showLayers(next);
				// An Image loads only a source newly given to its layer. One a layer
				// already holds (decoded: the same frame again, or A, B, A from the
				// layer behind; or one that failed to load) starts no request, so no
				// onLoad or onError will come: the queue moves on now. The queue lets
				// one frame through at a time, so that layer's request has finished.
				// A frame parked as pending (a layer still decoding, kept through a
				// reconnect) is not done: it loads into a layer once that one settles,
				// and its own load releases the queue.
				const requested = ([0, 1] as const).some((layer) => next.uris[layer] === uri && current.uris[layer] !== uri);
				if (!requested && next.pending !== uri) frameDone(uri);
			} catch {
				setStatus("error");
				setError("This mobile build couldn't display the browser frame.");
			}
		});
		frames.current = queue;
		setStatus("connecting");
		setError(undefined);
		setStale(false);
		setSharingOff(false);
		const endpoint = localConfig ? `${localConfig.host}:${localConfig.httpPort}` : "transport";
		const resumed = openedOn.current?.sessionID === sessionID;
		const supervisor = new BrowserStreamSupervisor({
			create: () => transport ? transport() : new LocalBrowserTransport(localConfig!, sessionID),
			subscribeAppState,
			currentAppState,
			subscribeNetwork,
			resumed,
			retryBeforeOpen: !byHand.current,
			disabledIsFinal: !resumed || openedOn.current?.endpoint === endpoint,
		}, {
			onStatus: (next, message) => {
				if (disposed) return;
				setStatus(next);
				if (next === "open") {
					openedOn.current = { sessionID, endpoint };
					byHand.current = false;
				}
				// A new connection's frame is the only one a tap may land on: the
				// image on screen came from the last one, and the page may have moved.
				if (next === "connecting" || next === "reconnecting") {
					showLayers(reconnected(layersRef.current));
					// Each new connection is timed afresh, and the last stream's image
					// loading is not its first frame.
					arrivedAt.current.clear();
					stats.current?.connecting(performance.now());
					// Whatever was decoding or waiting belongs to the last stream.
					frames.current?.reset();
				}
				if (next === "open") {
					setError(undefined);
					// A refused command leaves the stream open: say why, and keep the page up.
					if (message) showNotice(message);
				} else {
					setError(message);
				}
			},
			onStale: (value) => { if (!disposed) setStale(value); },
			onDisabled: (reason) => {
				if (disposed) return;
				setSharingOff(true);
				setStatus("error");
				setError(reason ?? "Browser sharing is off. Turn it on in Connect Mobile, then check again.");
				onDisabled?.();
			},
			onState: (state) => {
				if (disposed) return;
				pageWidth.current = state.width;
				setPage(state);
			},
			onFrame: (frame) => {
				if (disposed) return;
				const arrived = performance.now();
				stats.current?.received(arrived, frame.jpeg.byteLength);
				queue.push({ ...frame, arrived });
			},
		});
		client.current = supervisor;
		supervisor.start();

		return () => {
			disposed = true;
			if (frames.current === queue) frames.current = null;
			supervisor.stop();
			if (client.current === supervisor) client.current = null;
		};
	}, [attempt, away, localConfig, onDisabled, rejection, sessionID, showNotice, transport]);


	// The bar is titled with the desktop's page while one is showing.
	const pageTitle = status === "open" && page?.url ? page.title.trim() || undefined : undefined;
	useEffect(() => {
		onTitle?.(pageTitle);
	}, [onTitle, pageTitle]);
	useEffect(() => () => onTitle?.(undefined), [onTitle]);
	const addressURL = status === "open" ? page?.url || undefined : undefined;
	useEffect(() => {
		onAddress?.(addressURL);
	}, [onAddress, addressURL]);
	useEffect(() => () => onAddress?.(undefined), [onAddress]);

	// A command the stream can't carry is dropped here, so no transport has to.
	const send = useCallback((command: BrowserCommand) => {
		if (command.type === "input") stats.current?.input(performance.now());
		const live = client.current?.current;
		if (live && commandSupported(live.capabilities, command)) live.send(command);
	}, []);
	// The network the phone is on, for the stream's quality.
	const [link, setLink] = useState<StreamLink>("unknown");
	useEffect(() => {
		let active = true;
		void getNetworkStateAsync().then((state) => { if (active) setLink(streamLink(state.type)); }, () => undefined);
		const subscription = addNetworkStateListener((state) => setLink(streamLink(state.type)));
		return () => {
			active = false;
			subscription.remove();
		};
	}, []);
	// Ask the desktop for a quality that fits the link, then follow the
	// bandwidth the stream actually uses (only desktops that take it).
	const takesQuality = status === "open" && client.current?.current?.capabilities.quality === true;
	useEffect(() => {
		if (!takesQuality) return;
		let current = initialStreamQuality(link);
		send({ type: "quality", payload: current });
		const timer = setInterval(() => {
			const kbps = stats.current?.snapshot(performance.now()).kbps ?? 0;
			// Only a host that paces frames by it has its frame rate stepped.
			const fps = client.current?.current?.capabilities.fps === true;
			const next = adjustStreamQuality(current, kbps, link, { fps });
			if (next === current) return;
			current = next;
			send({ type: "quality", payload: current });
		}, QUALITY_INTERVAL_MS);
		return () => clearInterval(timer);
	}, [link, takesQuality, attempt, send]);
	const navigate = useCallback((action: NavigateAction) => send({ type: "navigate", payload: { action } }), [send]);
	const [prompting, setPrompting] = useState(false);
	const openURL = useCallback((url: string) => send({ type: "navigate", payload: { action: "open", url } }), [send]);
	const closePrompt = useCallback(() => setPrompting(false), []);

	// Each state message carries a new tab list, so it is compared by content
	// to keep the toolbars from rebuilding while nothing in them changed.
	const tabsJSON = JSON.stringify(page?.tabs ?? []);
	const tabs = useMemo(() => JSON.parse(tabsJSON) as BrowserTab[], [tabsJSON]);
	// The phone only ever moves the tab it shows, so a page loading in another
	// tab is the agent's (or the desktop's) doing. Without a word the person is
	// left on a tab where nothing happens; the tab menu switches to it.
	const otherTabURLs = useRef<{ activeTabId?: string; urls: Map<string, string> }>({ urls: new Map() });
	const activeTabId = status === "open" ? page?.activeTabId : undefined;
	useEffect(() => {
		const urls = new Map(tabs.map((tab) => [tab.id, tab.url]));
		const last = otherTabURLs.current;
		otherTabURLs.current = { activeTabId, urls };
		if (!activeTabId || last.activeTabId !== activeTabId) return;
		// A known tab moving, or a new one opening straight onto a page.
		const moved = tabs.some((tab) => tab.id !== activeTabId && tab.url && !tab.url.startsWith("about:") && last.urls.get(tab.id) !== tab.url);
		if (moved) showNotice("A page is loading in another tab. Switch to it from the tab menu.", { duration: "long" });
	}, [activeTabId, showNotice, tabs]);
	const canGoBack = Boolean(page?.canGoBack);
	const canGoForward = Boolean(page?.canGoForward);
	const loading = Boolean(page?.loading);
	const controls = useMemo<BrowserControls>(() => ({
		enabled: status === "open",
		canGoBack,
		canGoForward,
		loading,
		tabs,
		tint: t.accent,
		disabledTint: t.textFaint,
		surface: t.bgElevated,
		onBack: () => navigate("back"),
		onForward: () => navigate("forward"),
		onReload: () => navigate("reload"),
		onStop: () => navigate("stop"),
		onOpenURL: () => setPrompting(true),
		onNewTab: () => send({ type: "tab", payload: { action: "new" } }),
		onSelectTab: (tabId) => send({ type: "tab", payload: { action: "select", tabId } }),
		onCloseTab: (tabId) => send({ type: "tab", payload: { action: "close", tabId } }),
	}), [canGoBack, canGoForward, loading, navigate, send, status, t.accent, t.bgElevated, t.textFaint, tabs]);
	// Android: a bottom toolbar. iOS: one menu in the header.
	const toolbarShown = hasBottomToolbar();
	const bottomBar = useMemo(() => toolbarShown ? browserToolbar(controls) : null, [controls, toolbarShown]);
	// Memoized apart from the controls, so with a bottom toolbar the header's
	// items register again only when the page's own item changes.
	const headerMenu = useMemo(() => toolbarShown ? null : browserMenu(controls), [controls, toolbarShown]);
	const headerItems = useMemo(() => headerMenu || headerItem ? (
		<Stack.Toolbar placement="right">
			{headerMenu}
			{headerItem}
		</Stack.Toolbar>
	) : null, [headerItem, headerMenu]);

	// Gestures arrive in viewport points with any zoom already undone.
	const tapAt = useCallback((x: number, y: number) => {
		const point = normalizedFramePoint(frameRectRef.current, { x, y });
		if (!point) return;
		send({ type: "input", payload: { kind: "pointer", phase: "down", ...point, button: "left" } });
		send({ type: "input", payload: { kind: "pointer", phase: "up", ...point, button: "left" } });
	}, [send]);
	const scrollBy = useCallback((deltaX: number, deltaY: number, zoom: number) => {
		// A magnified frame shows fewer desktop pixels per point, so the drag is
		// scaled by the zoom too and the page keeps pace with the finger.
		const fitted = frameRectRef.current.width / (pageWidth.current > 1 ? pageWidth.current : frameWidth.current);
		send({ type: "input", payload: { kind: "wheel", ...browserWheelDeltaFromDrag(deltaX, deltaY, fitted * zoom) } });
	}, [send]);

	const viewport = useSharedValue<FrameSize>({ width: 1, height: 1 });
	const zoomScale = useSharedValue(1);
	const zoomX = useSharedValue(0);
	const zoomY = useSharedValue(0);
	const pinchFrom = useSharedValue<FrameZoom>(unzoomed);
	const pinchFocal = useSharedValue<FramePoint>({ x: 0, y: 0 });
	const markX = useSharedValue(0);
	const markY = useSharedValue(0);
	const markScale = useSharedValue(1);
	const markOpacity = useSharedValue(0);
	const interactive = status === "open" && !stale && Boolean(frameURI) && frameIsLive && !blank;
	// The last frame stays up while the stream comes back, so the page doesn't blank.
	const reconnecting = Boolean(frameURI) && !blank && (status === "reconnecting" || (status === "connecting" && !frameIsLive) || (status === "open" && (stale || !frameIsLive)));
	// Reconnecting with the last stream's frame on screen: it stays visible under
	// a loading bar instead of being covered until the new stream draws (it takes
	// no gestures meanwhile, see frameIsLive). The socket opens before that first
	// frame, so the bar stays through "open" too.
	const holdingFrame = (status === "connecting" || status === "open" || status === "reconnecting") && Boolean(frameURI) && !frameIsLive && !blank;
	// Another session's page starts at its fitted size.
	useEffect(() => {
		zoomScale.value = 1;
		zoomX.value = 0;
		zoomY.value = 0;
	}, [sessionID, zoomScale, zoomX, zoomY]);

	// One finger taps (a click on the page) or drags (scrolls it); two pinch to
	// magnify the frame and pan across it. The pinch runs on the UI thread, and
	// only the commands for the desktop cross to JS.
	const gesture = useMemo(() => {
		const tap = Gesture.Tap()
			.enabled(interactive)
			.maxDistance(DRAG_SLOP)
			.maxDuration(TAP_MAX_MS)
			.onBegin((event) => {
				markX.value = event.x;
				markY.value = event.y;
				markScale.value = reduceMotion ? 1 : 0.6;
				if (!reduceMotion) markScale.value = withTiming(1, { duration: duration.base });
				markOpacity.value = withTiming(1, { duration: duration.fast });
			})
			.onEnd((event, success) => {
				if (!success) return;
				const point = unzoomPoint({ x: event.x, y: event.y }, { scale: zoomScale.value, x: zoomX.value, y: zoomY.value }, viewport.value);
				scheduleOnRN(tapAt, point.x, point.y);
			})
			.onFinalize(() => {
				markOpacity.value = withTiming(0, { duration: duration.slow });
			});
		const pan = Gesture.Pan()
			.enabled(interactive)
			.maxPointers(1)
			.minDistance(DRAG_SLOP)
			.onChange((event) => {
				scheduleOnRN(scrollBy, event.changeX, event.changeY, zoomScale.value);
			});
		const pinch = Gesture.Pinch()
			.enabled(interactive)
			.onStart((event) => {
				pinchFrom.value = { scale: zoomScale.value, x: zoomX.value, y: zoomY.value };
				pinchFocal.value = { x: event.focalX, y: event.focalY };
			})
			.onUpdate((event) => {
				const next = pinchZoom(pinchFrom.value, pinchFocal.value, { x: event.focalX, y: event.focalY }, event.scale, viewport.value);
				zoomScale.value = next.scale;
				zoomX.value = next.x;
				zoomY.value = next.y;
			})
			.onEnd(() => {
				if (zoomScale.value >= FRAME_ZOOM_SNAP) return;
				zoomScale.value = reduceMotion ? 1 : withTiming(1, { duration: duration.base });
				zoomX.value = reduceMotion ? 0 : withTiming(0, { duration: duration.base });
				zoomY.value = reduceMotion ? 0 : withTiming(0, { duration: duration.base });
			});
		return Gesture.Race(pinch, pan, tap);
	}, [interactive, markOpacity, markScale, markX, markY, pinchFocal, pinchFrom, reduceMotion, scrollBy, tapAt, viewport, zoomScale, zoomX, zoomY]);

	const zoomStyle = useAnimatedStyle(() => ({
		transform: [{ translateX: zoomX.value }, { translateY: zoomY.value }, { scale: zoomScale.value }],
	}));
	const markStyle = useAnimatedStyle(() => ({
		opacity: markOpacity.value,
		transform: [{ translateX: markX.value - TOUCH_MARK / 2 }, { translateY: markY.value - TOUCH_MARK / 2 }, { scale: markScale.value }],
	}));
	const onViewportLayout = useCallback((event: LayoutChangeEvent) => {
		const { width, height } = event.nativeEvent.layout;
		setViewportSize({ width, height });
		viewport.value = { width, height };
	}, [viewport]);

	const retry = () => {
		// A stopped-for-good supervisor ignores reconnectNow: start a new one.
		if (sharingOff || byHand.current) {
			byHand.current = true;
			setAttempt((value) => value + 1);
		}
		else if (client.current) client.current.reconnectNow();
		else setAttempt((value) => value + 1);
	};
	// The frame stays clear of the bottom toolbar, and notices sit above it.
	const toolbarClearance = toolbarShown ? insets.bottom + bottomToolbarHeight() : 0;

	return <View style={styles.root}>
		{headerItems}
		<View style={[styles.stage, { marginBottom: toolbarClearance }]}>
			<GestureDetector gesture={gesture}>
				<View
					collapsable={false}
					// The stream is a picture of the desktop's page; screen readers
					// hear which page it shows.
					// A screen reader's stop, never input focus. On Android an
					// `accessible` view is focusable (that wins over focusable={false}),
					// and once it took focus Android drew its grey focus highlight over
					// the whole page and served the keyboard to it, where nothing typed
					// lands. TalkBack reaches a labelled view that is important for
					// accessibility without it.
					accessible={Platform.OS === "android" ? false : interactive}
					importantForAccessibility={Platform.OS === "android" ? (interactive ? "yes" : "no") : undefined}
					focusable={false}
					accessibilityRole="image"
					accessibilityLabel={pageTitle ? `${capitalized(browserName)}, ${pageTitle}` : capitalized(browserName)}
					// Unhandled, VoiceOver's double-tap lands as a touch on the
					// frame's middle and clicks whatever the page has there. Its
					// pass-through gesture still reaches the page by touch.
					onAccessibilityTap={ignoreActivation}
					style={styles.viewport}
					onLayout={onViewportLayout}
				>
					<Animated.View pointerEvents="none" style={[styles.overlay, zoomStyle]}>
						{frameURI && !blank ? <View style={[styles.frame, frameRect]}>
							{/* In a fixed order, as the device viewer's: the layer on screen is
							    raised over the one loading behind it, so no native view moves. */}
							{([0, 1] as const).map((layer) => {
								const uri = frameLayers.uris[layer];
								return uri ? <Image
									key={layer}
									source={{ uri }}
									fadeDuration={0}
									onLoad={(event) => { showLayers(frameLoaded(layersRef.current, layer, event?.nativeEvent?.source?.uri ?? uri)); frameDone(uri); }}
									onError={() => { showLayers(frameFailed(layersRef.current, layer, uri)); frameDone(uri); }}
									resizeMode={frameCrop ? "stretch" : "contain"}
									style={[frameCrop ? croppedImageStyle(frameRect, frameCrop) : styles.frameImage, { zIndex: frameLayers.front === layer ? 1 : 0 }]}
								/> : null;
							})}
						</View> : null}
					</Animated.View>
					<Animated.View pointerEvents="none" style={[styles.touchMark, markStyle]} />
				</View>
			</GestureDetector>
			{status === "open" && blank ? <View style={styles.overlay}>
				<EmptyState icon="desktop" title={`Nothing is open in the ${browserName} yet`} action={<Button title="Open URL…" icon="globe" onPress={controls.onOpenURL} />} />
			</View> : null}
			{status === "open" && !blank && !frameURI ? <View pointerEvents="none" style={styles.overlay}><EmptyState busy title={`Waiting for the ${browserName}…`} /></View> : null}
			{reconnecting ? <View pointerEvents="none" style={styles.reconnectingWrap}>
				<View accessibilityLiveRegion="polite" style={styles.reconnecting}>
					<Text style={styles.reconnectingText}>{RECONNECTING_COPY}</Text>
				</View>
			</View> : status !== "open" && !holdingFrame ? <BrowserState status={status} error={error} retry={retry} /> : null}
			{statsLine ? <Text style={styles.statsHUD}>{statsLine}</Text> : null}
			<LoadingBar loading={(status === "open" && loading) || holdingFrame} accessibilityLabel={holdingFrame ? "Reconnecting to the browser" : "Loading page"} />
		</View>
		{bottomBar}
		<OpenURLPrompt visible={prompting} onSubmit={openURL} onDismiss={closePrompt} browserName={browserName} />
		<ToastHost toast={toast} bottomOffset={toolbarShown ? toolbarClearance + space.md : undefined} />
	</View>;
}

/** The whole image, scaled so its cropped top-left part fills the frame; the frame clips the rest. */
function croppedImageStyle(rect: BrowserFrameRect, crop: NonNullable<BrowserFrame["crop"]>) {
	return {
		position: "absolute" as const,
		left: 0,
		top: 0,
		width: rect.width * crop.imageWidth / crop.width,
		height: rect.height * crop.imageHeight / crop.height,
	};
}

function capitalized(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

function BrowserState({ status, error, retry }: { status: BrowserStatus; error?: string; retry(): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	if (status === "connecting" || status === "reconnecting") {
		return <View style={[styles.overlay, styles.opaque]}><EmptyState busy title={status === "reconnecting" ? RECONNECTING_COPY : "Connecting to browser…"} message={status === "reconnecting" ? error : undefined} /></View>;
	}
	return <View accessibilityRole="alert" style={[styles.overlay, styles.opaque]}>
		<EmptyState
			icon="warning"
			iconColor={t.red}
			title="Couldn't connect to the browser"
			message={error || "Couldn't reach the desktop browser. Make sure browser sharing is on in Connect Mobile, the session is still running, and another phone isn't already controlling it."}
			action={<Button title="Check again" icon="refresh" onPress={retry} />}
		/>
	</View>;
}

const makeStyles = (t: Theme) => StyleSheet.create({
	root: { flex: 1, backgroundColor: t.bgBase },
	stage: { flex: 1 },
	// The letterbox around the fitted frame is the page itself, so it follows the
	// theme instead of drawing black bars in light mode.
	viewport: { flex: 1, overflow: "hidden", backgroundColor: t.bgBase },
	frame: { position: "absolute", overflow: "hidden" },
	// Absolute: the two frame layers lie on each other, not one under the other.
	frameImage: { position: "absolute", top: 0, left: 0, width: "100%", height: "100%" },
	statsHUD: { pointerEvents: "none", position: "absolute", top: 44, left: 0, right: 0, padding: space.xs, backgroundColor: "rgba(0,0,0,0.6)", color: "#8f8", fontSize: 11, fontFamily: "Menlo" },
	overlay: { ...StyleSheet.absoluteFill },
	opaque: { backgroundColor: t.bgBase },
	reconnectingWrap: { ...StyleSheet.absoluteFill, alignItems: "center", paddingTop: space.md },
	reconnecting: { borderRadius: radius.pill, backgroundColor: t.bgElevated, paddingHorizontal: space.md, paddingVertical: space.xs },
	reconnectingText: { ...type.footnote, color: t.textSecondary },
	touchMark: {
		position: "absolute",
		top: 0,
		left: 0,
		width: TOUCH_MARK,
		height: TOUCH_MARK,
		borderRadius: radius.pill,
		borderWidth: space.hair,
		borderColor: t.accent,
		backgroundColor: t.accentPressed,
	},
});
