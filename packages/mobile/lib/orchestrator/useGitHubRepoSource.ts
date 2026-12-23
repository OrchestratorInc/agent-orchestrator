import { useCallback, useEffect, useRef, useState } from "react";
import { collectPages } from "../cloud/client";
import { useCloud } from "../cloud/CloudProvider";
import { CloudError, cloudErrorMessage } from "../cloud/errors";
import { installGitHubApp } from "../cloud/githubInstall";
import { hasActiveInstallation, reachableRepositories } from "../cloud/newProject";
import type { CloudGitHubInstallation, CloudGitHubRepository } from "../cloud/types";

/**
 * The repositories the Orchestrator GitHub App reaches, for an orchestrator to
 * work in: `connect` opens GitHub to install the app, give it more, or
 * authorize again. Read once `enabled`, for the organization the phone works in.
 */
export function useGitHubRepoSource(enabled: boolean) {
	const { status, client, org } = useCloud();
	const orgId = status === "ready" ? org?.id : undefined;
	const [read, setRead] = useState<{ orgId: string; installations: CloudGitHubInstallation[]; repos: CloudGitHubRepository[] }>();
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
		const current = () => mounted.current && id === latest.current;
		setError(undefined);
		try {
			const { installations } = await client.listGitHubInstallations(orgId);
			const repos = hasActiveInstallation(installations) ? reachableRepositories(await collectPages((cursor) => client.listGitHubRepositories(orgId, { cursor }))) : [];
			if (current()) setRead({ orgId, installations, repos });
		} catch (cause) {
			if (!current()) return;
			// This deployment has no GitHub App.
			if (cause instanceof CloudError && cause.status === 404) setRead({ orgId, installations: [], repos: [] });
			else setError(cloudErrorMessage(cause));
		}
	}, [client, orgId]);
	const loaded = read && read.orgId === orgId ? read : undefined;
	useEffect(() => { if (enabled) void load(); }, [enabled, load]);

	const connect = async () => {
		if (!orgId || connecting) return;
		setConnecting(true);
		setError(undefined);
		try {
			await installGitHubApp(client, orgId, loaded?.installations ?? [], () => mounted.current);
			if (mounted.current) await load();
		} catch (cause) {
			if (mounted.current) setError(cloudErrorMessage(cause));
		} finally {
			if (mounted.current) setConnecting(false);
		}
	};
	const active = loaded?.installations.filter((item) => item.status === "active") ?? [];
	return {
		signedIn: Boolean(orgId),
		loading: enabled && Boolean(orgId) && !loaded && !error,
		repos: loaded?.repos ?? [],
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
