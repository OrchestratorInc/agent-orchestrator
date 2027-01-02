import { type UseQueryResult, useQueries } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import { clientForHost } from "../lib/host-clients";
import { type CanonicalGitHubRepo, isGitHubRepository, repositoryOwnerAvatar } from "../lib/repository-avatar";
import { useUiStore } from "../stores/ui-store";
import { CLOUD_PROJECT_KIND, isScratchpadWorkspace, type WorkspaceSummary } from "../types/workspace";

// Avatar URL -> the image as a data URL, so a launch paints known avatars with
// no network request.
type AvatarCache = Record<string, string>;

const cacheKey = "ao.projectAvatarCache";
// Project id -> its last avatar URL, so the first paint does not wait for
// project details.
const urlsKey = "ao.projectAvatarUrls";

function readStrings(key: string): Record<string, string> {
	try {
		const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? "{}");
		if (!parsed || typeof parsed !== "object") return {};
		return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
	} catch {
		return {};
	}
}

function writeStrings(key: string, value: Record<string, string>) {
	try {
		window.localStorage.setItem(key, JSON.stringify(value));
	} catch {
		// A full localStorage only costs the instant first paint.
	}
}

function readCache(): AvatarCache {
	return Object.fromEntries(Object.entries(readStrings(cacheKey)).filter(([, src]) => src.startsWith("data:image/")));
}

// Draws the avatar through a CORS image and a canvas. Loading it as an image
// keeps it under the renderer's img-src policy (fetch would need connect-src),
// and a redirect to a sign-in page fails to decode instead of being cached.
function loadAsDataUrl(url: string): Promise<string | null> {
	return new Promise((resolve) => {
		const image = new Image();
		image.crossOrigin = "anonymous";
		image.onload = () => {
			try {
				const canvas = document.createElement("canvas");
				canvas.width = 64;
				canvas.height = 64;
				const context = canvas.getContext("2d");
				if (!context) return resolve(null);
				context.drawImage(image, 0, 0, 64, 64);
				resolve(canvas.toDataURL("image/png"));
			} catch {
				resolve(null);
			}
		};
		image.onerror = () => resolve(null);
		image.src = url;
	});
}

// Refreshed once per launch, so an owner's new avatar replaces the cached one.
const refreshedUrls = new Set<string>();

/**
 * The key useProjectAvatars returns a project's avatar under: its id, or for a
 * remote host's project the host and id, since two machines can each have a
 * project with the same id.
 */
export function projectAvatarKey(project: Pick<WorkspaceSummary, "id" | "hostId">): string {
	return project.hostId ? `${project.hostId}\u0000${project.id}` : project.id;
}

type AvatarProject = Pick<WorkspaceSummary, "id" | "hostId" | "kind" | "standaloneAgent" | "repo" | "workspaceRepos">;

// Whether a query has an answer to draw from: a failed refetch clears
// isSuccess but keeps the last good data, which beats the stored URL.
function answered(query: { isSuccess: boolean; dataUpdatedAt: number } | undefined): boolean {
	return Boolean(query && (query.isSuccess || query.dataUpdatedAt > 0));
}

type AvatarAnswer<T> = { answered: boolean; pending: boolean; data: T | undefined };

// Only what the avatars read, so a refetch that brings the same answer does not re-render every sidebar row.
function avatarAnswers<T>(queries: readonly UseQueryResult<T>[]): AvatarAnswer<T>[] {
	return queries.map((query) => ({ answered: answered(query), pending: query.isPending, data: query.data }));
}

// A Cloud project's repository: its own main one, or a workspace's first.
function cloudRepository(project: AvatarProject): string | undefined {
	return project.repo || project.workspaceRepos?.[0]?.repo || undefined;
}

