import { memo, useCallback, useEffect, useRef, useState } from "react";
import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { LoadingState } from "./LoadingState";
import { AgentLogo } from "./AgentLogo";
import { artifactTitle } from "./artifacts";
import { formatVersionTime, restoredNote, versionAuthor, type ArtifactVersionSummary } from "./artifactVersions";
import { userFacingError } from "./connectionError";
import { retryDetail } from "./retryDetail";
import { haptics } from "./haptics";
import { AppSymbol } from "./AppSymbol";
import { Feather } from "./icons";
import { useAppSelector } from "./store";
import { useArtifactsBackend } from "./useArtifactsBackend";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { font, iconSize, space, type } from "./tokens";
import { Button, SheetHeader } from "./ui";

const AVATAR = 24;

/**
 * Every kept version of one artifact file, newest first, the first marked
 * Current: the phone's counterpart of the desktop viewer's History menu.
 * As there, the kept list shows at once while any edit the daemon has not
 * picked up yet is recorded behind it, then the list is replaced (Orchestrator
 * Cloud keeps its versions by itself, so its list is read once).
 * `onSelect` gets null for the current version, which is the live file.
 */
/** `published` is the version a share link serves, tagged where it is known (opened from Share). */
export function ArtifactHistorySheet({ sessionId, path, name, published, onSelect }: { sessionId: string; path: string; name: string; published?: number; onSelect(version: number | null, picked: number): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const fallbackHarness = useAppSelector((state) => state.sessions.find((session) => session.id === sessionId)?.harness);
	const { backend, unavailable } = useArtifactsBackend(sessionId);
	const [versions, setVersions] = useState<ArtifactVersionSummary[]>();
	const [error, setError] = useState<string>();
	const [attempt, setAttempt] = useState(0);
	const now = useRef(new Date()).current;

	useEffect(() => {
		if (!backend) return;
		const controller = new AbortController();
		const { signal } = controller;
		let synced = false;
		setError(undefined);
		const failed = (cause: unknown) => { if (!signal.aborted) setError(userFacingError(cause, "Couldn't load the version history.")); };
		const sync = backend.syncVersions;
		backend.versions(sessionId, path, signal)
			.then((listed) => { if (!signal.aborted && !synced) setVersions(listed); })
			.catch(sync ? () => {} : failed);
		if (sync) {
			sync(sessionId, path, signal)
				.then((latest) => { if (!signal.aborted) { synced = true; setVersions(latest); } })
				.catch(failed);
		}
		return () => controller.abort();
	}, [attempt, backend, path, sessionId]);

	const retry = useCallback(() => {
		if (!backend) return;
		setVersions(undefined);
		setAttempt((n) => n + 1);
	}, [backend]);
	const problem = backend ? error : unavailable || error;
	const detail = retryDetail("Couldn't load version history", problem, "Try again");
	const current = versions?.[0]?.version;
	const shownName = name ? artifactTitle(name) : name;
	const subtitle = versions?.length ? `${shownName} · ${versions.length} ${versions.length === 1 ? "version" : "versions"}` : shownName;

	const renderVersionItem = useCallback(({ item, index }: { item: ArtifactVersionSummary; index: number }) => (
		<ArtifactVersionRow
			item={item}
			index={index}
			isCurrent={item.version === current}
			isPublished={item.version === published}
			versions={versions ?? EMPTY_VERSIONS}
			now={now}
			fallbackHarness={fallbackHarness}
			onSelect={onSelect}
		/>
	), [current, fallbackHarness, now, onSelect, published, versions]);

	return (
		<FlatList
			style={styles.list}
			contentContainerStyle={styles.content}
			data={versions ?? EMPTY_VERSIONS}
			keyExtractor={versionKeyExtractor}
			// Keeps an Android drag with the list rather than the sheet's own pan.
			nestedScrollEnabled
			ListHeaderComponent={<View style={styles.header}><SheetHeader title="Version history" subtitle={subtitle} /></View>}
			ListEmptyComponent={
				<View style={styles.state}>
					{!versions && !problem ? (
						<LoadingState label="Loading version history" />
					) : (
						<>
							<AppSymbol name="history" size={iconSize.xl} color={t.textSecondary} />
							<Text accessibilityRole={problem ? "alert" : "header"} style={styles.stateTitle}>
								{problem ? "Couldn't load version history" : "No earlier versions yet."}
							</Text>
							{detail ? <Text style={styles.stateText}>{detail}</Text> : null}
							{problem && backend ? <Button title="Try again" icon="refresh-cw" variant="secondary" onPress={retry} /> : null}
							{problem && !backend && !unavailable ? <Text style={styles.stateText}>History will reload when you reconnect.</Text> : null}
						</>
					)}
				</View>
			}
			renderItem={renderVersionItem}
		/>
	);
}

const EMPTY_VERSIONS: ArtifactVersionSummary[] = [];
const versionKeyExtractor = (version: ArtifactVersionSummary) => String(version.version);

const ArtifactVersionRow = memo(function ArtifactVersionRow({
	item,
	index,
	isCurrent,
	isPublished,
	versions,
	now,
	fallbackHarness,
	onSelect,
}: {
	item: ArtifactVersionSummary;
	index: number;
	isCurrent: boolean;
	isPublished: boolean;
	versions: readonly ArtifactVersionSummary[];
	now: Date;
	fallbackHarness?: string | null;
	onSelect(version: number | null, picked: number): void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const label = formatVersionTime(item.createdAt, now);
	const note = restoredNote(item, versions, now);
	const author = versionAuthor(item, fallbackHarness);
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={`${label}${isCurrent ? ", current" : ""}${isPublished ? ", published" : ""}${note ? `, ${note}` : ""}, ${author.kind === "user" ? "saved by you" : "written by the agent"}`}
			onPress={() => { haptics.select(); onSelect(isCurrent ? null : item.version, item.version); }}
			style={({ pressed }) => [styles.row, index > 0 && styles.rowDivider, pressed && styles.pressed]}
		>
			<View style={styles.rowText}>
				<View style={styles.titleLine}>
					<Text style={styles.time}>{label || `Version ${item.version}`}</Text>
					{isCurrent ? <Text style={styles.current}>Current</Text> : null}
					{isPublished ? <Text style={styles.published}>Published</Text> : null}
				</View>
				{note ? <Text numberOfLines={1} style={styles.note}>{note}</Text> : null}
			</View>
			{author.kind === "user" ? (
				<View style={styles.userAvatar}><Feather name="user" size={iconSize.xs} color={t.textSecondary} /></View>
			) : (
				<AgentLogo harness={author.harness} size={AVATAR} />
			)}
			<AppSymbol name="chevronForward" size={iconSize.sm} color={t.textFaint} weight="semibold" />
		</Pressable>
	);
});

const makeStyles = (t: Theme) => StyleSheet.create({
	list: { flex: 1, backgroundColor: t.bgSurface },
	content: { paddingHorizontal: space.xl, paddingTop: space.xl, paddingBottom: space.xxxl },
	header: { marginBottom: space.md },
	state: { alignItems: "center", gap: space.sm, paddingVertical: space.xxxl },
	stateTitle: { ...type.body, fontFamily: font.semibold, fontWeight: "600", color: t.textPrimary, textAlign: "center" },
	stateText: { ...type.subheadline, color: t.textSecondary, textAlign: "center" },
	row: { minHeight: 56, flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.sm },
	rowDivider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: t.borderSubtle },
	pressed: { opacity: 0.58 },
	rowText: { flex: 1, gap: space.hair },
	titleLine: { flexDirection: "row", alignItems: "baseline", gap: space.sm },
	time: { fontFamily: font.medium, color: t.textPrimary, fontSize: type.subheadline.fontSize, fontWeight: "500", fontVariant: ["tabular-nums"] },
	current: { fontFamily: font.medium, color: t.accent, fontSize: type.caption2.fontSize, fontWeight: "500" },
	published: { fontFamily: font.medium, color: t.green, fontSize: type.caption2.fontSize, fontWeight: "500" },
	note: { fontFamily: font.regular, color: t.textTertiary, fontSize: type.caption2.fontSize, lineHeight: type.caption2.lineHeight },
	userAvatar: { width: AVATAR, height: AVATAR, borderRadius: AVATAR / 2, alignItems: "center", justifyContent: "center", backgroundColor: t.bgSubtle },
});
