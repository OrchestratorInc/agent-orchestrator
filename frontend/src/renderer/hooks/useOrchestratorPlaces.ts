import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { apiClient } from "../lib/api-client";
import { sessionUiKey } from "../lib/hosts";
import { joinOrchestratorPlaces, type OrchestratorPlaces, PROJECT_COMPUTERS_FEATURE, type ProjectPlacesLink, SEPARATE_PLACES } from "../lib/orchestrator-places";
import { useMovedHereStore, useUnfinishedMoveStore, useUnsettledMoveHereStore, useUnsettledMoveStore } from "../lib/move-finish";
import { useWantedLinks } from "../lib/project-links";
import { CLOUD_PROJECT_KIND, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { useCloudMeUserId } from "./useCloudMeUserId";
import { useCloudOffering } from "./useCloudOffering";
import { useCloudSessionsLoading, useRemoteWorkspaces, useWorkspaceQuery } from "./useWorkspaceQuery";

export const linkedProjectsQueryKey = ["linked-projects"] as const;
const NO_LINKS: readonly ProjectPlacesLink[] = [];

/** Whether this account's Cloud keeps one orchestrator's work together across machines. */
export function useProjectComputers(): boolean {
	return useCloudOffering().features.includes(PROJECT_COMPUTERS_FEATURE);
}

/**
 * The projects of this computer that also run elsewhere. Read when the app is
 * opened or focused and after the app itself changes a link; never on a timer,
 * since projects with the same orchestrator id are joined without it.
 */
export function useLinkedProjects(enabled = true): readonly ProjectPlacesLink[] {
	const { data } = useQuery({
		queryKey: linkedProjectsQueryKey,
		enabled,
		staleTime: 30_000,
		refetchOnWindowFocus: true,
		// A daemon that predates links answers 404, which stays that way.
		retry: false,
		queryFn: async ({ signal }) => {
			const { data, error } = await apiClient.GET("/api/v1/linked-projects", { signal });
			if (error || !data) throw error ?? new AoError("LINKED_PROJECTS_MISSING", "No linked projects");
			return data;
		},
		select: linksOf,
	});
	return enabled ? data ?? NO_LINKS : NO_LINKS;
}

function linksOf(data: { hostId: string; projects: readonly { projectId: string; cloudProjectId: string; places: readonly { place: string; localProjectId?: string }[] }[] }): ProjectPlacesLink[] {
	return data.projects.map(({ projectId, cloudProjectId, places }) => ({
		projectId,
		cloudProjectId,
		hostId: data.hostId,
		places: places.map(({ place, localProjectId }) => ({ place, localProjectId })),
	}));
}

/** The places each orchestrator of these projects has; every project apart unless its Cloud keeps them together. */
export function useOrchestratorPlaces(projects: readonly WorkspaceSummary[], remoteProjects: readonly WorkspaceSummary[] = []): OrchestratorPlaces {
	const enabled = useProjectComputers();
	const links = useLinkedProjects(enabled);
	const cloudUserId = useCloudMeUserId();
	const wanted = useWantedLinks((state) => state.wanted);
	const movedHere = useMovedHereStore((state) => state.moves);
	const movingHere = useUnsettledMoveHereStore((state) => state.moves);
	const movingAway = useUnsettledMoveStore((state) => state.moves);
	const unfinished = useUnfinishedMoveStore((state) => state.moves);
	return useMemo(() => {
		if (!enabled) return SEPARATE_PLACES;
		// A link asked for counts at once, so a worker that just moved stays in its orchestrator's list.
		const asked = wanted.map(({ projectId, cloudProjectId, host }) => ({
			projectId, cloudProjectId, places: host ? [{ place: host.hostId, localProjectId: host.projectId }] : [],
		}));
		// What a move is taking away ends in a moment, and never counts as a second orchestrator.
		// The keys of a move are "org:session" for one from Cloud and "host:session" for one of a computer.
		const cloudSession = (key: string) => key.slice(key.indexOf(":") + 1);
		const ownSession = (key: string) => sessionUiKey(key.slice(key.lastIndexOf(":") + 1), key.slice(0, key.lastIndexOf(":")) || undefined);
		const goingToCloud = Object.keys(movingAway).map(ownSession);
		const wentToCloud = unfinished.flatMap((move) => (move.kind === "complete" ? [sessionUiKey(move.sessionId, move.host)] : []));
		const leaving = new Set([
			...[...Object.keys(movedHere), ...Object.keys(movingHere).filter((key) => movingHere[key].importUnsettled)].map(cloudSession),
			...goingToCloud, ...wentToCloud,
		]);
		const moves = {
			moving: new Set([...Object.keys(movingHere).map(cloudSession), ...goingToCloud]),
			moved: new Set([...Object.keys(movedHere).map(cloudSession), ...wentToCloud]),
		};
		return joinOrchestratorPlaces([...projects, ...remoteProjects], { links: [...links, ...asked], cloudUserId, leaving, moves });
	}, [cloudUserId, enabled, links, movedHere, movingAway, movingHere, projects, remoteProjects, unfinished, wanted]);
}

const NO_PROJECTS: readonly WorkspaceSummary[] = [];

/**
 * Where the orchestrator of a project runs now, its sessions in every place,
 * and the one key it has in all of them, for the page of one orchestrator.
 * `left` are its places that don't run it. `settling` while Cloud's sessions are still being read: until then a place in
 * Cloud looks as if nothing runs there.
 */
export function useOrchestratorHome(project: WorkspaceSummary | undefined): { home?: WorkspaceSummary; sessions?: readonly WorkspaceSession[]; key?: string; left?: readonly WorkspaceSummary[]; settling?: boolean } {
	const enabled = useProjectComputers();
	const local = useWorkspaceQuery({ enabled, subscribed: enabled }).data ?? NO_PROJECTS;
	// From the cache only: the sidebar reads the hosts, and a second reader would poll them twice.
	const remote = useRemoteWorkspaces({ enabled: false, subscribed: enabled }).data ?? NO_PROJECTS;
	const places = useOrchestratorPlaces(local, remote);
	const loading = useCloudSessionsLoading(enabled);
	return useMemo(() => {
		if (!project) return {};
		const all = places.placesOf(project);
		const settling = loading && all.length > 1;
		return {
			home: settling ? project : places.homeOf(project),
			left: settling ? undefined : all.slice(1),
			settling,
			key: places.rowKey(sessionUiKey(project.id, project.hostId)),
			sessions: all.length > 1
				? all.flatMap((place) => place.sessions.filter((session) => !places.copies.has(sessionUiKey(session.id, session.hostId ?? place.hostId))))
				: project.sessions,
		};
	}, [loading, places, project]);
}

/** The project on this computer of the orchestrator that a Cloud project belongs to. */
export function useLocalPlace(cloudProjectId: string): string | undefined {
	const enabled = useProjectComputers();
	const projects = useWorkspaceQuery({ enabled, subscribed: enabled }).data ?? NO_PROJECTS;
	const places = useOrchestratorPlaces(projects);
	return useMemo(() => {
		const project = projects.find((candidate) => candidate.id === cloudProjectId && candidate.kind === CLOUD_PROJECT_KIND);
		return project && places.placesOf(project).find((place) => place.kind !== CLOUD_PROJECT_KIND && !place.hostId)?.id;
	}, [cloudProjectId, places, projects]);
}
