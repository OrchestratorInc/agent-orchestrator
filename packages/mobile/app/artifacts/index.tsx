import { useRouter } from "expo-router";
import { useMemo } from "react";
import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { AppSymbol } from "../../lib/AppSymbol";
import { allArtifacts } from "../../lib/allArtifacts";
import { haptics } from "../../lib/haptics";
import { sessionHostId } from "../../lib/hostedRows";
import { relativeTime } from "../../lib/notificationView";
import { sessionTitle } from "../../lib/sessionStatus";
import { useApp } from "../../lib/store";
import type { Theme } from "../../lib/theme";
import { useTheme, useThemedStyles } from "../../lib/ThemeProvider";
import { iconSize, radius, space, type } from "../../lib/tokens";
import { EmptyState } from "../../lib/ui";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

/**
 * Artifacts, from the board's sidebar: what every worker made, newest first,
 * each opening in the artifact viewer. Named by the file, with the worker
 * that made it and when.
 */
export default function AllArtifactsScreen() {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const router = useRouter();
	const { allSessions } = useApp();
	const entries = useMemo(() => allArtifacts(allSessions), [allSessions]);
	return (
		<FlatList
			data={entries}
			keyExtractor={(entry) => entry.key}
			contentInsetAdjustmentBehavior="automatic"
			style={{ backgroundColor: t.bgBase }}
			contentContainerStyle={styles.page}
			renderItem={({ item }) => (
				<Pressable
					accessibilityRole="button"
					accessibilityLabel={`${item.artifact.name}, from ${sessionTitle(item.session)}`}
					onPress={() => {
						haptics.tap();
						router.push({ pathname: "/artifact/[sessionId]", params: { sessionId: item.session.id, path: item.artifact.path, hostId: sessionHostId(item.session) } });
					}}
					style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
					testID={`artifact-${item.artifact.path}`}
				>
					<View style={styles.icon}>
						<AppSymbol name={item.artifact.kind === "html" ? "globe" : item.artifact.kind === "markdown" ? "fileText" : "file"} size={iconSize.md} color={t.textSecondary} />
					</View>
					<View style={styles.text}>
						<Text style={styles.name} numberOfLines={1}>{item.artifact.name}</Text>
						<Text style={styles.meta} numberOfLines={1}>{`${sessionTitle(item.session)} · ${relativeTime(item.artifact.updatedAt)}`}</Text>
					</View>
					<AppSymbol name="chevronForward" size={iconSize.xs} color={t.textFaint} />
				</Pressable>
			)}
			ListEmptyComponent={<EmptyState icon="file" title="No artifacts yet" message="Pages, documents and files your workers make show here." />}
		/>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		page: { flexGrow: 1, paddingHorizontal: space.sm, paddingVertical: space.sm },
		row: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 60, paddingHorizontal: space.md, borderRadius: radius.lg, borderCurve: "continuous" },
		rowPressed: { backgroundColor: t.bgSubtle },
		icon: { width: 36, height: 36, borderRadius: radius.md, borderCurve: "continuous", alignItems: "center", justifyContent: "center", backgroundColor: t.bgElevated },
		text: { flex: 1, minWidth: 0, gap: 1 },
		name: { ...type.body, fontFamily: "DMSans_500Medium", color: t.textPrimary },
		meta: { ...type.footnote, color: t.textTertiary },
	});