// The image source for each project's repository owner avatar, keyed by
// projectAvatarKey. Local and remote-host projects take their origin from the
// daemon that owns them; a Cloud project takes its own repository URL, and
// this daemon resolves a github.com owner the same way, so both draw GitHub's
// id-based avatar. Cached images come from localStorage on first render, so
// the sidebar paints them instantly, offline too; project details then confirm
// the owner and refresh the cache in the background. A failed refresh keeps
// the cached image. Empty when the setting is off.
export function useProjectAvatars(workspaces: readonly AvatarProject[]): Map<string, string> {
	const enabled = useUiStore((state) => state.projectAvatars);
	const [cache, setCache] = useState(readCache);
	const [knownUrls] = useState(() => readStrings(urlsKey));
	// Scratchpads have no repository and draw their own icon.
	const projects = useMemo(
		() => workspaces.filter((workspace) => !isScratchpadWorkspace(workspace)),
		[workspaces],
	);
	const localProjects = useMemo(() => projects.filter((project) => project.kind !== CLOUD_PROJECT_KIND), [projects]);
	const cloudProjects = useMemo(() => projects.flatMap((project) => {
		if (project.kind !== CLOUD_PROJECT_KIND) return [];
		const repo = cloudRepository(project);
		return repo ? [{ project, repo }] : [];
	}), [projects]);
	const githubRepos = useMemo(
		() => [...new Set(cloudProjects.map(({ repo }) => repo).filter(isGitHubRepository))],
		[cloudProjects],
	);
	const details = useQueries({
		queries: localProjects.map((project) => ({
			queryKey: project.hostId ? ["project", project.hostId, project.id] : ["project", project.id],
			enabled,
			staleTime: 30_000,
			queryFn: async () => {
				const { data, error } = await (project.hostId ? clientForHost(project.hostId) : apiClient).GET("/api/v1/projects/{id}", {
					params: { path: { id: project.id } },
				});
				if (error) throw apiErrorException(error);
				if (data?.status !== "ok") return undefined;
				return data.project;
			},
		})),
		combine: avatarAnswers,
	});
	const canonicalRepos = useQueries({
		queries: githubRepos.map((repo) => ({
			queryKey: ["github-repository", repo],
			enabled,
			// The daemon caches each answer for hours; offline, the last image stays.
			staleTime: 30 * 60_000,
			retry: false,
			queryFn: async () => {
				const { data, error } = await apiClient.GET("/api/v1/github/repository", { params: { query: { url: repo } } });
				if (error) throw apiErrorException(error);
				return data;
			},
		})),
		combine: avatarAnswers,
	});
	const urls = useMemo(() => {
		const map = new Map<string, string>();
		const keepKnown = (key: string) => {
			const known = knownUrls[key];
			if (known) map.set(key, known);
		};
		localProjects.forEach((project, index) => {
			const query = details[index];
			if (!query?.answered) return keepKnown(projectAvatarKey(project));
			const detail = query.data;
			const ownRepo = detail && "repo" in detail && typeof detail.repo === "string" && detail.repo ? detail.repo : undefined;
			const repo = ownRepo ?? project.workspaceRepos?.[0]?.repo;
			// After a GitHub rename or transfer the remote's owner is stale; the
			// avatar URL then changes, so the old cached image is not reused.
			const canonical = ownRepo && detail && "canonicalRepo" in detail
				? { repo: detail.canonicalRepo, ownerAvatarUrl: detail.canonicalOwnerAvatarUrl }
				: undefined;
			const avatar = repo ? repositoryOwnerAvatar(repo, canonical) : null;
			if (avatar) map.set(projectAvatarKey(project), avatar.url);
		});
		for (const { project, repo } of cloudProjects) {
			let canonical: CanonicalGitHubRepo | undefined;
			if (isGitHubRepository(repo)) {
				const query = canonicalRepos[githubRepos.indexOf(repo)];
				if (!query?.answered) {
					keepKnown(projectAvatarKey(project));
					continue;
				}
				canonical = query.data?.repo ? { repo: query.data.repo, ownerAvatarUrl: query.data.ownerAvatarUrl } : undefined;
			}
			const avatar = repositoryOwnerAvatar(repo, canonical);
			if (avatar) map.set(projectAvatarKey(project), avatar.url);
		}
		return map;
	}, [canonicalRepos, cloudProjects, details, githubRepos, knownUrls, localProjects]);
	const urlKey = [...new Set(urls.values())].sort().join("\n");
	const settled = details.every((query) => !query.pending) && canonicalRepos.every((query) => !query.pending);
	const urlsJson = JSON.stringify(Object.fromEntries(urls));
	const projectIdsKey = projects.map(projectAvatarKey).join("\n");
	useEffect(() => {
		if (!enabled || !settled) return;
		// Several surfaces each pass their own projects, so only this call's
		// projects are replaced and the rest keep their last URL.
		const stored = readStrings(urlsKey);
		for (const projectId of projectIdsKey.split("\n")) delete stored[projectId];
		writeStrings(urlsKey, { ...stored, ...(JSON.parse(urlsJson) as Record<string, string>) });
	}, [enabled, projectIdsKey, settled, urlsJson]);

	useEffect(() => {
		if (!enabled) return;
		const current = new Set(urlKey ? urlKey.split("\n") : []);
		for (const url of current) {
			if (refreshedUrls.has(url)) continue;
			refreshedUrls.add(url);
			void loadAsDataUrl(url).then((src) => {
				if (!src) return;
				setCache((previous) => {
					if (previous[url] === src) return previous;
					// Keep only avatars some project still uses, so removed projects drop out.
					const inUse = new Set([...current, ...Object.values(readStrings(urlsKey))]);
					const next: AvatarCache = { [url]: src };
					for (const [key, value] of Object.entries({ ...readCache(), ...previous })) if (inUse.has(key) && key !== url) next[key] = value;
					writeStrings(cacheKey, next);
					return next;
				});
			});
		}
	}, [enabled, urlKey]);

	return useMemo(() => {
		const map = new Map<string, string>();
		if (!enabled) return map;
		for (const [key, url] of urls) map.set(key, cache[url] ?? url);
		return map;
	}, [cache, enabled, urls]);
}
