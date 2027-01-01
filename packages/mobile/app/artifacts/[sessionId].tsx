import { LoadingState } from "../../lib/LoadingState";
import { useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import type { GalleryPriority } from "../../lib/ArtifactGalleryImage";
import { GalleryPreload, useGalleryMotion } from "../../lib/GalleryPreload";
import { ArtifactPoster } from "../../lib/ArtifactPoster";
import { useArtifactActions } from "../../lib/artifact-menu";
import { deliverableArtifacts } from "../../../shared/artifacts/deliverables";
import { artifactTitle, artifactTypeWord, artifactViewKind, formatArtifactSize, type SessionArtifact } from "../../lib/artifacts";
import { haptics } from "../../lib/haptics";
import { hostRouteMatches, machineState } from "../../lib/hostRoute";
import { MachineOfflineState } from "../../lib/MachineOfflineState";
import { MachineRejectedState } from "../../lib/MachineRejectedState";
import { relativeTime } from "../../lib/notificationView";
import type { ArtifactsBackend } from "../../lib/artifactsBackend";
import { useArtifactsBackend } from "../../lib/useArtifactsBackend";
import { HostScope, useAppSelector } from "../../lib/store";
import type { Theme } from "../../lib/theme";
import { useTheme, useThemedStyles } from "../../lib/ThemeProvider";
import { ToastHost } from "../../lib/Toast";
import { font, fontScaleCap, press, radius, space, type } from "../../lib/tokens";
import { Button, EmptyState } from "../../lib/ui";
import { useSessionArtifacts } from "../../lib/useSessionArtifacts";
import { MINUTE_MS, useNow } from "../../lib/useNow";

/** Session-scoped counterpart of the desktop's Artifacts inspector tab. */
export default function SessionArtifactsScreen() {
	const { hostId } = useLocalSearchParams<{ hostId?: string }>();
	return hostId ? <HostScope key={hostId} hostId={hostId}><SessionArtifactsContent /></HostScope> : <SessionArtifactsContent />;
}

// Cards reflow to three across once a column would be wider than a phone's half.
const WIDE_LAYOUT = 600;

function SessionArtifactsContent() {
	const { sessionId: rawId, title, hostId: routeHostId } = useLocalSearchParams<{ sessionId: string; title?: string; hostId?: string }>();
	const sessionId = String(rawId ?? "");
	const navigation = useNavigation();
	const router = useRouter();
	const currentHostId = useAppSelector((state) => state.currentHostId);
	const appMachine = useAppSelector(machineState);
	const hostMatches = hostRouteMatches(routeHostId, currentHostId);
	// The paired machine's daemon, or Orchestrator Cloud for a cloud session.
	const { backend, cloud, unavailable } = useArtifactsBackend(hostMatches ? sessionId : "", { preloadList: true });
	const machine = !backend && !cloud ? appMachine : "ok";
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const { width } = useWindowDimensions();
	const columns = width >= WIDE_LAYOUT ? 3 : 2;
	const { artifacts, loading, error, reload, markDeleted } = useSessionArtifacts(hostMatches ? sessionId : "", backend);
	// A listed file's modified time, so a markdown card's regenerated image is not served from cache.
	// The list shows deliverables only; `artifacts` stays whole for link lookups.
	const listedArtifacts = useMemo(() => (artifacts ? deliverableArtifacts(artifacts) : []), [artifacts]);
	const versionOf = useCallback((filePath: string) => artifacts?.find((file) => file.path === filePath)?.updatedAt, [artifacts]);
	const onDeleted = useCallback((artifact: SessionArtifact) => markDeleted(artifact.path), [markDeleted]);
	const { openMenu, menu, toast } = useArtifactActions(sessionId, backend, onDeleted);
	const [refreshing, setRefreshing] = useState(false);
	// Each pull to refresh lets a card whose preview failed try it again.
	const [refreshes, setRefreshes] = useState(0);

	useLayoutEffect(() => {
		navigation.setOptions({ title: "Artifacts" });
	}, [navigation]);

	const open = useCallback((artifact: SessionArtifact) => {
		haptics.tap();
		router.push({ pathname: "/artifact/[sessionId]", params: { sessionId, path: artifact.path, hostId: routeHostId } });
	}, [routeHostId, router, sessionId]);

	// Ask the agent opens the file with a comment on all of it already open.
	const ask = useCallback((artifact: SessionArtifact) => {
		router.push({ pathname: "/artifact/[sessionId]", params: { sessionId, path: artifact.path, hostId: routeHostId, ask: "1" } });
	}, [routeHostId, router, sessionId]);

	const openHistory = useCallback((artifact: SessionArtifact) => {
		router.push({ pathname: "/sheets/artifact-history", params: { sessionId, path: artifact.path, name: artifact.name, hostId: routeHostId, origin: "gallery" } });
	}, [routeHostId, router, sessionId]);
	const openPublish = useCallback((artifact: SessionArtifact) => {
		router.push({ pathname: "/artifact-share/[sessionId]", params: { sessionId, path: artifact.path, hostId: routeHostId } });
	}, [routeHostId, router, sessionId]);

	const [range, setRange] = useState<{ first: number; last: number }>();
	const hasPreviews = useMemo(() => listedArtifacts.some((file) => file.imagePreview?.dataUri || file.imagePreviewPending), [listedArtifacts]);
	const motion = useGalleryMotion(listedArtifacts.length, columns);
	const flying = motion.landing !== undefined;
	const [prefetch, setPrefetch] = useState(false);
	const startPrefetch = useCallback(() => setPrefetch(true), []);
	const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: Array<{ index?: number }> }) => {
		const first = viewableItems[0]?.index;
		const last = viewableItems.at(-1)?.index;
		if (first != null && last != null) setRange((old) => old?.first === first && old.last === last ? old : { first, last });
	}).current;
	const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 1 }).current;
	const { first, last } = range ?? { first: 0, last: columns * 3 - 1 };
	useEffect(() => {
		if (!range || prefetch) return;
		const start = setTimeout(startPrefetch, 300);
		return () => clearTimeout(start);
	}, [range, prefetch, startPrefetch]);
	const posterWidth = (width - 2 * (space.lg - space.xs)) / columns - 2 * (space.xs + StyleSheet.hairlineWidth);
	const nextPage = backend?.cloud && first > 0
		? listedArtifacts.slice(last + 1, last + 1 + Math.min(10, last - first + 1))
			.find((item) => item.updatedAt && item.size > 0 && item.size <= 64 << 10 && artifactViewKind(item) === "html")
		: undefined;
	const openCardMenu = useCallback((artifact: SessionArtifact) => {
		openMenu(artifact, {
			onOpen: () => open(artifact),
			onPublish: () => openPublish(artifact),
			onAsk: () => ask(artifact),
			onHistory: () => openHistory(artifact),
		});
	}, [ask, open, openHistory, openMenu, openPublish]);
	const now = useNow(MINUTE_MS);
	const renderArtifactCard = useCallback(({ item, index }: { item: (typeof listedArtifacts)[number]; index: number }) => (
		<View style={{ width: `${100 / columns}%`, paddingHorizontal: space.xs }}>
			<ArtifactCard
				artifact={item}
				backend={backend}
				sessionId={sessionId}
				visible={range ? index >= first && index <= last : index < columns}
				priority={artifactViewKind(item) === "html" ? (item === nextPage ? "low" : "cached")
					: index >= first && index <= last && !(flying && item.imagePreview?.dataUri) ? "high" : "cached"}
				onPhotoLoad={startPrefetch}
				refreshes={refreshes}
				now={now}
				versionOf={versionOf}
				onOpen={open}
				onMenu={item.bundle ? undefined : openCardMenu}
			/>
		</View>
	), [backend, columns, first, flying, last, nextPage, now, open, openCardMenu, range, refreshes, sessionId, startPrefetch, versionOf]);

	const onRefresh = useCallback(async () => {
		haptics.tap();
		setRefreshing(true);
		try {
			await reload();
		} finally {
			setRefreshing(false);
			setRefreshes((count) => count + 1);
		}
	}, [reload]);

	if (!hostMatches) return <View style={styles.center}><EmptyState icon="fileText" title="These artifacts belong to another machine" message="Open them from that machine's session." action={<Button title="Open board" icon={{ ios: "square.grid.2x2", android: "dashboard" }} onPress={() => router.navigate("/")} />} /></View>;
	if (unavailable) return <View style={styles.center}><EmptyState icon="cloud" title="Artifacts unavailable" message={unavailable} /></View>;
	// Not for a connection an app switch closed: that one reconnects. A machine
	// that refused this phone says so rather than spinning (see machineState).
	if (machine === "rejected") return <View style={styles.center}><MachineRejectedState /></View>;
	if (machine === "offline") return <View style={styles.center}><MachineOfflineState message="Artifacts load once the app reconnects." /></View>;
	if (!artifacts && (loading || !backend)) return <View style={styles.center}><LoadingState label="Loading artifacts" /></View>;
	if (!artifacts) return <View style={styles.center}><EmptyState icon="fileText" title="Couldn't load artifacts" message={error} action={<Button title="Try again" icon="refresh-cw" onPress={() => void onRefresh()} />} /></View>;

	return (
		<>
			<FlatList
				key={columns}
				style={styles.screen}
				contentInsetAdjustmentBehavior="automatic"
				contentContainerStyle={[styles.content, listedArtifacts.length === 0 && styles.emptyContent]}
				data={listedArtifacts}
				numColumns={columns}
				initialNumToRender={hasPreviews ? 8 : 5}
				windowSize={hasPreviews ? (columns === 2 ? 25 : 13) : (columns === 2 ? 9 : 5)}
				maxToRenderPerBatch={hasPreviews ? 8 : undefined}
				updateCellsBatchingPeriod={hasPreviews ? 8 : undefined}
				removeClippedSubviews={hasPreviews ? false : undefined}
				columnWrapperStyle={listedArtifacts.length ? styles.row : undefined}
				keyExtractor={(artifact) => artifact.path}
				onViewableItemsChanged={onViewableItemsChanged}
				onScrollBeginDrag={(event) => { startPrefetch(); motion.begin(event); }}
				onScroll={motion.track}
				onScrollEndDrag={motion.track}
				onMomentumScrollEnd={motion.settle}
				scrollEventThrottle={40}
				viewabilityConfig={viewabilityConfig}
				refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void onRefresh()} tintColor={t.accent} />}
				ListHeaderComponent={title ? <Text numberOfLines={1} style={styles.caption}>{title}</Text> : undefined}
				ListEmptyComponent={<EmptyState icon="fileText" title="No artifacts yet" message="Pages and documents the agent writes for this session show up here." />}
				renderItem={renderArtifactCard}
			/>
			{backend && motion.active && prefetch && !refreshing ?
				<GalleryPreload backend={backend} sessionId={sessionId} files={listedArtifacts} first={first} last={last}
					landing={motion.landing} direction={motion.direction} width={posterWidth} retries={refreshes} measured={motion.measured} /> : null}
			{menu}
			<ToastHost toast={toast} />
		</>
	);
}

