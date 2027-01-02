import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import type { ProjectInfo } from "../api";
import type { ServerConfig } from "../config";
import { userFacingError } from "../connectionError";
import { haptics } from "../haptics";
import { Feather } from "../icons";
import { LoadingState } from "../LoadingState";
import { Spinner } from "../Spinner";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { iconSize, radius, space, type } from "../tokens";
import type { OrchestratorBackend, OrchestratorRepo } from "./backend";
import { cloneOntoMachine } from "./cloneRepo";
import { folderHints, type GitHubPick } from "./repoChoices";
import { GitHubRepos, LONG_REPO_LIST, RepoAction, RepoRow, RepoSearchField } from "./RepoPicker";
import { useGitHubRepoSource } from "./useGitHubRepoSource";
import { useRepoFolders } from "./useRepoFolders";

const folderKey = (path: string) => path.replace(/[\\/]+$/, "");

/** The repos an orchestrator's agents work in: add one from GitHub or its machine, or remove one that was added. */
export function OrchestratorRepos({ backend, config, projectId, projects, readOnly = false }: {
	backend: OrchestratorBackend;
	/** Its machine, whose folders are offered; none for Cloud. */
	config?: ServerConfig;
	projectId: string;
	/** The machine's projects, whose folders are offered first. */
	projects: readonly ProjectInfo[];
	readOnly?: boolean;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const [repos, setRepos] = useState<OrchestratorRepo[]>();
	const [adding, setAdding] = useState(false);
	const [fromGitHub, setFromGitHub] = useState(false);
	const [query, setQuery] = useState("");
	const [saving, setSaving] = useState<string>();
	const [error, setError] = useState<string>();
	const gitHubOpen = adding && (backend.cloud || fromGitHub);
	const source = useGitHubRepoSource(gitHubOpen);
	const { folders, loading, error: foldersError } = useRepoFolders(config, projects, adding);
	const read = useCallback(() => backend.listRepos(projectId).then(setRepos), [backend, projectId]);
	useEffect(() => { read().catch((cause) => setError(userFacingError(cause))); }, [read]);

	const change = async (key: string, work: () => Promise<void>) => {
		setError(undefined);
		setSaving(key);
		try {
			await work();
			await read();
			haptics.success();
		} catch (cause) {
			haptics.error();
			setError(userFacingError(cause));
		} finally {
			setSaving(undefined);
		}
	};
	const remove = (repo: OrchestratorRepo) => Alert.alert(`Remove ${repo.name}?`, undefined, [
		{ text: "Cancel", style: "cancel" },
		{ text: "Remove", style: "destructive", onPress: () => void change(repo.name, () => backend.removeRepo(projectId, repo.name)) },
	]);
	// A clone whose add then failed: trying again only adds it.
	const cloned = useRef(new Map<string, string>());
	const addFromGitHub = (pick: GitHubPick) => void change(pick.key, async () => {
		const added = config ? cloned.current.get(pick.key) ?? await cloneOntoMachine(config, pick.cloneUrl) : pick.id;
		if (!added) return;
		if (config) cloned.current.set(pick.key, added);
		await backend.addRepo(projectId, added);
		cloned.current.delete(pick.key);
	});
	const taken = new Set((repos ?? []).map((repo) => folderKey(repo.source ?? "")));
	const offered = folders.filter((folder) => !taken.has(folderKey(folder.path)));
	const hints = folderHints(offered);
	const needle = query.trim().toLowerCase();
	const shown = offered.filter((folder) => folder.name.toLowerCase().includes(needle));
	const cloudRepos = backend.cloud ? repos?.flatMap((repo) => (repo.detail ? [repo.detail.toLowerCase()] : [])) ?? [] : [];
	return (
		<>
			<Text style={styles.section}>Repos</Text>
			{repos?.map((repo) => (
				<View key={repo.name} style={styles.row}>
					<View style={styles.text}>
						<Text style={styles.name} numberOfLines={1}>{repo.name}</Text>
						{repo.detail ? <Text style={styles.detail} numberOfLines={1}>{repo.detail}</Text> : null}
					</View>
					{repo.fixed || readOnly ? null : saving === repo.name ? <Spinner accessibilityLabel={`Removing ${repo.name}`} /> : (
						<Pressable testID={`details-repo-remove-${repo.name}`} accessibilityRole="button" accessibilityLabel={`Remove ${repo.name}`} disabled={Boolean(saving)} hitSlop={space.md} onPress={() => remove(repo)}>
							<Feather name="x" size={iconSize.sm} color={t.textTertiary} />
						</Pressable>
					)}
				</View>
			))}
			{repos && readOnly && !repos.length ? <Text style={styles.empty}>None yet</Text> : null}
			{repos && !readOnly ? <RepoAction testID="details-repo-add" icon={adding ? "x" : "plus"} label="Add repo" expanded={adding} onPress={() => setAdding((open) => !open)} /> : null}
			{adding ? (
				<View style={styles.adding}>
					{backend.cloud ? null : <RepoAction testID="details-repo-github" icon="git-branch" label="Add from GitHub" expanded={fromGitHub} onPress={() => setFromGitHub((open) => !open)} />}
					<GitHubRepos source={source} cloud={backend.cloud} open={gitHubOpen} taken={new Set(cloudRepos)} busyKey={saving} disabled={Boolean(saving)} onToggle={addFromGitHub} />
					{offered.length > LONG_REPO_LIST || query ? <RepoSearchField testID="details-repo-search" value={query} onChange={setQuery} placeholder="Search this machine" /> : null}
					{shown.map((folder) => (
						<RepoRow
							key={folder.path}
							testID={`details-repo-pick-${folder.name}`}
							accessibilityLabel={`Add ${folder.name}`}
							name={folder.name}
							detail={hints.get(folder.path)}
							busy={saving === folder.path}
							disabled={Boolean(saving)}
							onPress={() => void change(folder.path, () => backend.addRepo(projectId, folder.path))}
						/>
					))}
					{loading ? <View style={styles.loading}><LoadingState label="Loading repos" /></View> : null}
					{config && !loading && !foldersError && offered.length === 0 ? <Text style={styles.empty}>No other repos found on this machine</Text> : null}
					{foldersError ? <Text accessibilityRole="alert" style={styles.error}>{foldersError}</Text> : null}
				</View>
			) : null}
			{error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
		</>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		section: { fontFamily: "DMSans_600SemiBold", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, marginTop: space.sm },
		row: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 48, paddingHorizontal: space.md, paddingVertical: space.xs, borderRadius: radius.md, backgroundColor: t.bgSurface },
		text: { flex: 1, minWidth: 0 },
		name: { fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		detail: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		adding: { gap: space.xs, paddingLeft: space.lg },
		loading: { paddingVertical: space.sm, alignItems: "center" },
		empty: { fontFamily: "DMSans_400Regular", color: t.textFaint, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
		error: { fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	});
