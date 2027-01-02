// The rows a new or existing orchestrator's repos are picked from: a machine's
// folders by name, and GitHub's repositories, searched or pasted as a link.
import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { Feather } from "../icons";
import { retryDetail } from "../retryDetail";
import { LoadingState } from "../LoadingState";
import { Spinner } from "../Spinner";
import { textSelectionColors } from "../textSelection";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { iconSize, radius, space, touchTarget, type } from "../tokens";
import { Button } from "../ui";
import { cloudRepoProblem, gitHubPick, linkPick, shownRepositories, type GitHubPick } from "./repoChoices";
import { baseName } from "../localProject/newLocalProject";
import type { GitHubRepoSource } from "./useGitHubRepoSource";

/** Past this many a list gets a search field. */
export const LONG_REPO_LIST = 8;

export function RepoRow({ name, detail, checked, busy = false, disabled = false, onPress, testID, accessibilityLabel }: {
	name: string;
	detail?: string;
	/** Ticked or not; a row without it adds its repo at once. */
	checked?: boolean;
	busy?: boolean;
	disabled?: boolean;
	onPress(): void;
	testID?: string;
	accessibilityLabel?: string;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const label = accessibilityLabel ?? (detail ? `${name}, ${detail}` : name);
	return (
		<Pressable
			testID={testID}
			accessibilityRole={checked === undefined ? "button" : "checkbox"}
			accessibilityState={{ checked, disabled: disabled || busy, busy }}
			accessibilityLabel={label}
			disabled={disabled || busy}
			onPress={onPress}
			style={({ pressed }) => [styles.row, (checked || pressed) && styles.rowOn, disabled && styles.dim]}
		>
			<View style={styles.text}>
				<Text style={styles.name} numberOfLines={1}>{name}</Text>
				{detail ? <Text style={styles.detail} numberOfLines={1}>{detail}</Text> : null}
			</View>
			{busy ? <Spinner accessibilityLabel={`Adding ${name}`} /> : checked === undefined ? null : (
				<View style={[styles.check, checked && styles.checkOn]}>{checked ? <Feather name="check" size={iconSize.xs} color={t.bgBase} /> : null}</View>
			)}
		</Pressable>
	);
}

/** An action above a list of repos. */
export function RepoAction({ icon, label, expanded, disabled, onPress, testID }: { icon: "git-branch" | "plus" | "x"; label: string; expanded?: boolean; disabled?: boolean; onPress(): void; testID?: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	return (
		<Pressable testID={testID} accessibilityRole="button" accessibilityState={{ expanded, disabled }} disabled={disabled} onPress={onPress} style={({ pressed }) => [styles.row, styles.action, pressed && styles.rowOn, disabled && styles.dim]}>
			<Feather name={icon} size={iconSize.sm} color={t.textSecondary} />
			<Text style={styles.actionLabel}>{label}</Text>
		</Pressable>
	);
}

export function RepoSearchField({ value, onChange, placeholder, testID }: { value: string; onChange(text: string): void; placeholder: string; testID?: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={styles.field}>
			<Feather name="search" size={iconSize.sm} color={t.textTertiary} />
			<TextInput
				testID={testID}
				accessibilityLabel={placeholder}
				value={value}
				onChangeText={onChange}
				placeholder={placeholder}
				placeholderTextColor={t.textFaint}
				autoCapitalize="none"
				autoCorrect={false}
				spellCheck={false}
				clearButtonMode="while-editing"
				returnKeyType="done"
				{...textSelectionColors(t)}
				style={styles.input}
			/>
		</View>
	);
}

/** GitHub's repositories to pick from, with those already picked kept in view when the list closes or a search leaves them out. */
export function GitHubRepos({ source, cloud, open, picks, taken, busyKey, disabled = false, onToggle }: {
	source: GitHubRepoSource;
	/** Only what the GitHub App reaches; a machine also clones a pasted link. */
	cloud: boolean;
	open: boolean;
	/** The ticked ones; undefined where a tap adds at once. */
	picks?: readonly GitHubPick[];
	/** Keys of those already in the project, left out. */
	taken?: ReadonlySet<string>;
	busyKey?: string;
	disabled?: boolean;
	onToggle(pick: GitHubPick): void;
}) {
	const styles = useThemedStyles(makeStyles);
	const [query, setQuery] = useState("");
	const link = linkPick(query);
	const held = picks ?? [...(taken ?? [])].map((key) => ({ key, name: baseName(key) }));
	const problem = (pick: GitHubPick) => (cloud ? cloudRepoProblem(pick, held) : undefined);
	const repos = source.repos.filter((repo) => !taken?.has(repo.fullName.toLowerCase()));
	const found = open ? shownRepositories(repos, link?.detail ?? query).map(gitHubPick) : [];
	const rows = open && !cloud && link && !found.some((pick) => pick.key === link.key) ? [link, ...found] : found;
	const rest = (picks ?? []).filter((pick) => !rows.some((row) => row.key === pick.key));
	const row = (pick: GitHubPick) => (
		<RepoRow
			key={pick.key}
			testID={`github-repo-${pick.detail}`}
			name={pick.name}
			detail={pick.detail}
			checked={picks ? picks.some((item) => item.key === pick.key) : undefined}
			busy={busyKey === pick.key}
			disabled={disabled || Boolean(problem(pick))}
			onPress={() => {
				onToggle(pick);
				if (pick === link) setQuery("");
			}}
		/>
	);
	const connect = source.signedIn && !source.pending && !source.error && (cloud || !source.connected || source.awaiting.length > 0);
	return (
		<>
			{open && (!cloud || repos.length > LONG_REPO_LIST || query) ? <RepoSearchField testID="github-repo-search" value={query} onChange={setQuery} placeholder={cloud ? "Search repos" : source.repos.length ? "Search or paste a link" : "Paste a link"} /> : null}
			{open && source.loading ? <View style={styles.loading}><LoadingState label="Loading GitHub repos" /></View> : null}
			{rows.map(row)}
			{open && query.trim() && !rows.length && !source.pending ? <Text style={styles.note}>{`No repos match “${query.trim()}”`}</Text> : null}
			{open && cloud && source.connected && !source.pending && !repos.length && !source.awaiting.length ? <Text style={styles.note}>No repos to add</Text> : null}
			{[...new Set(rows.flatMap((pick) => problem(pick) ?? []))].map((note) => <Text key={note} style={styles.note}>{note}</Text>)}
			{open && source.error ? (
				<>
					<Text accessibilityRole="alert" style={styles.error}>{retryDetail("Repositories", source.error, "Try again") ?? "Couldn't load repositories"}</Text>
					<Button title="Try again" variant="secondary" onPress={source.retry} />
				</>
			) : null}
			{open && connect ? <Button title={source.awaiting.length ? "Authorize GitHub" : source.connected ? "Connect more repos" : "Connect GitHub"} variant="secondary" loading={source.connecting} disabled={disabled} onPress={source.connect} /> : null}
			{rest.map(row)}
		</>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		row: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 48, paddingHorizontal: space.md, paddingVertical: space.xs, borderRadius: radius.md, backgroundColor: t.bgSurface },
		rowOn: { backgroundColor: t.bgElevated },
		dim: { opacity: 0.45 },
		text: { flex: 1, minWidth: 0 },
		name: { fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		detail: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		check: { width: 22, height: 22, alignItems: "center", justifyContent: "center", borderRadius: radius.pill, borderWidth: 2, borderColor: t.borderStrong },
		checkOn: { backgroundColor: t.textPrimary, borderColor: t.textPrimary },
		action: { gap: space.sm },
		actionLabel: { flex: 1, fontFamily: "DMSans_500Medium", color: t.textSecondary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		field: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: touchTarget, paddingHorizontal: space.md, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderDefault },
		input: { flex: 1, minHeight: touchTarget, paddingVertical: 0, fontFamily: "DMSans_400Regular", color: t.textPrimary, fontSize: type.callout.fontSize },
		loading: { paddingVertical: space.md, alignItems: "center" },
		note: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, paddingHorizontal: space.xs },
		error: { fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	});
