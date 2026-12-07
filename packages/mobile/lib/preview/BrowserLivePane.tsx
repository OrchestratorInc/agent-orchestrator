import { Stack } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { addNetworkStateListener } from "expo-network";
import { AppState, Image, Platform, StyleSheet, Text, View, type LayoutChangeEvent } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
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
import { LoadingBar } from "./LoadingBar";
import { OpenURLPrompt } from "./OpenURLPrompt";
import { idleWait, openingStep, openingWakeAt, type OpeningEvent, type OpeningWait } from "./openingWait";
import { StreamStats } from "./StreamStats";

type BrowserStatus = "connecting" | "open" | "reconnecting" | "error";
type NavigateAction = "back" | "forward" | "reload" | "stop";

/** How far a finger may wander before a tap becomes a scroll. */
const DRAG_SLOP = 7;
/** A held finger still clicks when it lifts, as it always has here. */
const TAP_MAX_MS = 10_000;
/** Debug builds measure the stream (StreamStats). */
const MEASURE_STREAM = typeof __DEV__ !== "undefined" && __DEV__;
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
	// Whether the frame on screen came from the stream that is running now. The
	// last stream's frame stays up through a reconnect so the page doesn't blank,
	// but the desktop page may have moved meanwhile: a tap on it could land on
	// another control, so it takes no gestures until this stream draws its own.
	const [frameIsLive, setFrameIsLive] = useState(false);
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
	// A new tab (about:blank) is nothing open, not a white page to look at.
	// While its first page loads it waits, rather than offering Open URL again.
	const blankURL = page !== null && isBlankPageURL(page.url);
	const blank = blankURL && !page.loading;
	const firstLoad = blankURL && page.loading;
	// The wait after Open URL on a blank tab (see openingWait.ts). It is
	// stepped as the stream delivers, in its callbacks, so states and frames
	// count in the order they came, whatever React batches into one render.
	const [wait, setWait] = useState<OpeningWait>(idleWait);
	const waitRef = useRef<OpeningWait>(idleWait);
	const framesReceived = useRef(0);
	const stepWait = useCallback((event: OpeningEvent) => {
		const next = openingStep(waitRef.current, event);
		if (next === waitRef.current) return;
		waitRef.current = next;
		setWait(next);
	}, []);
	const opening = wait.kind === "opening";
	// The deadline (from the Open URL itself) and a loaded page's grace are checked by the clock.
	useEffect(() => {
		// A tick that changes nothing (past the deadline, still loading) re-arms
		// for the next time ahead, the ceiling at the latest.
		let timer: ReturnType<typeof setTimeout> | undefined;
		const arm = () => {
			const now = Date.now();
			const wakeAt = openingWakeAt(waitRef.current, now);
			if (wakeAt === null) return;
			timer = setTimeout(() => { stepWait({ kind: "tick", now: Date.now() }); arm(); }, Math.max(0, wakeAt - now));
		};
		arm();
		return () => clearTimeout(timer);
	}, [stepWait, wait]);
	// Debug builds measure the stream (StreamStats): a HUD line, and a log line
	// every 5 s for recording baselines. Release builds measure nothing.
	const stats = useRef<StreamStats | null>(MEASURE_STREAM ? new StreamStats() : null);
	// When each recent frame source arrived, until its image loads: a newer
	// frame can replace one before it shows.
	const arrivedAt = useRef(new Map<string, number>());
	// The source last handed to the Image: a repeat of it is the same request.
	const lastSource = useRef<string | undefined>(undefined);
	const [statsLine, setStatsLine] = useState("");
	useEffect(() => {
		if (!MEASURE_STREAM) return;
		let ticks = 0;
		const timer = setInterval(() => {
			const now = performance.now();
			setStatsLine(stats.current?.line(now) ?? "");
			if (++ticks % 5 === 0) console.log(`[stream-stats] ${JSON.stringify(stats.current?.snapshot(now))}`);
		}, 1_000);
		return () => clearInterval(timer);
	}, []);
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

	// The last frame is kept only for the session that drew it.
	const frameSession = useRef(sessionID);
	useEffect(() => {
		if (frameSession.current === sessionID) return;
		frameSession.current = sessionID;
		setFrameURI(undefined);
		stepWait({ kind: "session" });
	}, [sessionID]);

	useEffect(() => {
		setPage(null);
		setFrameIsLive(false);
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
					setFrameIsLive(false);
					stepWait({ kind: "reconnect", frames: framesReceived.current });
				}
				// Each new connection is timed afresh, and the last stream's image
				// loading is not its first frame.
				if (next === "connecting" || next === "reconnecting") {
					arrivedAt.current.clear();
					stats.current?.connecting(performance.now());
				}
				if (next === "open") {
					setError(undefined);
					// A refused command leaves the stream open: say why, and keep the page up.
					if (message) {
						showNotice(message);
						// A refused Open URL ends its wait: the notice says why, and Open URL is back.
						stepWait({ kind: "refused" });
					}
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
				// A reconnect's empty page (setPage(null)) is not a state, so it doesn't cancel the wait.
				stepWait({ kind: "state", blank: isBlankPageURL(state.url), loading: state.loading, tab: state.activeTabId || undefined, frames: framesReceived.current, now: Date.now() });
				setPage(state);
			},
			onFrame: (frame) => {
				if (disposed) return;
				const arrived = performance.now();
				stats.current?.received(arrived, frame.jpeg.byteLength);
				try {
					setFrameSize({ width: frame.width, height: frame.height });
					setFrameCrop(frame.crop);
					const uri = browserJPEGDataURI(frame.jpeg);
					if (stats.current && uri === loadedSource.current && uri === lastSource.current) {
						// The image on screen already is this frame (a static page's
						// first frame after a reconnect): the Image won't load again,
						// so it shows now, with nothing to decode.
						stats.current.shown(arrived, null);
					} else if (stats.current) {
						// The same source again, still loading, is one image request: it
						// keeps the time it first arrived (its bytes still count above).
						// After another source it is a new request: timed afresh, last.
						if (uri !== lastSource.current || !arrivedAt.current.has(uri)) {
							arrivedAt.current.delete(uri);
							arrivedAt.current.set(uri, arrived);
						}
						// Bounded: sources that never load are forgotten.
						if (arrivedAt.current.size > 8) arrivedAt.current.delete(arrivedAt.current.keys().next().value!);
					}
					lastSource.current = uri;
					setFrameURI(uri);
					framesReceived.current += 1;
					stepWait({ kind: "frame", frames: framesReceived.current });
					setFrameIsLive(true);
				} catch {
					setStatus("error");
					setError("This mobile build couldn't display the browser frame.");
				}
			},
		});
		client.current = supervisor;
		supervisor.start();

		return () => {
			disposed = true;
			supervisor.stop();
			if (client.current === supervisor) client.current = null;
		};
	}, [attempt, away, localConfig, onDisabled, rejection, sessionID, showNotice, transport]);

	// The bar is titled with the desktop's page while one is showing.
	const pageTitle = status === "open" && page && !blankURL ? page.title.trim() || undefined : undefined;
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
	// Says whether the command went out.
	const send = useCallback((command: BrowserCommand): boolean => {
		if (command.type === "input") stats.current?.input(performance.now());
		const live = client.current?.current;
		if (!live || !commandSupported(live.capabilities, command)) return false;
		live.send(command);
		return true;
	}, []);
	const navigate = useCallback((action: NavigateAction) => send({ type: "navigate", payload: { action } }), [send]);
	const [prompting, setPrompting] = useState(false);
	const openURL = useCallback((url: string) => {
		// Waits only for a command that went out.
		const sent = send({ type: "navigate", payload: { action: "open", url } });
		if (sent && blankURL) stepWait({ kind: "open", tab: page?.activeTabId || undefined, frames: framesReceived.current, now: Date.now() });
	}, [blankURL, page?.activeTabId, send, stepWait]);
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
	const interactive = status === "open" && !stale && Boolean(frameURI) && frameIsLive && !blankURL && !opening;
	// The last frame stays up while the stream comes back, so the page doesn't blank.
	const reconnecting = Boolean(frameURI) && !blankURL && !opening && (status === "reconnecting" || (status === "connecting" && !frameIsLive) || (status === "open" && (stale || !frameIsLive)));
	// Reconnecting with the last stream's frame on screen: it stays visible under
	// a loading bar instead of being covered until the new stream draws (it takes
	// no gestures meanwhile, see frameIsLive). The socket opens before that first
	// frame, so the bar stays through "open" too.
	const holdingFrame = (status === "connecting" || status === "open" || status === "reconnecting") && Boolean(frameURI) && !frameIsLive && !blankURL && !opening;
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
						{frameURI && !blankURL && !opening ? <View style={[styles.frame, frameRect]}><Image source={{ uri: frameURI }} onLoad={stats.current ? () => frameShown(frameURI) : undefined} resizeMode={frameCrop ? "stretch" : "contain"} style={frameCrop ? croppedImageStyle(frameRect, frameCrop) : styles.frameImage} /></View> : null}
					</Animated.View>
					<Animated.View pointerEvents="none" style={[styles.touchMark, markStyle]} />
				</View>
			</GestureDetector>
			{status === "open" && blank && !opening && !prompting ? <View style={styles.overlay}>
				<EmptyState icon="desktop" title={`Nothing is open in the ${browserName} yet`} action={<Button title="Open URL…" icon="globe" onPress={controls.onOpenURL} />} />
			</View> : null}
			{opening || (status === "open" && (firstLoad || (!blankURL && !frameURI))) ? <View pointerEvents="none" style={styles.overlay}><EmptyState busy title={`Waiting for the ${browserName}…`} /></View> : null}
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
	frameImage: { width: "100%", height: "100%" },
	statsHUD: { pointerEvents: "none", position: "absolute", top: 0, left: 0, right: 0, padding: space.xs, backgroundColor: "rgba(0,0,0,0.6)", color: "#8f8", fontSize: 11, fontFamily: "Menlo" },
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

// The URLs of a page with nothing in it, by the mobile pane's own rule: none,
// about:blank with any query or fragment, and about:srcdoc.
export function isBlankPageURL(url: string): boolean {
	return !url || /^about:blank(?:[?#]|$)/.test(url) || url === "about:srcdoc";
}

