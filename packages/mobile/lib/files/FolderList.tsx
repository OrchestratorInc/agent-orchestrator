import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { FlatList, RefreshControl, StyleSheet, Text, View } from "react-native";
import { userFacingError } from "../connectionError";
import { refreshControlColors } from "../refreshControlColors";
import { Spinner } from "../Spinner";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { space, type } from "../tokens";
import { Button, EmptyState } from "../ui";
import type { WorkspaceSearchResult, WorkspaceTreeEntry } from "./api";
import type { FilesBackend } from "./backend";
import type { FileRowAction } from "./FileRowMenu.types";
import { FileRowDivider, FolderRow, PathRow } from "./rows";

type Tree = { path: string; entries: WorkspaceTreeEntry[]; truncated: boolean };

/** Folders first, then files, each alphabetical: how a file manager lists a folder. */
function sortEntries(entries: readonly WorkspaceTreeEntry[]): WorkspaceTreeEntry[] {
	return [...entries].sort((a, b) => a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1);
}

/** One folder of the worktree, read when the page opens and again on a pull. */
export function useFolderTree(backend: FilesBackend | null, sessionId: string, dir: string) {
	const [tree, setTree] = useState<Tree | null>(null);
	const [loading, setLoading] = useState(true);
	const [refreshing, setRefreshing] = useState(false);
	const [error, setError] = useState<string>();
	const request = useRef(0);
	// Another backend (Cloud chose another organization), session or folder
	// starts empty: a failed read there shows its error, never the last
	// folder's entries. A refresh of the same folder keeps them.
	const scope = `${backend?.key ?? ""}|${sessionId}|${dir}`;
	const shownScope = useRef(scope);
	useEffect(() => {
		if (shownScope.current === scope) return;
		shownScope.current = scope;
		setTree(null);
		setError(undefined);
	}, [scope]);

	// The read in flight, cancelled by the next one and when the page closes, so
	// one still waiting for the connection is never sent for a page that has gone.
	const inFlight = useRef<AbortController | null>(null);
	useEffect(() => () => inFlight.current?.abort(), []);
	const load = useCallback(async (quiet: boolean) => {
		if (!backend) return;
		const ticket = ++request.current;
		inFlight.current?.abort();
		const controller = new AbortController();
		inFlight.current = controller;
		if (quiet) setRefreshing(true);
		else setLoading(true);
		setError(undefined);
		try {
			const next = await backend.tree(sessionId, dir, controller.signal);
			if (ticket === request.current) setTree({ ...next, entries: sortEntries(next.entries) });
		} catch (cause) {
			if (ticket === request.current) setError(userFacingError(cause, "Couldn't read this folder."));
		} finally {
			if (ticket === request.current) {
				setLoading(false);
				setRefreshing(false);
			}
		}
	}, [backend, dir, sessionId]);

	useEffect(() => { void load(false); }, [load]);

	return { tree, loading, refreshing, error, reload: load };
}

/** Paths across the whole worktree that match `query`, a beat after the typing stops. */
export function useWorkspaceSearch(backend: FilesBackend | null, sessionId: string, query: string) {
	const [results, setResults] = useState<WorkspaceSearchResult[] | null>(null);
	const [searching, setSearching] = useState(false);
	const trimmed = query.trim();

	useEffect(() => {
		if (!backend || !trimmed) { setResults(null); setSearching(false); return; }
		setSearching(true);
		const controller = new AbortController();
		const timer = setTimeout(() => {
			backend.search(sessionId, trimmed, controller.signal)
				.then((found) => { if (!controller.signal.aborted) setResults(found.results); })
				.catch(() => { if (!controller.signal.aborted) setResults([]); })
				.finally(() => { if (!controller.signal.aborted) setSearching(false); });
		}, 250);
		// A new query or a closed page cancels the search, even one still waiting for the connection.
		return () => { controller.abort(); clearTimeout(timer); };
	}, [backend, sessionId, trimmed]);

	return { active: Boolean(trimmed), query: trimmed, results, searching };
}

type ListProps = {
	/** Drawn above the rows: the Files page's view picker. */
	header?: ReactElement | null;
	/** Room under the last row for whatever floats over the list. */
	bottomInset: number;
	onOpenFile: (path: string, changed: boolean) => void;
	onAction: (action: FileRowAction, path: string) => void;
};

