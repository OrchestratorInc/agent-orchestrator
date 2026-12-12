import { Stack, useRouter } from "expo-router";
import { startTransition, useCallback, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Platform, RefreshControl, StyleSheet, useWindowDimensions, View, type ViewToken } from "react-native";
import { ArtifactCard } from "../../lib/ArtifactCard";
import { filterArtifacts, type ArtifactEntry } from "../../lib/allArtifacts";
import { ARTIFACT_TYPES, type ArtifactType } from "../../../shared/artifacts/library";
import { CLOUD_HOST_ID } from "../../lib/cloud/mapping";
import { daemonArtifactsBackend, type ArtifactsBackend } from "../../lib/artifactsBackend";
import { haptics } from "../../lib/haptics";
import { relativeTime } from "../../lib/notificationView";
import { useApp } from "../../lib/store";
import type { Theme } from "../../lib/theme";
import { useTheme, useThemedStyles } from "../../lib/ThemeProvider";
import { space } from "../../lib/tokens";
import { toolbarIcon } from "../../lib/toolbarIcon";
import { EmptyState } from "../../lib/ui";
import { configReachKey, useArtifactLibrary } from "../../lib/useArtifactLibrary";
import { useArtifactsBackend } from "../../lib/useArtifactsBackend";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

const TYPE_LABELS: Record<ArtifactType, string> = { image: "Images", video: "Videos", document: "Documents" };
const TYPE_SYMBOLS = { image: "photo", video: "video", document: "doc.text" } as const satisfies Record<ArtifactType, string>;

// Cards reflow to three across once a column would be wider than a phone's half.
const WIDE_LAYOUT = 600;

/**
 * Artifacts, from the board's sidebar: everything desktop's Artifacts page
 * lists (workers', orchestrators' and archived sessions' files, and those
 * kept from deleted sessions, on every paired machine), newest first, as the
 * worker gallery's cards. Each says where it came from and when, and opens in
 * the artifact viewer.
 *
 * The header carries the system's own search (a glass button that opens
 * into a field on iOS 26) and a filter menu, by file type and, with more than
 * one machine, by machine: desktop's filters, matched by the same rules.
 *
 * Peeks load from each paired machine; a Cloud file shows its type's tile
 * until opened.
 */
