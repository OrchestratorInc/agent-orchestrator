import { useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Image as ExpoImage } from "expo-image";
import { ActivityIndicator, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { artifactFormatLabel, artifactLanguage, artifactViewKind, shownText } from "../../lib/artifacts";
import { localArtifactPage, localPageFile, useShownPage, type HeldPage } from "../../lib/artifactPageFolder";
import { formatVersionTime, noteArtifactRestore, versionCompareChoices, versionPageHtml, type ArtifactVersion, type ArtifactVersionSummary } from "../../lib/artifactVersions";
import { backOr } from "../../lib/backNavigation";
import { ChatMarkdown } from "../../lib/chat/ChatMarkdown";
import { HighlightedCodeText } from "../../lib/chat/HighlightedCodeText";
import { useRenderTheme } from "../../lib/chat/RenderFrame";
import { artifactVersionHistory, type ArtifactsBackend } from "../../lib/artifactsBackend";
import { useArtifactsBackend } from "../../lib/useArtifactsBackend";
import { userFacingError } from "../../lib/connectionError";
import { haptics } from "../../lib/haptics";
import { hostRouteMatches } from "../../lib/hostRoute";
import { sourceKey, useVerifiedFor } from "../../lib/heldBackend";
import { Spinner } from "../../lib/Spinner";
import { HostScope, useAppSelector, useAppSnapshot } from "../../lib/store";
import type { Theme } from "../../lib/theme";
import { useTheme, useThemedStyles } from "../../lib/ThemeProvider";
import { useGlassBarInset } from "../../lib/useHeaderOverlap";
import { space, type } from "../../lib/tokens";
import { Button, EmptyState } from "../../lib/ui";
import { ARTIFACT_MEDIA_PLAYBACK } from "../../lib/artifactMediaPlayback";
import { ArtifactMedia } from "../../lib/ArtifactMedia";
import { SegmentedControl } from "../../lib/segmented-control";

// Past this, a version shows as plain text: a full grammar pass would stall the JS thread.
const MAX_HIGHLIGHTED_CHARS = 100 * 1024;

/**
 * One saved version of an artifact, read-only, with the two ways out: restore
 * it, or go back to the current file. Markdown renders and an HTML page shows
 * as the page, as the viewer shows the current file, so a version can be told
 * apart at a glance. A truncated page, and anything else, shows as source.
 */
export default function ArtifactVersionScreen() {
	const { hostId } = useLocalSearchParams<{ hostId?: string }>();
	return hostId ? <HostScope key={hostId} hostId={hostId}><ArtifactVersionContent /></HostScope> : <ArtifactVersionContent />;
}

function ArtifactVersionContent() {
	const glassInset = useGlassBarInset();
	const { sessionId: rawId, path: rawPath, version: rawVersion, hostId: routeHostId, from, published: rawPublished, current: rawCurrent } = useLocalSearchParams<{ sessionId: string; path?: string; version?: string; hostId?: string; from?: string; published?: string; current?: string }>();
	const sessionId = String(rawId ?? "");
	const path = String(rawPath ?? "");
	const version = Number(rawVersion);
	const publishedNumber = Number(rawPublished);
	// The version the file's share link serves, when opened from the Share page.
	const published = Number.isInteger(publishedNumber) && publishedNumber > 0 ? publishedNumber : undefined;
	const currentNumber = Number(rawCurrent);
	// From Share, the kept version checked to be the file on screen; none when the newest one lags it.
	const shareCurrent = Number.isInteger(currentNumber) && currentNumber > 0 ? currentNumber : undefined;
	const navigation = useNavigation();
	const router = useRouter();
	const insets = useSafeAreaInsets();
	const { width } = useWindowDimensions();
	const getAppState = useAppSnapshot();
	const currentHostId = useAppSelector((state) => state.currentHostId);
	const refresh = useCallback(() => getAppState().refresh(), [getAppState]);
	const hostMatches = hostRouteMatches(routeHostId, currentHostId);
	// The paired machine's daemon, or Orchestrator Cloud for a cloud session.
	const { backend, unavailable } = useArtifactsBackend(hostMatches ? sessionId : "");
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	// The version on screen: the one opened, or the published one or the current file flipped to.
	const [shown, setShown] = useState(version);
	useEffect(() => setShown(version), [version]);
	const [loaded, setLoaded] = useState<ArtifactVersion>();
	const [loadError, setLoadError] = useState<string>();
	const [attempt, setAttempt] = useState(0);
	const [history, setHistory] = useState<{ versions: ArtifactVersionSummary[]; media: boolean }>();
	const [restoring, setRestoring] = useState(false);
	const [restoreError, setRestoreError] = useState<string>();
	const now = useRef(new Date()).current;
	const valid = Boolean(sessionId && path && Number.isInteger(version) && version > 0);
	const viewKind = artifactViewKind({ path, kind: "file" });
	// A media version plays from its bytes; only its row is read here, as on the desktop.
	const mediaKind = viewKind === "video" || viewKind === "audio" || viewKind === "image" ? viewKind : undefined;

	useLayoutEffect(() => {
		navigation.setOptions({ title: path.split("/").pop() || "Version" });
	}, [navigation, path]);

	// The list says which version is current, and whether this machine keeps media versions.
	useEffect(() => {
		if (!backend || !hostMatches || !valid) return;
		const controller = new AbortController();
		// For media the list is the version: a retry starts from no error.
		if (mediaKind) setLoadError(undefined);
		artifactVersionHistory(backend, sessionId, path, controller.signal)
			.then((result) => { if (!controller.signal.aborted) setHistory(result); })
			.catch((cause) => { if (!controller.signal.aborted && mediaKind) setLoadError(userFacingError(cause, "Couldn't load this version.")); });
		return () => controller.abort();
	}, [attempt, backend, hostMatches, mediaKind, path, sessionId, valid]);

	useEffect(() => {
		if (!backend || !hostMatches || !valid || mediaKind) return;
		const controller = new AbortController();
		setLoadError(undefined);
		backend.version(sessionId, path, shown, controller.signal)
			.then(setLoaded)
			.catch((cause) => { if (!controller.signal.aborted) setLoadError(userFacingError(cause, "Couldn't load this version.")); });
		return () => controller.abort();
	}, [attempt, backend, hostMatches, mediaKind, path, sessionId, shown, valid]);

	// Share's current stands until this screen's own read finds a newer version, which it no longer is.
	const current = from === "share" ? (history && history.versions[0]?.version !== shareCurrent ? undefined : shareCurrent) : history?.versions[0]?.version;
	const restore = useCallback(async () => {
		if (!backend) return;
		setRestoring(true);
		setRestoreError(undefined);
		try {
			await backend.restore(sessionId, path, shown);
			haptics.success();
			noteArtifactRestore();
			// The file's new modified time reloads the viewer behind this screen.
			void refresh().catch(() => {});
			backOr(router);
		} catch (cause) {
			haptics.error();
			setRestoreError(userFacingError(cause, "Couldn't restore this version."));
		} finally {
			setRestoring(false);
		}
	}, [backend, path, refresh, router, sessionId, shown]);

	if (!hostMatches) return <View style={styles.center}><EmptyState icon={{ ios: "doc.text", android: "description" }} title="This artifact belongs to another machine" message="Open it from that machine's session." /></View>;
	if (!valid) return <View style={styles.center}><EmptyState icon="history" title="This version can't be opened" message="Open it again from the artifact's history." /></View>;
	if (unavailable) return <View style={styles.center}><EmptyState icon="cloud" title="This version is unavailable" message={unavailable} /></View>;
	const summary = mediaKind ? history?.versions.find((item) => item.version === shown) : loaded?.version === shown ? loaded : undefined;
	// From Share: flip between the published version, this one, and the current file to see what changed.
	const choices = from === "share" ? versionCompareChoices(version, current, published) : [];
	const compare = choices.length ? (
		<View style={styles.compare}>
			<SegmentedControl
				options={choices.map((choice) => ({ value: String(choice.version), label: choice.label }))}
				value={String(shown)}
				onChange={(next) => { haptics.select(); setRestoreError(undefined); setShown(Number(next)); }}
				label="Version to view"
				testID="artifact-version-compare"
				width={width - space.lg * 2}
			/>
		</View>
	) : null;
	// An older machine serves the live file under a media version's label: nothing to show.
	if (mediaKind && history && (!history.media || !backend?.savedVersionSource)) return <View style={styles.center}><EmptyState icon="history" title="This version can't be shown here" message="Update Orchestrator on that machine to see earlier versions of media files." /></View>;
	// A media version is read from the list, which may no longer keep it.
	const failure = loadError ?? (mediaKind && history && !summary ? "This version is no longer kept on this machine." : undefined);
	if (!summary && failure) {
		const failed = <EmptyState icon="history" title="Couldn't load this version" message={failure} action={<Button title="Try again" icon="refresh-cw" onPress={() => { setHistory(undefined); setLoadError(undefined); setAttempt((n) => n + 1); }} />} />;
		// The switcher stays, so another version is one tap away.
		return compare ? <View style={[styles.screen, { paddingTop: glassInset }]}>{compare}<View style={styles.center}>{failed}</View></View> : <View style={styles.center}>{failed}</View>;
	}
	if (!summary || !backend) return <View style={styles.center}><Spinner accessibilityLabel="Loading version" color={t.accent} /></View>;

	const banner = summary.version === current ? `Viewing the current file, saved ${formatVersionTime(summary.createdAt, now)}` : `Viewing the version from ${formatVersionTime(summary.createdAt, now) || `version ${summary.version}`}`;
	const text = mediaKind ? undefined : loaded;
	const markdown = viewKind === "markdown";
	// A long version shows its start, as the viewer does: a text view is laid out whole.
	const visibleText = text ? shownText(text.content) : undefined;
	// Only the path is known here; the daemon calls .html and .htm files pages.
	const page = text && /\.html?$/i.test(path) && !text.truncated;
	return (
		<View style={[styles.screen, { paddingTop: glassInset }]}>
			<View style={styles.banner}>
				<Text style={styles.bannerText}>{banner}</Text>
			</View>
			{compare}
			{text?.truncated || visibleText?.truncated ? (
				<View style={styles.truncated}><Text style={styles.truncatedText}>Showing the start of this version. Restoring it writes the whole file.</Text></View>
			) : null}
			{mediaKind ? (
				<VersionMedia key={summary.version} backend={backend} sessionId={sessionId} path={path} version={summary} kind={mediaKind} label={banner} />
			) : page && text ? (
				<VersionPage backend={backend} sessionId={sessionId} path={path} version={text} />
			) : visibleText ? (
				<ScrollView style={styles.screen} contentContainerStyle={markdown ? styles.document : styles.code}>
					{markdown ? (
						<ChatMarkdown text={visibleText.text} />
					) : (
						<HighlightedCodeText code={visibleText.text} language={artifactLanguage(path)} streaming={visibleText.text.length > MAX_HIGHLIGHTED_CHARS} style={styles.codeText} />
					)}
				</ScrollView>
			) : null}
			<View style={[styles.bar, { paddingBottom: Math.max(insets.bottom, space.md) }]}>
				{restoreError ? <Text accessibilityRole="alert" style={styles.error}>{restoreError}</Text> : null}
				<View style={styles.actions}>
					<Button title="Back to current" variant="ghost" onPress={() => backOr(router)} style={styles.action} />
					{/* On Cloud only the session's creator may restore its files; the current file has nothing to restore. */}
					{backend.canChange !== false && summary.version !== current ? <Button title={restoring ? "Restoring" : "Restore this version"} icon={{ ios: "arrow.counterclockwise", android: "restore" }} loading={restoring} disabled={restoring} onPress={() => void restore()} style={styles.action} /> : null}
				</View>
			</View>
		</View>
	);
}

/**
 * A saved media version, played from its bytes. Its source carries the
 * machine's credential, so a version flipped to while the app reconnects
 * waits for the machine to answer as itself before it loads (see heldBackend).
 */
function VersionMedia({ backend, sessionId, path, version, kind, label }: { backend: ArtifactsBackend; sessionId: string; path: string; version: ArtifactVersionSummary; kind: "video" | "audio" | "image"; label: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const [failed, setFailed] = useState(false);
	const [retrying, setRetrying] = useState(false);
	const [attempt, setAttempt] = useState(0);
	const source = backend.savedVersionSource?.(sessionId, path, version.version);
	const ready = useVerifiedFor(backend, sourceKey(source));
	if (!source) return <View style={styles.center}><EmptyState icon="history" title="This version can't be shown here" message="Its path isn't one the phone can request." /></View>;
	if (!ready) return <View style={styles.center}><ActivityIndicator color={t.accent} /></View>;
	if (failed) return <View style={styles.center}><EmptyState icon="history" title="Couldn't load this version" action={<Button title="Try again" icon="refresh-cw" onPress={() => { setFailed(false); setRetrying(true); setAttempt((n) => n + 1); }} />} /></View>;
	if (kind === "image") return (
		<View style={styles.screen}>
			<ExpoImage key={attempt} source={source} contentFit="contain" style={styles.screen} accessibilityLabel={label} onLoad={() => setRetrying(false)} onError={() => setFailed(true)} />
			{retrying ? <Spinner style={StyleSheet.absoluteFill} accessibilityLabel="Loading image" /> : null}
		</View>
	);
	return <ArtifactMedia source={source} kind={kind} active name={path.split("/").pop() || path} label={artifactFormatLabel({ path, size: version.size })} renew={backend.renew} />;
}

const noVersion = () => undefined;

/**
 * A saved HTML version drawn as a page. The version is stored raw, so AO's
 * theme is written in here, and the files it links are copied beside it on
 * the phone as for the live page (artifactPageFolder.ts; they are today's
 * files, not the version's). If that fails, the page shows without them.
 */
function VersionPage({ backend, sessionId, path, version }: { backend: ArtifactsBackend; sessionId: string; path: string; version: ArtifactVersion }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const theme = useRenderTheme();
	const themed = useMemo(() => versionPageHtml(version.content, theme), [theme, version.content]);
	const [built, setBuilt] = useState<{ from: string; file?: string; folder?: string; page?: HeldPage }>();
	const handed = useRef<HeldPage | undefined>(undefined);
	useEffect(() => {
		let live = true;
		localArtifactPage({ backend, sessionId, path, versionOf: noVersion, html: async () => themed })
			.then((page) => {
				if (!live) return page.release();
				handed.current = page;
				const next = { from: themed, file: localPageFile(page, page.html), folder: page.folder, page };
				setBuilt((before) => {
					if (before?.page && before.page !== page) before.page.release();
					return next;
				});
			})
			.catch(() => { if (live) setBuilt({ from: themed }); });
		// A page handed over but never shown (the screen closed first) lets go of
		// its folder; once shown, useShownPage holds it and this does nothing.
		return () => { live = false; handed.current?.release(); handed.current = undefined; };
	}, [backend, path, sessionId, themed]);
	// Held while shown: the live viewer behind this screen may build the same page again.
	useShownPage(built?.page);
	if (built?.from !== themed) return <View style={styles.center}><ActivityIndicator color={t.accent} /></View>;
	const folder = built.file ? built.folder : undefined;
	return (
		<WebView
			{...ARTIFACT_MEDIA_PLAYBACK}
			// From its folder on the phone (or, failing that, from memory with no
			// origin): it cannot reach the daemon. iOS grants it that folder alone;
			// on Android an <img> or frame could show another of the app's files,
			// but its scripts cannot read any file, and it navigates to no other file.
			source={built.file ? { uri: built.file } : { html: themed }}
			{...(folder ? { allowFileAccess: true, allowingReadAccessToURL: folder, originWhitelist: ["http://*", "https://*", "file://*"] } : undefined)}
			style={styles.web}
			setSupportMultipleWindows={false}
			javaScriptCanOpenWindowsAutomatically={false}
			// A version is read-only: links inside it do not navigate.
			onShouldStartLoadWithRequest={(request) => request.isTopFrame === false || /^(about:|data:)/.test(request.url) || (folder !== undefined && request.url === built.file)}
		/>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	screen: { flex: 1, backgroundColor: t.bgBase },
	center: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: space.xxxl, backgroundColor: t.bgBase },
	compare: { paddingHorizontal: space.lg, paddingVertical: space.sm, backgroundColor: t.bgSurface, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: t.borderSubtle },
	banner: { paddingHorizontal: space.lg, paddingVertical: space.sm, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: t.borderSubtle, backgroundColor: t.bgSurface },
	bannerText: { fontFamily: "Geist_500Medium", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "500" },
	truncated: { paddingHorizontal: space.lg, paddingVertical: space.sm, backgroundColor: t.tintAmber },
	truncatedText: { fontFamily: "Geist_400Regular", color: t.amber, fontSize: type.caption2.fontSize, lineHeight: type.caption2.lineHeight },
	web: { flex: 1, backgroundColor: t.bgBase },
	document: { paddingHorizontal: space.lg, paddingTop: space.lg, paddingBottom: space.xxxl },
	code: { padding: space.lg, paddingBottom: space.xxxl },
	codeText: { fontFamily: t.fontMono, color: t.textPrimary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	bar: { gap: space.sm, paddingHorizontal: space.lg, paddingTop: space.md, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: t.borderSubtle, backgroundColor: t.bgSurface },
	actions: { flexDirection: "row", gap: space.sm },
	action: { flex: 1 },
	error: { fontFamily: "Geist_400Regular", color: t.red, fontSize: type.caption2.fontSize, lineHeight: type.caption2.lineHeight },
});

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";
