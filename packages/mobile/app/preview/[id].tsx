import { Stack, useFocusEffect, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, Alert, BackHandler, Platform, StyleSheet, Text, View } from "react-native";
import { isAppActive } from "../../lib/appStatePoll";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent, type WebViewNavigation } from "react-native-webview";
import { getPreview, sendMessage } from "../../lib/api";
import { AppSymbol } from "../../lib/AppSymbol";
import { AoError } from "../../../shared/telemetry/ao-error";
import { ApprovalOverlay } from "../../lib/approvals/ApprovalOverlay";
import { decideApproval, subscribeApprovals } from "../../lib/approvals/localApprovals";
import type { ApprovalCard, ApprovalDecision } from "../../lib/approvals/types";
import { authHeaders } from "../../lib/config";
import { userFacingError } from "../../lib/connectionError";
import { rowDividerWidth } from "../../lib/divider";
import { ReviewButton } from "../../lib/files/ReviewButton";
import { reviewKey } from "../../lib/files/reviewStore";
import { haptics } from "../../lib/haptics";
import { heldPreview, hostRouteMatches, machineState } from "../../lib/hostRoute";
import { MachineRejectedState } from "../../lib/MachineRejectedState";
import { annotateOverlayScript, annotateSyncScript, parseAnnotateMessage, type AnnotateTheme } from "../../lib/preview/annotatePicker";
import { BrowserLivePane } from "../../lib/preview/BrowserLivePane";
import { LoadingBar } from "../../lib/preview/LoadingBar";
import { previewModeMenu, type PreviewMode } from "../../lib/preview/previewModeMenu";
import { addPreviewComment, previewCommentLabel, previewCommentMarks, previewCommentMessages, previewComments, removePreviewComments, updatePreviewComment, usePreviewComments, type PreviewComment } from "../../lib/preview/previewComments";
import { HostScope, useApp } from "../../lib/store";
import type { Theme } from "../../lib/theme";
import { useTheme, useThemedStyles, useThemeState } from "../../lib/ThemeProvider";
import { toolbarIcon } from "../../lib/toolbarIcon";
import { useGlassBarInset } from "../../lib/useHeaderOverlap";
import { font, gutter, iconSize, radius, space, type } from "../../lib/tokens";
import { Button, EmptyState } from "../../lib/ui";

/** One preview surface for the session browser and any generated app/document preview. */
export default function SessionPreviewScreen() {
	const { hostId } = useLocalSearchParams<{ hostId?: string }>();
	return hostId ? <HostScope key={hostId} hostId={hostId}><SessionPreviewContent /></HostScope> : <SessionPreviewContent />;
}