const ArtifactCard = memo(function ArtifactCard({ artifact, backend, sessionId, visible, priority, onPhotoLoad, refreshes, now, versionOf, onOpen, onMenu }: {
	artifact: SessionArtifact;
	backend: ArtifactsBackend | null;
	sessionId: string;
	/** On screen: the card's preview of its contents may load. */
	visible: boolean;
	priority: GalleryPriority;
	onPhotoLoad(): void;
	/** Pulls to refresh so far; a failed preview is tried again after one. */
	refreshes: number;
	now: number;
	versionOf(path: string): string | undefined;
	onOpen(artifact: SessionArtifact): void;
	onMenu?(artifact: SessionArtifact): void;
}) {
	const styles = useThemedStyles(makeStyles);
	const age = relativeTime(artifact.updatedAt, now);
	const visibility = artifact.shareUrl ? (artifact.shareAccess === "restricted" ? "Private" : "Public") : "";
	const meta = [artifactTypeWord(artifact), visibility, age, formatArtifactSize(artifact.size)].filter(Boolean).join(" · ");
	const handlePress = useCallback(() => onOpen(artifact), [artifact, onOpen]);
	const handleMenu = useCallback(() => onMenu?.(artifact), [artifact, onMenu]);
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={`${artifactTitle(artifact.name)}, ${meta}`}
			accessibilityHint="Opens the artifact. Long-press for more actions."
			accessibilityActions={[{ name: "longpress", label: "More actions" }]}
			onAccessibilityAction={(event) => { if (event.nativeEvent.actionName === "longpress") onMenu?.(artifact); }}
			onPress={handlePress}
			onLongPress={onMenu ? handleMenu : undefined}
			delayLongPress={350}
			style={styles.card}
		>
			{({ pressed }) => (<>
				<ArtifactPoster artifact={artifact} backend={backend} sessionId={sessionId} visible={visible} gallery={priority} onPhotoLoad={onPhotoLoad} versionOf={versionOf} retries={refreshes} style={styles.poster} />
				<View style={styles.label}>
					<Text maxFontSizeMultiplier={fontScaleCap.body} numberOfLines={1} style={styles.name}>{artifactTitle(artifact.name)}</Text>
					{meta ? <Text maxFontSizeMultiplier={fontScaleCap.body} numberOfLines={1} style={styles.meta}>{meta}</Text> : null}
				</View>
				{/* Pressed, the card dims under a veil: an Android WebView does not fade
				    with a parent's opacity, and fading one can blank it for a frame. */}
				{pressed ? <View pointerEvents="none" style={styles.pressed} /> : null}
			</>)}
		</Pressable>
	);
});