const EMPTY_ENTRIES: WorkspaceTreeEntry[] = [];
const EMPTY_RESULTS: WorkspaceSearchResult[] = [];
const pathKeyExtractor = (item: { path: string }) => item.path;

/** A folder's entries, one page per folder. */
export const FolderList = memo(function FolderList({ backend, sessionId, dir, header, bottomInset, onOpenFile, onOpenFolder, onAction }: ListProps & {
	backend: FilesBackend | null;
	sessionId: string;
	dir: string;
	onOpenFolder: (path: string) => void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const { tree, loading, refreshing, error, reload } = useFolderTree(backend, sessionId, dir);
	const contentContainerStyle = useMemo(() => ({ flexGrow: 1, paddingBottom: bottomInset }), [bottomInset]);
	const handleRefresh = useCallback(() => { void reload(true); }, [reload]);
	const handleRetry = useCallback(() => { void reload(false); }, [reload]);
	const renderFolderItem = useCallback(({ item }: { item: WorkspaceTreeEntry }) => item.type === "dir" ? (
		<FolderRow path={item.path} name={item.name} hasChanges={item.hasChanges} onPress={onOpenFolder} />
	) : (
		<PathRow path={item.path} name={item.name} status={item.status} onPress={onOpenFile} onAction={onAction} />
	), [onAction, onOpenFile, onOpenFolder]);
	return (
		<FlatList
			data={loading ? EMPTY_ENTRIES : tree?.entries ?? EMPTY_ENTRIES}
			keyExtractor={pathKeyExtractor}
			keyboardShouldPersistTaps="handled"
			ListHeaderComponent={header ?? undefined}
			contentInsetAdjustmentBehavior="automatic"
			contentContainerStyle={contentContainerStyle}
			refreshControl={<RefreshControl refreshing={refreshing} onRefresh={handleRefresh} {...refreshControlColors(t)} />}
			ItemSeparatorComponent={FileRowDivider}
			renderItem={renderFolderItem}
			ListFooterComponent={tree?.truncated ? <Text style={styles.footNote}>This folder has more entries than the daemon lists. Search for a file to reach the rest.</Text> : undefined}
			ListEmptyComponent={loading ? (
				<View style={styles.loading}><Spinner size="large" accessibilityLabel="Reading this folder" /></View>
			) : error ? (
				<EmptyState icon="alert-triangle" title="Couldn't read this folder" message={error} action={<Button title="Try again" icon="refresh-cw" onPress={handleRetry} />} />
			) : (
				<EmptyState icon="folder" title="Empty folder" />
			)}
		/>
	);
});

/** Search results: files from anywhere in the worktree, each with its folder. */
export const SearchResults = memo(function SearchResults({ query, results, searching, header, bottomInset, onOpenFile, onAction }: ListProps & {
	query: string;
	results: WorkspaceSearchResult[] | null;
	searching: boolean;
}) {
	const styles = useThemedStyles(makeStyles);
	const contentContainerStyle = useMemo(() => ({ flexGrow: 1, paddingBottom: bottomInset }), [bottomInset]);
	const renderSearchItem = useCallback(({ item }: { item: WorkspaceSearchResult }) => (
		<PathRow path={item.path} status={item.status} onPress={onOpenFile} onAction={onAction} />
	), [onAction, onOpenFile]);
	return (
		<FlatList
			data={results ?? EMPTY_RESULTS}
			keyExtractor={pathKeyExtractor}
			keyboardShouldPersistTaps="handled"
			keyboardDismissMode="on-drag"
			ListHeaderComponent={header ?? undefined}
			contentInsetAdjustmentBehavior="automatic"
			contentContainerStyle={contentContainerStyle}
			ItemSeparatorComponent={FileRowDivider}
			renderItem={renderSearchItem}
			ListEmptyComponent={searching || !results ? (
				<View style={styles.loading}><Spinner size="large" accessibilityLabel="Searching" /></View>
			) : (
				<EmptyState icon="search" title="No matching files" message={`Nothing in this worktree matches “${query}”.`} />
			)}
		/>
	);
});

const makeStyles = (t: Theme) => StyleSheet.create({
	loading: { paddingVertical: space.huge, alignItems: "center" },
	footNote: { ...type.footnote, color: t.textTertiary, padding: space.lg },
});
