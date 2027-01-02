// What the repo lists of a new or existing orchestrator offer and say. Pure.
import type { CloudGitHubRepository } from "../cloud/types";
import { isValidRemoteUrl } from "../localProject/importRules";
import { baseName, repositoryNameFromUrl } from "../localProject/newLocalProject";
import { parentFolder } from "../localProject/recentFolders";
import { cloneUrlFor } from "../localProject/useGitHubRepositories";

/** A GitHub repository, or a link to one, picked to be worked in. `id` is GitHub's, for Cloud; a link has none. */
export type GitHubPick = { key: string; name: string; detail: string; cloneUrl: string; id?: string };

export function gitHubPick(repo: Pick<CloudGitHubRepository, "githubRepositoryId" | "fullName" | "name" | "htmlUrl">): GitHubPick {
	return { key: repo.fullName.toLowerCase(), id: repo.githubRepositoryId, name: repo.name, detail: repo.fullName, cloneUrl: cloneUrlFor(repo) };
}

const ON_GITHUB = /^(?:[a-z+]+:\/\/)?(?:[^@/\s]*@)?(?:www\.)?github\.com(?::\d+\/|[/:])\/*([^/\s]+\/[^/\s]+?)(?:\.git)?\/*$/i;

/** The repository a pasted link names; undefined for anything else. */
export function linkPick(text: string): GitHubPick | undefined {
	const url = text.trim();
	if (!isValidRemoteUrl(url)) return undefined;
	const name = repositoryNameFromUrl(url);
	if (!name) return undefined;
	const onGitHub = ON_GITHUB.exec(url)?.[1];
	return { key: onGitHub?.toLowerCase() ?? url, name, detail: onGitHub ?? url.replace(/^[a-z+]+:\/\/(?:[^@/]*@)?/i, ""), cloneUrl: url };
}

/** Why Cloud can't hold this repo beside the others: each is checked out in a folder of its name. */
export function cloudRepoProblem(pick: Pick<GitHubPick, "key" | "name">, others: readonly Pick<GitHubPick, "key" | "name">[]): string | undefined {
	const folder = pick.name.toLowerCase();
	if (folder.startsWith(".") || folder === "repository") return `Cloud can't hold a repo named ${pick.name}`;
	return others.some((other) => other.key !== pick.key && other.name.toLowerCase() === folder) ? `Cloud can hold only one repo named ${pick.name}` : undefined;
}

const SHOWN = 8;
const FOUND = 20;

/** The first few repositories, or those a search finds. */
export function shownRepositories(repos: readonly CloudGitHubRepository[], query: string): CloudGitHubRepository[] {
	const needle = query.trim().toLowerCase();
	if (!needle) return repos.slice(0, SHOWN);
	return repos.filter((repo) => repo.fullName.toLowerCase().includes(needle)).slice(0, FOUND);
}

/** The folder each same-named repo sits in, so two called "api" can be told apart; names that are unique need nothing. */
export function folderHints(folders: readonly { name: string; path: string }[]): ReadonlyMap<string, string> {
	const byName = new Map<string, string[]>();
	for (const { name, path } of folders) byName.set(name.toLowerCase(), [...(byName.get(name.toLowerCase()) ?? []), path]);
	const hints = new Map<string, string>();
	for (const paths of byName.values()) if (paths.length > 1) for (const path of paths) hints.set(path, `in ${baseName(parentFolder(path))}`);
	return hints;
}