function SessionPreviewContent() {
	const { id: rawID, title, hostId: routeHostId, approval: openedApproval } = useLocalSearchParams<{ id: string; title?: string; hostId?: string; approval?: string }>();
	const sessionID = String(rawID ?? "");
	const navigation = useNavigation();
	const router = useRouter();
	const app = useApp();
	const { config, currentHostId } = app;
	const hostMatches = hostRouteMatches(routeHostId, currentHostId);
	const t = useTheme();
	const { scheme } = useThemeState();
	const styles = useThemedStyles(makeStyles);
	const insets = useSafeAreaInsets();
	const glassInset = useGlassBarInset();
	const web = useRef<WebView>(null);
	// An explicit choice wins over the initial disabled-sharing fallback.
	const [active, setActive] = useState<"browser" | "app" | null>(null);
	const [loaded, setLoaded] = useState<{ config: NonNullable<typeof config>; id: string; value: Awaited<ReturnType<typeof getPreview>> } | null>(null);
	// The page on screen stays through an app switch: while the connection is away,
	// and once it is back on the same endpoint with the same credential, the
	// preview loaded for it is still the one to show, so the web view keeps its
	// page instead of loading it again. A different endpoint loads it fresh.
	const shown = loaded?.id === sessionID ? heldPreview(loaded, config, routeHostId) : null;
	const preview = shown?.value ?? null;
	const currentConfig = useRef(config);
	currentConfig.current = config;
	const currentRoute = useRef(`${routeHostId ?? ""}|${sessionID}`);
	currentRoute.current = `${routeHostId ?? ""}|${sessionID}`;
	const [previewError, setPreviewError] = useState<string>();
	const canShowResponsive = Boolean(preview);
	const [disabledStream, setDisabledStream] = useState<{ id: string; hostId?: string } | null>(null);
	const sharingDisabled = disabledStream?.id === sessionID && disabledStream?.hostId === routeHostId;
	const wantsResponsive = active === "app" || (active === null && sharingDisabled);
	const refreshingResponsive = wantsResponsive && !previewError && loaded !== null &&
		loaded.id === sessionID && loaded.config.hostId === routeHostId && Boolean(loaded.value) && loaded.config !== config && !shown;
	const responsive = wantsResponsive && (canShowResponsive || refreshingResponsive);
	const showingApp = responsive && !refreshingResponsive && preview !== null;
	const onBrowserDisabled = useCallback(() => {
		setDisabledStream({ id: sessionID, hostId: routeHostId });
	}, [routeHostId, sessionID]);

	// The app preview's own page: its title for the bar, its history for Android's
	// back, and how far its load has come (1 once it is done).
	const [webTitle, setWebTitle] = useState<string>();
	const [webProgress, setWebProgress] = useState(1);
	const webHistory = useRef(false);
	const appURL = showingApp ? preview.url : undefined;
	// The URL with the headers of the connection that answered it, kept as one
	// object while both are the same: a new source makes the web view reload.
	const appHeaders = showingApp && preview.authenticated && shown ? authHeaders(shown.config) : undefined;
	const appHeadersKey = JSON.stringify(appHeaders ?? null);
	const appSource = useMemo(() => appURL ? { uri: appURL, headers: appHeaders } : undefined, [appURL, appHeadersKey]);
	// Those headers are the old connection's while the app reconnects, and its
	// address may be another device's until the machine answers as itself. The
	// page already open stays, but nothing new is requested with them: a web
	// view mounted fresh waits for a verified connection, and so does a reload.
	const appMounted = useRef(false);
	const appWaits = showingApp && !config && !appMounted.current;
	useEffect(() => { appMounted.current = showingApp && !appWaits; });
	const reloadWhenVerified = useRef(false);
	useEffect(() => {
		setWebTitle(undefined);
		setWebProgress(1);
		webHistory.current = false;
	}, [appURL]);
	const onWebNavigation = useCallback((event: WebViewNavigation) => {
		webHistory.current = event.canGoBack;
		// Android reports the address as the title until the page names itself.
		setWebTitle(event.title && event.title !== event.url ? event.title : undefined);
	}, []);

	// The live browser names its page as it changes.
	const showingBrowser = !refreshingResponsive && !showingApp;
	// A live browser already on screen stays through an app switch even with no
	// app preview held, so its last frame and an open address prompt survive the
	// reconnect: it starts no stream without a verified connection and says it is
	// waiting (see BrowserLivePane). One that never mounted waits for the
	// connection below instead, and a machine really gone or refusing this phone
	// still says so.
	const paneRoute = `${routeHostId ?? ""}|${sessionID}`;
	const browserMountedFor = useRef<string | null>(null);
	const browserHeld = !config && browserMountedFor.current === paneRoute;
	const machine = !config ? machineState(app) : "ok";
	const screenWaits = !hostMatches || (!preview && (machine !== "ok" || (!config && !browserHeld)));
	useEffect(() => { browserMountedFor.current = !screenWaits && showingBrowser ? paneRoute : null; });
	const [browserTitle, setBrowserTitle] = useState<string>();
	const headerTitle = (showingApp && (webTitle || preview.entry)) || (showingBrowser && browserTitle) || title || "Preview";
	useLayoutEffect(() => {
		navigation.setOptions({ title: headerTitle });
	}, [headerTitle, navigation]);

	const reloadApp = useCallback(() => {
		setPreviewError(undefined);
		if (!currentConfig.current) {
			reloadWhenVerified.current = true;
			return;
		}
		web.current?.reload();
	}, []);
	useEffect(() => {
		if (!config || !reloadWhenVerified.current) return;
		reloadWhenVerified.current = false;
		web.current?.reload();
	}, [config]);

	// Comment mode, the desktop browser's annotate mode on the phone: the page's
	// overlay (annotatePicker) outlines a tapped element and opens the desktop's
	// composer beside it; an added comment is a numbered marker there. The screen
	// keeps the comments (see previewComments) and sends them as desktop does.
	const [commenting, setCommenting] = useState(false);
	const [composing, setComposing] = useState(false);
	const [commentBusy, setCommentBusy] = useState(false);
	const [commentNotice, setCommentNotice] = useState<string>();
	const commentsKey = reviewKey(currentHostId ?? undefined, sessionID);
	const queuedComments = usePreviewComments(commentsKey);
	const commentMode = commenting && showingApp;
	// Signs the overlay's messages; the page never sees it. One per web view.
	const overlayToken = useMemo(() => `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`, []);
	const overlayScript = useMemo(() => annotateOverlayScript(overlayToken), [overlayToken]);
	const overlayTheme = useMemo((): AnnotateTheme => ({
		background: t.bgElevated,
		foreground: t.textPrimary,
		muted: t.bgElevatedHover,
		mutedForeground: t.textSecondary,
		border: t.borderDefault,
		accent: t.accent,
		accentForeground: t.onAccent,
	}), [t]);
	const marks = useMemo(() => previewCommentMarks(queuedComments), [queuedComments]);
	const syncOverlay = useCallback(() => {
		web.current?.injectJavaScript(annotateSyncScript({ enabled: commentMode, theme: overlayTheme, marks }));
	}, [commentMode, marks, overlayTheme]);
	useEffect(syncOverlay, [syncOverlay]);
	const toggleCommenting = useCallback(() => {
		haptics.select();
		setComposing(false);
		setCommenting(!commenting);
	}, [commenting]);
	// Leaving the app view, or another session, ends comment mode; queued comments stay.
	useEffect(() => {
		setCommenting(false);
		setComposing(false);
	}, [showingApp, sessionID, routeHostId]);
	useEffect(() => {
		if (!commentNotice) return;
		AccessibilityInfo.announceForAccessibility(commentNotice);
		const timer = setTimeout(() => setCommentNotice(undefined), 3_000);
		return () => clearTimeout(timer);
	}, [commentNotice]);
	const onWebMessage = useCallback((event: WebViewMessageEvent) => {
		if (!commentMode) return;
		const message = parseAnnotateMessage(event.nativeEvent.data, overlayToken);
		if (!message) return;
		const known = (id: string) => previewComments(commentsKey).some((comment) => comment.id === id);
		switch (message.action) {
			case "composing":
				if (message.open) haptics.select();
				setComposing(message.open);
				return;
			case "add":
				addPreviewComment(commentsKey, message.context, message.body);
				haptics.success();
				return;
			case "update":
				if (known(message.id)) updatePreviewComment(commentsKey, message.id, message.body);
				return;
			case "remove":
				if (known(message.id)) removePreviewComments(commentsKey, [message.id]);
				return;
		}
	}, [commentMode, commentsKey, overlayToken]);
	// Sends the queue one page at a time; each message the daemon accepts drops
	// the comments it carried, so a failure keeps only the rest. As on desktop,
	// sending ends comment mode.
	const sendQueued = useCallback(async () => {
		const pending = previewComments(commentsKey);
		const target = currentConfig.current;
		if (!pending.length) return;
		setCommentBusy(true);
		try {
			if (!target) throw new AoError("PREVIEW_COMMENT_OFFLINE", "Not connected to this machine.");
			for (const { message, ids } of previewCommentMessages(pending)) {
				await sendMessage(target, sessionID, message, { userAuthored: true });
				removePreviewComments(commentsKey, ids);
			}
			haptics.success();
			setCommenting(false);
			setCommentNotice("Sent. The agent's reply appears in the session.");
		} catch (cause) {
			haptics.error();
			Alert.alert("Couldn't send the comments", userFacingError(cause, "Your comments are still here. Try again."));
		} finally {
			setCommentBusy(false);
		}
	}, [commentsKey, sessionID]);
	// The confirmation lists what goes, so nothing is sent that the reader did not write.
	const reviewQueued = useCallback(() => {
		const pending = previewComments(commentsKey);
		if (!pending.length || commentBusy) return;
		const noun = pending.length === 1 ? "comment" : "comments";
		const byId = new Map(pending.map((comment) => [comment.id, comment]));
		const summary = previewCommentMarks(pending).map((mark) => `${mark.number}. ${previewCommentLabel(byId.get(mark.id)!.context)}: ${mark.body}`).join("\n");
		Alert.alert(`Send ${pending.length} ${noun} to the agent?`, summary, [
			{ text: "Cancel", style: "cancel" },
			{ text: "Discard", style: "destructive", onPress: () => removePreviewComments(commentsKey, previewComments(commentsKey).map((comment) => comment.id)) },
			{ text: "Send", style: "default", onPress: () => void sendQueued() },
		]);
	}, [commentBusy, commentsKey, sendQueued]);

	// Reload and the choice between the two views, as native items in the bar.
	// Memoized: each new element re-registers the header's items, and the page
	// re-renders on every preview poll. The live browser draws the bar's right
	// side itself, ending with the view menu handed to it.
	const mode: PreviewMode = responsive ? "app" : "browser";
	const showMenu = hostMatches && Boolean(config || shown);
	const modeMenu = useMemo(() => showMenu ? previewModeMenu({ mode, appAvailable: canShowResponsive, onSelect: setActive }) : null, [canShowResponsive, mode, showMenu]);
	const headerItems = useMemo(() => modeMenu && !showingBrowser ? (
		<Stack.Toolbar placement="right">
			{showingApp ? (commenting
				? <Stack.Toolbar.Button accessibilityLabel="Stop commenting" style={{ fontWeight: "600" }} onPress={toggleCommenting}>Done</Stack.Toolbar.Button>
				: <Stack.Toolbar.Button icon={toolbarIcon("chat")} accessibilityLabel="Comment on the app preview" onPress={toggleCommenting} />) : null}
			{showingApp && !commenting ? <Stack.Toolbar.Button icon={toolbarIcon("refresh")} accessibilityLabel="Reload app preview" onPress={reloadApp} /> : null}
			{modeMenu}
		</Stack.Toolbar>
	) : null, [commenting, modeMenu, reloadApp, showingApp, showingBrowser, toggleCommenting]);

	// Android's back walks the page's own history first, as a browser's does,
	// and leaves Preview once the page is back where it started.
	const canGoBack = useCallback(() => webHistory.current, []);
	useFocusEffect(useCallback(() => {
		if (Platform.OS !== "android" || !showingApp) return;
		const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
			if (!canGoBack()) return false;
			web.current?.goBack();
			return true;
		});
		return () => subscription.remove();
	}, [canGoBack, showingApp]));

	// Approvals the agent waits on in this session, over whichever view shows.
	const subscribeSessionApprovals = useCallback((onChange: (cards: ApprovalCard[]) => void) =>
		config && hostMatches ? subscribeApprovals(config, sessionID, onChange) : () => {}, [config, hostMatches, sessionID]);
	const decideSessionApproval = useCallback((id: string, decision: ApprovalDecision) => {
		if (!currentConfig.current) return Promise.reject(new AoError("BROWSER_APPROVAL_OFFLINE", "Not connected to this machine"));
		return decideApproval(currentConfig.current, id, decision);
	}, []);

	const refreshPreview = useCallback(async () => {
		if (!hostMatches || !config || !sessionID) return;
		const route = `${routeHostId ?? ""}|${sessionID}`;
		try {
			const value = await getPreview(config, sessionID);
			if (currentConfig.current === config && currentRoute.current === route) {
				setLoaded({ config, id: sessionID, value });
				setPreviewError(undefined);
			}
		} catch (cause) {
			if (currentConfig.current === config && currentRoute.current === route) setPreviewError(userFacingError(cause));
		}
	}, [config, hostMatches, routeHostId, sessionID]);

	useEffect(() => {
		setActive(null);
	}, [routeHostId, sessionID]);

	useEffect(() => {
		// Retain selection knowledge during endpoint changes; previewForConfig
		// still prevents rendering its old URL with the new endpoint credentials.
		setPreviewError(undefined);
		if (!hostMatches) return;
		void refreshPreview();
		const poll = setInterval(() => { if (isAppActive()) void refreshPreview(); }, 5_000);
		return () => clearInterval(poll);
	}, [hostMatches, refreshPreview]);

	// Preview is pushed over the board, so the way back to it pops rather than
	// stacking a second board on top.
	if (!hostMatches) return <View style={styles.center}><EmptyState icon="globe" title="Preview belongs to another machine" message="Open it from that machine's session." action={<Button title="Open board" icon="workers" onPress={() => router.dismissTo("/")} />} /></View>;
	// Only with nothing to show yet: a page already open stays while the app
	// reconnects. An app switch closes the connection on purpose, so only a
	// machine that is really gone says so, and one that refused this phone says
	// that rather than spinning (see machineState).
	if (!preview && machine === "rejected") return <View style={styles.center}><MachineRejectedState /></View>;
	if (!preview && machine === "offline") return <View style={styles.center}><EmptyState icon="wifi-off" title="Machine offline" message="This preview loads once the app reconnects." /></View>;
	if (!config && !preview && !browserHeld) return <View style={styles.center}><EmptyState busy title="Connecting to this machine…" /></View>;

	return <View style={[styles.screen, { paddingTop: glassInset }]}>
		{headerItems}
		{refreshingResponsive ? <View style={styles.center}><EmptyState busy title="Loading mobile preview…" /></View> : !showingApp ? <BrowserLivePane sessionID={sessionID} onDisabled={onBrowserDisabled} onTitle={setBrowserTitle} headerItem={modeMenu} /> : appWaits ? <View style={styles.center}>{machine === "rejected" ? <MachineRejectedState /> : <EmptyState busy title="Connecting to this machine…" />}</View> : <View style={styles.appPane}>
			<WebView
				ref={web}
				source={appSource ?? { uri: preview.url }}
				style={styles.web}
				// The bar shows a load in progress; a reload keeps the page readable
				// under it rather than covering it with a spinner.
				renderLoading={() => <View />}
				// iOS: the edge swipe walks the page's history and a pull reloads it,
				// as in Safari.
				allowsBackForwardNavigationGestures
				// A pull reloads with the credential: only on a verified connection.
				pullToRefreshEnabled={Boolean(config)}
				refreshControlLightMode={scheme === "dark"}
				onLoadStart={() => {
					setPreviewError(undefined);
					setWebProgress(0);
				}}
				onLoadProgress={(event) => setWebProgress(event.nativeEvent.progress)}
				onLoadEnd={() => {
					setWebProgress(1);
					// A new page starts with the overlay off: it follows the screen again.
					syncOverlay();
				}}
				// Before the page's scripts, so they cannot see the overlay's token.
				injectedJavaScriptBeforeContentLoaded={overlayScript}
				onMessage={onWebMessage}
				// The composer focuses its field when it opens, keyboard and all.
				keyboardDisplayRequiresUserAction={false}
				onNavigationStateChange={onWebNavigation}
				onHttpError={(event) => setPreviewError(previewHttpErrorCopy(event.nativeEvent.statusCode))}
				onError={(event) => setPreviewError(event.nativeEvent.description || "Couldn't load this preview.")}
			/>
			<LoadingBar loading={webProgress < 1} progress={webProgress} accessibilityLabel="Loading app preview" />
			{previewError ? <View accessibilityRole="alert" style={[styles.webError, { bottom: insets.bottom + space.lg }]}>
				<AppSymbol name="warning" size={iconSize.md} color={t.red} />
				<Text style={styles.webErrorText}>{previewError}</Text>
				<Button variant="ghost" title="Retry" onPress={reloadApp} />
			</View> : null}
			{commentMode && !composing && !commentNotice && !queuedComments.length ? <View pointerEvents="none" style={[styles.commentHint, { top: space.md }]}>
				<Text style={styles.commentHintText}>Tap an element to comment on it</Text>
			</View> : null}
			{commentNotice ? <View pointerEvents="none" style={[styles.commentHint, { top: space.md }]}>
				<Text style={styles.commentHintText}>{commentNotice}</Text>
			</View> : null}
			{composing ? null : <ReviewButton count={queuedComments.length} onPress={reviewQueued} />}
		</View>}
		<ApprovalOverlay subscribe={subscribeSessionApprovals} decide={decideSessionApproval} openedFor={openedApproval} bottom={insets.bottom + space.lg} />
	</View>;
}

