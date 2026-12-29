import { Stack, useFocusEffect, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, BackHandler, Platform, StyleSheet, Text, View } from "react-native";
import { isAppActive } from "../../lib/appStatePoll";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardController } from "react-native-keyboard-controller";
import { WebView, type WebViewMessageEvent, type WebViewNavigation } from "react-native-webview";
import { getPreview } from "../../lib/api";
import { AppSymbol } from "../../lib/AppSymbol";
import { authHeaders } from "../../lib/config";
import { userFacingError } from "../../lib/connectionError";
import { rowDividerWidth } from "../../lib/divider";
import { ReviewButton } from "../../lib/files/ReviewButton";
import { REVIEW_BUTTON_RISE } from "../../lib/files/ReviewButton.types";
import { reviewKey } from "../../lib/files/reviewStore";
import { haptics } from "../../lib/haptics";
import { heldPreview, hostRouteMatches, machineState } from "../../lib/hostRoute";
import { MachineOfflineState } from "../../lib/MachineOfflineState";
import { MachineRejectedState } from "../../lib/MachineRejectedState";
import { annotateOverlayScript, annotateSyncScript, parseAnnotateMessage, type AnnotateTheme } from "../../lib/preview/annotatePicker";
import type { BrowserAnnotationContext } from "../../../shared/browser/browser-annotations";
import { BrowserLivePane } from "../../lib/preview/BrowserLivePane";
import { LoadingBar } from "../../lib/preview/LoadingBar";
import { previewModeMenu, type PreviewMode } from "../../lib/preview/previewModeMenu";
import { SelectionComposer, type ComposerAction } from "../../lib/files/components";
import { usePreviewCommentSender } from "../../lib/preview/previewCommentSender";
import { addPreviewComment, agentPageURL, previewCommentLabel, previewCommentMarks, previewComments, removePreviewComments, updatePreviewComment, type PreviewComment } from "../../lib/preview/previewComments";
import { HostScope, useApp, useAppSelector } from "../../lib/store";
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
	const { id: rawID, title, hostId: routeHostId } = useLocalSearchParams<{ id: string; title?: string; hostId?: string }>();
	const sessionID = String(rawID ?? "");
	const navigation = useNavigation();
	const router = useRouter();
	// Read via useApp() so preview requests queue ahead of selector-driven covered chats on resume.
	const { config, currentHostId } = useApp();
	const appMachine = useAppSelector(machineState);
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
	const [webPage, setWebPage] = useState<string>();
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
		setWebPage(undefined);
		webHistory.current = false;
	}, [appURL]);
	const onWebNavigation = useCallback((event: WebViewNavigation) => {
		webHistory.current = event.canGoBack;
		if (event.url) setWebPage(event.url);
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
	const machine = !config ? appMachine : "ok";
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

	const [commenting, setCommenting] = useState(false);
	// `key` names one opening of the composer: sending it now turns it into an edit without remounting it.
	const [draft, setDraft] = useState<{ context: BrowserAnnotationContext; editing?: string; key: number }>();
	const draftKeys = useRef(0);
	const composing = Boolean(draft);
	// How far the composer stands over the page, keyboard included: the page shrinks above it.
	const [composerRise, setComposerRise] = useState(0);
	const wasComposing = useRef(false);
	useEffect(() => {
		// Android leaves the keyboard up when the focused comment field goes away.
		if (wasComposing.current && !composing) void KeyboardController.dismiss();
		wasComposing.current = composing;
	}, [composing]);
	const [commentNotice, setCommentNotice] = useState<string>();
	const commentsKey = reviewKey(currentHostId ?? undefined, sessionID);
	const sender = usePreviewCommentSender(config, sessionID, commentsKey);
	const queuedComments = sender.comments;
	const commentMode = commenting && showingApp;
	const shownPreview = useRef(preview);
	shownPreview.current = preview;
	const overlayToken = useMemo(() => `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`, []);
	const overlayScript = useMemo(() => annotateOverlayScript(overlayToken), [overlayToken]);
	const overlayTheme = useMemo((): AnnotateTheme => ({ background: t.bgElevated, foreground: t.textPrimary, accent: t.accent, onAccent: t.onAccent, accentTint: t.accentTint }), [t]);
	const showsSendButton = !composing && queuedComments.length > 0;
	const shownPage = webPage ?? appURL;
	const marks = useMemo(() => previewCommentMarks(queuedComments, commentMode ? shownPage : undefined), [commentMode, queuedComments, shownPage]);
	// Android may skip the before-content script on a page; installing again is a no-op.
	const syncOverlay = useCallback(() => {
		web.current?.injectJavaScript(overlayScript + annotateSyncScript({ enabled: commentMode, composing, theme: overlayTheme, marks }, shownPage));
	}, [commentMode, composing, marks, overlayScript, overlayTheme, shownPage]);
	useEffect(syncOverlay, [syncOverlay]);
	const toggleCommenting = useCallback(() => {
		haptics.select();
		setDraft(undefined);
		setCommenting(!commenting);
	}, [commenting]);
	useEffect(() => {
		setCommenting(false);
		setDraft(undefined);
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
		switch (message.action) {
			case "pick":
				haptics.select();
				setDraft({ context: message.context, key: ++draftKeys.current });
				return;
			case "edit": {
				const comment = previewComments(commentsKey).find((queued) => queued.id === message.id);
				if (!comment) return;
				haptics.select();
				setDraft({ context: comment.context, editing: comment.id, key: ++draftKeys.current });
				return;
			}
			case "unsupported":
				setCommenting(false);
				setDraft(undefined);
				setCommentNotice("Comments aren't available on this page.");
				return;
		}
	}, [commentMode, commentsKey, overlayToken]);
	// Keeps the comment queued, a new one or the edit, and returns it as queued.
	const queueDraft = useCallback((body: string): PreviewComment | undefined => {
		if (!draft) return undefined;
		// A comment sent or discarded while it was being edited comes back as a new one.
		if (draft.editing && updatePreviewComment(commentsKey, draft.editing, body)) return previewComments(commentsKey).find((comment) => comment.id === draft.editing);
		return addPreviewComment(commentsKey, draft.context, body, (page) => agentPageURL(page, shownPreview.current));
	}, [commentsKey, draft]);
	const { send: sendComments, clearError: clearSendError } = sender;
	const actOnDraft = useCallback(async (action: ComposerAction, text: string) => {
		const body = text.trim();
		const comment = body ? queueDraft(body) : undefined;
		if (!comment) return;
		if (action === "comment") {
			haptics.success();
			setDraft(undefined);
			return;
		}
		// Sent on its own; until it goes, it stays queued and the composer keeps editing it.
		setDraft((current) => current && { ...current, editing: comment.id });
		if (!await sendComments([comment])) return;
		setDraft(undefined);
		setCommentNotice("Sent. The agent's reply appears in the session.");
	}, [queueDraft, sendComments]);
	const deleteDraft = useCallback(() => {
		if (draft?.editing) removePreviewComments(commentsKey, [draft.editing]);
		setDraft(undefined);
	}, [commentsKey, draft]);
	const closeDraft = useCallback(() => setDraft(undefined), []);
	useEffect(() => {
		if (!draft) clearSendError();
	}, [clearSendError, draft]);
	const reviewQueued = useCallback(() => {
		if (!previewComments(commentsKey).length || sender.sending) return;
		router.push({ pathname: "/sheets/preview-review", params: { sessionId: sessionID, hostId: routeHostId } });
	}, [commentsKey, routeHostId, router, sender.sending, sessionID]);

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
				? Platform.OS === "android"
					? <Stack.Toolbar.Button icon={toolbarIcon("checkmark")} accessibilityLabel="Stop commenting" onPress={toggleCommenting} />
					: <Stack.Toolbar.Button accessibilityLabel="Stop commenting" style={{ fontWeight: "600" }} onPress={toggleCommenting}>Done</Stack.Toolbar.Button>
				: <Stack.Toolbar.Button icon={toolbarIcon("chat")} accessibilityLabel="Comment on the app preview" onPress={toggleCommenting} />) : null}
			{showingApp && !commenting ? <Stack.Toolbar.Button icon={toolbarIcon("refresh")} accessibilityLabel="Reload app preview" onPress={reloadApp} /> : null}
			{modeMenu}
		</Stack.Toolbar>
	) : null, [commenting, modeMenu, reloadApp, showingApp, showingBrowser, toggleCommenting]);

	// Android's back closes the comment box, then comment mode, then walks the
	// page's own history, as a browser's does, and leaves Preview once the page
	// is back where it started.
	const canGoBack = useCallback(() => webHistory.current, []);
	useFocusEffect(useCallback(() => {
		if (Platform.OS !== "android" || !showingApp) return;
		const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
			if (composing) setDraft(undefined);
			else if (commenting) setCommenting(false);
			else if (canGoBack()) web.current?.goBack();
			else return false;
			return true;
		});
		return () => subscription.remove();
	}, [canGoBack, commenting, composing, showingApp]));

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
	if (!preview && machine === "offline") return <View style={styles.center}><MachineOfflineState message="This preview loads once the app reconnects." /></View>;
	if (!config && !preview && !browserHeld) return <View style={styles.center}><EmptyState busy title="Connecting to this machine…" /></View>;

	return <View style={[styles.screen, { paddingTop: glassInset }]}>
		{headerItems}
		{refreshingResponsive ? <View style={styles.center}><EmptyState busy title="Loading mobile preview…" /></View> : !showingApp ? <BrowserLivePane sessionID={sessionID} onDisabled={onBrowserDisabled} onTitle={setBrowserTitle} headerItem={modeMenu} /> : appWaits ? <View style={styles.center}>{machine === "rejected" ? <MachineRejectedState /> : <EmptyState busy title="Connecting to this machine…" />}</View> : <View style={[styles.appPane, composing && { paddingBottom: composerRise }]}>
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
					setDraft(undefined);
				}}
				onLoadProgress={(event) => setWebProgress(event.nativeEvent.progress)}
				onLoadEnd={() => {
					setWebProgress(1);
					syncOverlay();
				}}
				injectedJavaScriptBeforeContentLoaded={overlayScript}
				onMessage={onWebMessage}
				onNavigationStateChange={onWebNavigation}
				onHttpError={(event) => setPreviewError(previewHttpErrorCopy(event.nativeEvent.statusCode))}
				onError={(event) => setPreviewError(event.nativeEvent.description || "Couldn't load this preview.")}
			/>
			<LoadingBar loading={webProgress < 1} progress={webProgress} accessibilityLabel="Loading app preview" />
			{previewError ? <View accessibilityRole="alert" style={[styles.webError, { bottom: insets.bottom + (showsSendButton ? REVIEW_BUTTON_RISE : space.lg) }]}>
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
			{showsSendButton ? <ReviewButton count={queuedComments.length} onPress={reviewQueued} /> : null}
			{draft ? <SelectionComposer
				key={draft.key}
				label={previewCommentLabel(draft.context)}
				busy={sender.sending}
				error={sender.error}
				initialText={draft.editing ? previewComments(commentsKey).find((comment) => comment.id === draft.editing)?.body ?? "" : ""}
				editing={Boolean(draft.editing)}
				autoFocus
				closeLabel="Close comment"
				onAction={(action, text) => void actOnDraft(action, text)}
				onDelete={draft.editing ? deleteDraft : undefined}
				onClose={closeDraft}
				onRise={setComposerRise}
			/> : null}
		</View>}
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
	// The artifact viewer's notice, so the two pages say things the same way.
	commentHint: { position: "absolute", alignSelf: "center", backgroundColor: t.bgElevated, borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderDefault, paddingHorizontal: space.lg, paddingVertical: space.sm },
	commentHintText: { fontFamily: font.medium, fontSize: type.footnote.fontSize, color: t.textPrimary },
	webErrorText: { flex: 1, color: t.textSecondary, fontFamily: font.regular, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
});

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

function previewHttpErrorCopy(status: number): string {
	if (status === 404 || status === 410) return "This page wasn't found. The agent may have moved or removed it.";
	if (status === 401 || status === 403) return "This page needs access this phone doesn't have.";
	if (status >= 500) return "The page's server hit an error. Check that the agent's dev server is running, then retry.";
	return "This page didn't load. Check it on that machine.";
}
