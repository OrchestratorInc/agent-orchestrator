import { useCallback, useEffect, useRef, useState } from "react";
import { collectPages } from "../cloud/client";
import { useCloud } from "../cloud/CloudProvider";
import { CloudError, cloudErrorMessage } from "../cloud/errors";
import { installGitHubApp } from "../cloud/githubInstall";
import { reachableRepositories } from "../cloud/newProject";
import type { CloudGitHubInstallation, CloudGitHubRepository } from "../cloud/types";

type RepoRead = { orgId: string; installations?: CloudGitHubInstallation[]; repos: CloudGitHubRepository[]; reposRead: boolean };

/**
 * The repositories the Orchestrator GitHub App reaches, for an orchestrator to
 * work in: `connect` opens GitHub to install the app, give it more, or
 * authorize again. Read once `enabled`, for the organization the phone works in.
 */
export function useGitHubRepoSource(enabled: boolean) {
	const { status, client, org } = useCloud();
	const orgId = status === "ready" ? org?.id : undefined;
	const [read, setRead] = useState<RepoRead>();
	const [error, setError] = useState<string>();
	const [connecting, setConnecting] = useState(false);
	const latest = useRef(0);
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => { mounted.current = false; };
	}, []);

	const load = useCallback(async () => {
		if (!orgId) return;
		const id = ++latest.current;
		const put = (change: Partial<Omit<RepoRead, "orgId">>) => {
			if (!mounted.current || id !== latest.current) return;
			setRead((now) => {
				const before = now?.orgId === orgId ? now : { orgId, repos: [], reposRead: false };
				// Read again, the whole list it already shows stays until the new one is whole.
				return before.reposRead && change.repos && !change.reposRead ? before : { ...before, ...change };
			});
		};
		setError(undefined);
		// Cloud asks GitHub about each account before it answers the first, so the repos it already knows don't wait for it.
		const readInstallations = async () => {
			const { installations } = await client.listGitHubInstallations(orgId);
			put({ installations });
		};
		const readRepos = async () => {
			const repos: CloudGitHubRepository[] = [];
			await collectPages(async (cursor) => {
				const page = await client.listGitHubRepositories(orgId, { cursor });
				repos.push(...reachableRepositories(page.items));
				if (page.page?.hasMore) put({ repos: [...repos] });
				return page;
			});
			put({ repos, reposRead: true });
		};
		try {
			await Promise.all([readInstallations(), readRepos()]);
		} catch (cause) {
			// This deployment has no GitHub App.
			if (cause instanceof CloudError && cause.status === 404) put({ installations: [], repos: [], reposRead: true });
			else if (mounted.current && id === latest.current) setError(cloudErrorMessage(cause));
		}
	}, [client, orgId]);
	const loaded = read && read.orgId === orgId ? read : undefined;
	useEffect(() => { if (enabled) void load(); }, [enabled, load]);

	const shownOrg = useRef(orgId);
	useEffect(() => { shownOrg.current = orgId; }, [orgId]);
	const connect = async () => {
		if (!orgId || connecting) return;
		const here = () => mounted.current && shownOrg.current === orgId;
		setConnecting(true);
		setError(undefined);
		try {
			await installGitHubApp(client, orgId, loaded?.installations ?? [], here);
			if (here()) await load();
		} catch (cause) {
			if (here()) setError(cloudErrorMessage(cause));
		} finally {
			if (mounted.current) setConnecting(false);
		}
	};
	const active = loaded?.installations?.filter((item) => item.status === "active") ?? [];
	const repos = loaded && (!loaded.installations || active.length) ? loaded.repos : [];
	const pending = enabled && Boolean(orgId) && !(loaded?.installations && loaded.reposRead) && !error;
	return {
		signedIn: Boolean(orgId),
		/** The accounts or some repositories are still being read; those already read show meanwhile. */
		pending,
		loading: pending && !repos.length,
		repos,
		connected: active.length > 0,
		/** The accounts whose GitHub authorization ended, so their repositories are missing. */
		awaiting: active.filter((item) => item.userAuthorizationRequired).map((item) => item.accountLogin),
		error,
		retry: () => void load(),
		connecting,
		connect: () => void connect(),
	};
}

export type GitHubRepoSource = ReturnType<typeof useGitHubRepoSource>;
