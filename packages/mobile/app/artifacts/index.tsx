import { useRouter } from "expo-router";
import { useCallback, useMemo, useRef, useState } from "react";
import { FlatList, StyleSheet, useWindowDimensions, View, type ViewToken } from "react-native";
import { ArtifactCard } from "../../lib/ArtifactCard";
import { allArtifacts, type ArtifactEntry } from "../../lib/allArtifacts";
import { haptics } from "../../lib/haptics";
import { sessionHostId } from "../../lib/hostedRows";
import { relativeTime } from "../../lib/notificationView";
import { sessionTitle } from "../../lib/sessionStatus";
import { useApp } from "../../lib/store";
import type { Theme } from "../../lib/theme";
import { useThemedStyles } from "../../lib/ThemeProvider";
import { space } from "../../lib/tokens";
import { EmptyState } from "../../lib/ui";
import { useArtifactsBackend } from "../../lib/useArtifactsBackend";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

const noVersion = () => undefined;
// Cards reflow to three across once a column would be wider than a phone's half.
const WIDE_LAYOUT = 600;

/**
 * Artifacts, from the board's sidebar: what every worker made, newest first,
 * as cards with a peek at each, the worker's gallery's cards. Each says which
 * worker made it and when, and opens in the artifact viewer.
 *
 * Peeks load from the machine the phone is on; a card from another machine
 * shows its type's tile until opened.
 */
export default function AllArtifactsScreen() {
	const styles = useThemedStyles(makeStyles);
	const router = useRouter();
	const { allSessions, currentHostId } = useApp();
	const { width } = useWindowDimensions();
	const columns = width >= WIDE_LAYOUT ? 3 : 2;
	const entries = useMemo(() => allArtifacts(allSessions), [allSessions]);
	// The current machine's daemon; any session id reads the same one.
	const { backend } = useArtifactsBackend("");
	const here = useCallback((entry: ArtifactEntry) => {
		const host = sessionHostId(entry.session);
		return !host || host === currentHostId;
	}, [currentHostId]);
	// Each card's own worker's file times, so a markdown peek's images are not served stale; one function per card, kept across renders.
	const versionOf = useMemo(() => new Map(entries.map((entry) => [entry.key, (filePath: string) => entry.session.artifacts?.find((file) => file.path === filePath)?.updatedAt])), [entries]);

	// Peeks load only for cards on screen; FlatList wants these callbacks stable.
	const [visibleKeys, setVisibleKeys] = useState<ReadonlySet<string>>(() => new Set());
	const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: ViewToken<ArtifactEntry>[] }) => {
		setVisibleKeys(new Set(viewableItems.flatMap((token) => token.item ? [token.item.key] : [])));
	}).current;
	const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 1, minimumViewTime: 120 }).current;

	return (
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
			renderItem={({ item }) => (
				<View style={{ width: `${100 / columns}%`, paddingHorizontal: space.xs }}>
					<ArtifactCard
						artifact={item.artifact}
						backend={here(item) ? backend : null}
						sessionId={item.session.id}
						visible={visibleKeys.has(item.key)}
						refreshes={0}
						versionOf={versionOf.get(item.key) ?? noVersion}
						meta={`${sessionTitle(item.session)} · ${relativeTime(item.artifact.updatedAt)}`}
						onOpen={() => {
							haptics.tap();
							router.push({ pathname: "/artifact/[sessionId]", params: { sessionId: item.session.id, path: item.artifact.path, hostId: sessionHostId(item.session) } });
						}}
					/>
				</View>
			)}
			ListEmptyComponent={<EmptyState icon={{ ios: "doc.text", android: "description" }} title="No artifacts yet" message="Pages, documents and files your workers make show here." />}
		/>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		screen: { flex: 1, backgroundColor: t.bgBase },
		content: { paddingHorizontal: space.lg - space.xs, paddingTop: space.md, paddingBottom: space.xxxl },
		emptyContent: { flexGrow: 1, justifyContent: "center" },
		row: { marginBottom: space.md },
	});