export default function AllArtifactsScreen() {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const router = useRouter();
	const { currentHostId, hostStates } = useApp();
	const { width } = useWindowDimensions();
	const columns = width >= WIDE_LAYOUT ? 3 : 2;
	const { entries: all, loading, refresh } = useArtifactLibrary();
	const [query, setQuery] = useState("");
	const [type, setType] = useState<ArtifactType | undefined>();
	const [hostId, setHostId] = useState<string | undefined>();
	// The machines (and Cloud) that hold files, named as the board names them; the menu offers them with more than one.
	const locations = useMemo(() => {
		const held = new Set(all.flatMap((entry) => entry.hostId ? [entry.hostId] : []));
		return [
			...hostStates.filter((host) => held.has(host.hostId)).map((host) => ({ id: host.hostId, label: host.name, symbol: "laptopcomputer" as const })),
			...(held.has(CLOUD_HOST_ID) ? [{ id: CLOUD_HOST_ID, label: "Cloud", symbol: "cloud" as const }] : []),
		];
	}, [all, hostStates]);
	const locationKey = locations.map((location) => `${location.id}\n${location.label}`).join("\n");
	// A machine that no longer holds files stops filtering.
	const machine = hostId && locations.some((location) => location.id === hostId) ? hostId : undefined;
	const entries = useMemo(() => filterArtifacts(all, { query, type, hostId: machine }), [all, machine, query, type]);
	const filtered = Boolean(type || machine);
	// The current machine's backend is held through an app switch (see useArtifactsBackend); other machines' are made from their configs.
	const { backend: current } = useArtifactsBackend("");
	// Made again only when a machine's address changes, not on every poll, so previews are not restarted.
	const others = hostStates.flatMap((host) => host.config && host.hostId !== currentHostId ? [{ hostId: host.hostId, config: host.config }] : []);
	const othersRef = useRef(others);
	othersRef.current = others;
	const othersKey = others.map((host) => `${host.hostId}\n${configReachKey(host.config)}`).join("\n\n");
	const backends = useMemo(() => new Map<string, ArtifactsBackend>(othersRef.current.map((host) => [host.hostId, daemonArtifactsBackend(host.config)])), [othersKey]);
	const backendOf = useCallback((entry: ArtifactEntry) => !entry.hostId || entry.hostId === currentHostId ? current : backends.get(entry.hostId) ?? null, [backends, current, currentHostId]);
	// Each card's own session's file times, so a markdown peek's pictures are not served stale; one function per card, kept across renders.
	const versionOf = useMemo(() => new Map(entries.map((entry) => [entry.key, (filePath: string) => entry.files.find((file) => file.path === filePath)?.updatedAt])), [entries]);

	// Peeks load only for cards on screen; FlatList wants these callbacks stable.
	const [visibleKeys, setVisibleKeys] = useState<ReadonlySet<string>>(() => new Set());
	const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: ViewToken<ArtifactEntry>[] }) => {
		setVisibleKeys(new Set(viewableItems.flatMap((token) => token.item ? [token.item.key] : [])));
	}).current;
	const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 1, minimumViewTime: 120 }).current;

	const [refreshing, setRefreshing] = useState(false);
	// Each pull to refresh lets a card whose preview failed try it again.
	const [refreshes, setRefreshes] = useState(0);
	const onRefresh = useCallback(async () => {
		haptics.tap();
		setRefreshing(true);
		try {
			await refresh();
		} finally {
			setRefreshing(false);
			setRefreshes((count) => count + 1);
		}
	}, [refresh]);

	// Memoised: each new element registers the header's items again, and a
	// rebuild while the menu is open can close it under the finger.
	const filterMenu = useMemo(() => {
		const ios = Platform.OS === "ios";
		const choose = <T,>(set: (value: T) => void, value: T) => () => { haptics.select(); startTransition(() => set(value)); };
		const typeLabel = type ? TYPE_LABELS[type] : undefined;
		const machineLabel = locations.find((location) => location.id === machine)?.label;
		return (
			<Stack.Toolbar placement="right">
				<Stack.Toolbar.Menu
					// Filtered shows in the glyph, not colour alone, as the Workers filter does.
					icon={toolbarIcon(filtered ? { ios: "line.3.horizontal.decrease.circle.fill", android: "filter_list" } : "filter")}
					accessibilityLabel={filtered ? `Filter artifacts, showing ${[typeLabel, machineLabel].filter(Boolean).join(" on ")}` : "Filter artifacts"}
				>
					<Stack.Toolbar.Menu inline title="Type">
						<Stack.Toolbar.MenuAction icon={ios ? "square.grid.2x2" : undefined} isOn={!type} onPress={choose(setType, undefined)}>All types</Stack.Toolbar.MenuAction>
						{ARTIFACT_TYPES.map((value) => (
							<Stack.Toolbar.MenuAction key={value} icon={ios ? TYPE_SYMBOLS[value] : undefined} isOn={type === value} onPress={choose(setType, value)}>{TYPE_LABELS[value]}</Stack.Toolbar.MenuAction>
						))}
					</Stack.Toolbar.Menu>
					{locations.length > 1 ? (
						<Stack.Toolbar.Menu inline title="Machine">
							<Stack.Toolbar.MenuAction icon={ios ? "square.stack" : undefined} isOn={!machine} onPress={choose(setHostId, undefined)}>All machines</Stack.Toolbar.MenuAction>
							{locations.map((location) => (
								<Stack.Toolbar.MenuAction key={location.id} icon={ios ? location.symbol : undefined} isOn={machine === location.id} onPress={choose(setHostId, location.id)}>{location.label}</Stack.Toolbar.MenuAction>
							))}
						</Stack.Toolbar.Menu>
					) : null}
				</Stack.Toolbar.Menu>
			</Stack.Toolbar>
		);
		// locationKey stands for locations: the list is rebuilt on every poll, its names and ids only when machines change.
	}, [filtered, locationKey, machine, type]);

	return (
		<>
		{/* The system's search: on iOS 26 a glass button beside the filter that
		    opens into a field. Kept in the bar, not moved to the bottom toolbar. */}
		<Stack.SearchBar
			placement="integratedButton"
			allowToolbarIntegration={false}
			placeholder="Search artifacts"
			hideWhenScrolling={false}
			onChangeText={(event) => setQuery(event.nativeEvent.text)}
			onCancelButtonPress={() => setQuery("")}
		/>
		{filterMenu}
		<FlatList
			key={columns}
			style={styles.screen}
			contentInsetAdjustmentBehavior="automatic"
			contentContainerStyle={[styles.content, entries.length === 0 && styles.emptyContent]}
			data={entries}
			numColumns={columns}
			columnWrapperStyle={entries.length ? styles.row : undefined}
			keyExtractor={(entry) => entry.key}
			onViewableItemsChanged={onViewableItemsChanged}
			viewabilityConfig={viewabilityConfig}
			refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void onRefresh()} tintColor={t.accent} />}
			renderItem={({ item }) => (
				<View style={{ width: `${100 / columns}%`, paddingHorizontal: space.xs }}>
					<ArtifactCard
						artifact={item.artifact}
						backend={backendOf(item)}
						sessionId={item.sessionId}
						visible={visibleKeys.has(item.key)}
						refreshes={refreshes}
						versionOf={versionOf.get(item.key) ?? noVersion}
						meta={`${item.title} · ${relativeTime(item.artifact.updatedAt)}`}
						onOpen={() => {
							haptics.tap();
							router.push({ pathname: "/artifact/[sessionId]", params: { sessionId: item.sessionId, path: item.artifact.path, hostId: item.hostId } });
						}}
					/>
				</View>
			)}
			ListEmptyComponent={all.length > 0
				? <EmptyState icon="search" title="No matching artifacts" message={query.trim() ? `Nothing matches “${query.trim()}”.` : "Nothing matches these filters."} />
				: loading
					? <ActivityIndicator color={t.accent} accessibilityLabel="Loading artifacts" />
					: <EmptyState icon={{ ios: "doc.text", android: "description" }} title="No artifacts yet" message="Pages, documents and files your agents make show here." />}
		/>
		</>
	);
}

const noVersion = () => undefined;

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		screen: { flex: 1, backgroundColor: t.bgBase },
		content: { paddingHorizontal: space.lg - space.xs, paddingTop: space.md, paddingBottom: space.xxxl },
		emptyContent: { flexGrow: 1, justifyContent: "center" },
		row: { marginBottom: space.md },
	});
