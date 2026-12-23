import { useCallback, useEffect, useState } from "react";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { addProjectRepo, listProjectRepos, removeProjectRepo, type ProjectInfo, type ProjectRepo } from "../api";
import type { ServerConfig } from "../config";
import { userFacingError } from "../connectionError";
import { haptics } from "../haptics";
import { Feather } from "../icons";
import { listDirectories, type DirectoryEntry } from "../localProject/api";
import { Spinner } from "../Spinner";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { iconSize, radius, space, type } from "../tokens";
import { repoCandidates } from "./objectives";

/** The repos an orchestrator's agents work in: add one of the machine's folders, or remove one that was added. */
export function OrchestratorRepos({ config, projectId, projects }: {
	config: ServerConfig;
	projectId: string;
	/** The machine's projects, whose folders are offered first. */
	projects: readonly ProjectInfo[];
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const [repos, setRepos] = useState<ProjectRepo[]>();
	const [adding, setAdding] = useState(false);
	const [homeFolders, setHomeFolders] = useState<DirectoryEntry[]>();
	const [foldersError, setFoldersError] = useState<string>();
	const [saving, setSaving] = useState<string>();
	const [error, setError] = useState<string>();
	const read = useCallback(() => listProjectRepos(config, projectId).then(setRepos), [config, projectId]);
	useEffect(() => { read().catch((cause) => setError(userFacingError(cause))); }, [read]);
	useEffect(() => {
		if (!adding || homeFolders) return;
		let cancelled = false;
		setFoldersError(undefined);
		listDirectories(config)
			.then((listing) => { if (!cancelled) setHomeFolders(listing.entries); })
			.catch((cause) => { if (!cancelled) setFoldersError(userFacingError(cause)); });
		return () => { cancelled = true; };
	}, [adding, config, homeFolders]);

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
	const remove = (repo: ProjectRepo) => Alert.alert(`Remove ${repo.name}?`, undefined, [
		{ text: "Cancel", style: "cancel" },
		{ text: "Remove", style: "destructive", onPress: () => void change(repo.name, () => removeProjectRepo(config, projectId, repo.name)) },
	]);
	const taken = new Set((repos ?? []).map((repo) => repo.path?.replace(/\/+$/, "")));
	// A failed read still offers the projects' folders; opening the picker again reads the rest.
	const folders = homeFolders || foldersError ? repoCandidates(projects, homeFolders ?? []).filter((folder) => !taken.has(folder.path.replace(/\/+$/, ""))) : undefined;
	return (
		<>
			<Text style={styles.section}>Repos</Text>
			{repos?.map((repo) => (
				<View key={repo.name} style={styles.row}>
					<View style={styles.text}>
						<Text style={styles.name} numberOfLines={1}>{repo.name}</Text>
						{repo.path ? <Text style={styles.path} numberOfLines={1}>{repo.path}</Text> : null}
					</View>
					{repo.fixed ? null : saving === repo.name ? <Spinner accessibilityLabel={`Removing ${repo.name}`} /> : (
						<Pressable testID={`details-repo-remove-${repo.name}`} accessibilityRole="button" accessibilityLabel={`Remove ${repo.name}`} disabled={Boolean(saving)} hitSlop={space.md} onPress={() => remove(repo)}>
							<Feather name="x" size={iconSize.sm} color={t.textTertiary} />
						</Pressable>
					)}
				</View>
			))}
			{repos ? (
				<Pressable testID="details-repo-add" accessibilityRole="button" accessibilityState={{ expanded: adding }} onPress={() => setAdding((open) => !open)} style={({ pressed }) => [styles.row, pressed && styles.pressed]}>
					<Feather name={adding ? "x" : "plus"} size={iconSize.sm} color={t.textSecondary} />
					<Text style={styles.add}>Add repo</Text>
				</Pressable>
			) : null}
			{adding && !folders ? <View style={styles.loading}><Spinner accessibilityLabel="Loading folders" /></View> : null}
			{adding && homeFolders && folders?.length === 0 ? <Text style={styles.empty}>No other repos found on this machine</Text> : null}
			{adding ? folders?.map((folder) => (
				<Pressable key={folder.path} testID={`details-repo-pick-${folder.name}`} accessibilityRole="button" accessibilityLabel={`Add ${folder.name}`} disabled={Boolean(saving)} onPress={() => void change(folder.path, () => addProjectRepo(config, projectId, folder.path))} style={({ pressed }) => [styles.row, styles.option, pressed && styles.pressed]}>
					<View style={styles.text}>
						<Text style={styles.name} numberOfLines={1}>{folder.name}</Text>
						<Text style={styles.path} numberOfLines={1}>{folder.path}</Text>
					</View>
					{saving === folder.path ? <Spinner accessibilityLabel={`Adding ${folder.name}`} /> : null}
				</Pressable>
			)) : null}
			{adding && foldersError ? <Text accessibilityRole="alert" style={styles.error}>{foldersError}</Text> : null}
			{error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
		</>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		section: { fontFamily: "DMSans_600SemiBold", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, marginTop: space.sm },
		row: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 48, paddingHorizontal: space.md, paddingVertical: space.xs, borderRadius: radius.md, backgroundColor: t.bgSurface },
		option: { marginLeft: space.lg },
		pressed: { backgroundColor: t.bgElevated },
		text: { flex: 1, minWidth: 0 },
		name: { fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		path: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		add: { fontFamily: "DMSans_500Medium", color: t.textSecondary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		loading: { paddingVertical: space.sm, alignItems: "center" },
		empty: { fontFamily: "DMSans_400Regular", color: t.textFaint, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
		error: { fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	});