const makeStyles = (t: Theme) => StyleSheet.create({
	screen: { flex: 1, backgroundColor: t.bgBase },
	content: { paddingHorizontal: space.lg - space.xs, paddingTop: space.md, paddingBottom: space.xxxl },
	emptyContent: { flexGrow: 1, justifyContent: "center" },
	row: { marginBottom: space.md },
	caption: { fontFamily: font.medium, color: t.textTertiary, fontSize: type.caption1.fontSize, lineHeight: type.caption1.lineHeight, paddingHorizontal: space.xs, marginBottom: space.md },
	center: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: space.xxxl, backgroundColor: t.bgBase },
	card: { overflow: "hidden", borderRadius: radius.lg, borderCurve: "continuous", backgroundColor: t.bgElevated, borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderSubtle },
	poster: { aspectRatio: 4 / 3 },
	pressed: { ...StyleSheet.absoluteFill, backgroundColor: t.bgBase, opacity: 1 - press.opacity },
	label: { paddingHorizontal: space.md, paddingVertical: space.sm, gap: space.hair },
	name: { fontFamily: font.medium, color: t.textPrimary, fontSize: type.subheadline.fontSize, fontWeight: "500" },
	meta: { fontFamily: font.regular, color: t.textTertiary, fontSize: type.caption2.fontSize, lineHeight: type.caption2.lineHeight },
});

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";
