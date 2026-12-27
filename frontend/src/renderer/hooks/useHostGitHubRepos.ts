import { useQuery } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { clientForSessionHost } from "../lib/host-clients";
import { repositoryOwner } from "../lib/cloud-folder-upload";
import type { CloudRepoChoice } from "../components/bots/CloudRepoSources";

export type HostGitHubAccount = components["schemas"]["ImporterGitHubAccountRepos"];

/** The repositories of every GitHub account gh is signed in to on that machine (this one, or a host's), to clone one there. */
export function useHostGitHubRepos(hostId: string | undefined, enabled: boolean) {
	return useQuery({
		queryKey: ["github-account-repos", hostId ?? "local"] as const,
		queryFn: async ({ signal }) => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/imports/github-repos", { signal });
			if (error) throw error;
			return data.accounts ?? [];
		},
		enabled,
		staleTime: 60_000,
		retry: false,
	});
}

/** Every account's repositories as one list for a repo picker, each once, by its clone URL. */
export function hostGitHubRepoChoices(accounts: readonly HostGitHubAccount[]): CloudRepoChoice[] {
	const seen = new Set<string>();
	return accounts.flatMap((account) => (account.repos ?? []).flatMap((repo) => {
		const key = repo.fullName.toLowerCase();
		if (seen.has(key)) return [];
		seen.add(key);
		return [{ url: repo.cloneUrl, fullName: repo.fullName, owner: repositoryOwner(repo.fullName), isPrivate: repo.private }];
	}));
}