const makeStyles = (t: Theme) => StyleSheet.create({
	screen: { flex: 1, backgroundColor: t.bgBase },
	center: { flex: 1, backgroundColor: t.bgBase },
	appPane: { flex: 1, backgroundColor: t.bgBase },
	web: { flex: 1, backgroundColor: t.bgBase },
	webError: {
		position: "absolute",
		left: gutter,
		right: gutter,
		flexDirection: "row",
		alignItems: "center",
		gap: space.sm,
		borderRadius: radius.lg,
		borderCurve: "continuous",
		borderWidth: rowDividerWidth,
		borderColor: t.tintRed,
		backgroundColor: t.bgElevated,
		paddingLeft: space.md,
		paddingVertical: space.xxs,
	},
	commentHint: {
		position: "absolute",
		alignSelf: "center",
		borderRadius: radius.lg,
		borderCurve: "continuous",
		borderWidth: rowDividerWidth,
		borderColor: t.borderSubtle,
		backgroundColor: t.bgElevated,
		paddingHorizontal: space.md,
		paddingVertical: space.sm,
	},
	commentHintText: { color: t.textPrimary, fontFamily: font.medium, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	webErrorText: { flex: 1, color: t.textSecondary, fontFamily: font.regular, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
});

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

function previewHttpErrorCopy(status: number): string {
	if (status === 404 || status === 410) return "This page wasn't found. The agent may have moved or removed it.";
	if (status === 401 || status === 403) return "This page needs access this phone doesn't have.";
	if (status >= 500) return "The page's server hit an error. Check that the agent's dev server is running, then retry.";
	return "This page didn't load. Retry, or check it on that machine.";
}
