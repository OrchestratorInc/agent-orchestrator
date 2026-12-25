import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { ensureCloudTwin, permanentIdentity } from "../lib/cloud-twin";
import { type ProjectPlacesLink } from "../lib/orchestrator-places";
import { linkProject, nudgeProjectSync, useWantedLinks, type WantedLink } from "../lib/project-links";
import { CLOUD_PROJECT_KIND, isProjectBotWorkspace, type WorkspaceSummary } from "../types/workspace";
import { useCloudCp } from "./useCloudCp";
import { useCloudMeUserId } from "./useCloudMeUserId";
import { isRetryableLinkError } from "./useLinkThisComputerOnSignIn";
import { linkedProjectsQueryKey, useLinkedProjects, useProjectComputers } from "./useOrchestratorPlaces";

const RETRY_MS = 15_000;
const RETRY_MAX_MS = 600_000;
/** How soon this computer is asked again for a link that Cloud has already made. */
const SEEN_MS = 4_000;

function isLinked(link: WantedLink, links: readonly ProjectPlacesLink[]): boolean {
	const { host } = link;
	return links.some((made) => made.projectId === link.projectId && (host
		? made.places.some((place) => place.place === host.hostId && place.localProjectId === host.projectId)
		: made.cloudProjectId === link.cloudProjectId));
}

/** This computer's projects whose Cloud project has the same orchestrator, and those a person's move asked for, that are not linked yet. */
export function missingLinks(
	projects: readonly WorkspaceSummary[],
	links: readonly ProjectPlacesLink[],
	wanted: readonly WantedLink[],
	cloudUserId: string,
	accountId: string,
): WantedLink[] {
	const linkedLocal = new Set(links.map((link) => link.projectId));
	const local = projects.filter((project) => project.kind !== CLOUD_PROJECT_KIND && !project.hostId && isProjectBotWorkspace(project));
	const mine = new Map(projects.flatMap((project) => {
		const id = project.identity?.orchestratorId;
		return id && project.kind === CLOUD_PROJECT_KIND && project.cloudOrgId && !project.shared && project.cloudCreatedByUserId === cloudUserId ? [[id, project] as const] : [];
	}));
	const same = local.flatMap((project): WantedLink[] => {
		const cloud = mine.get(project.identity?.orchestratorId ?? "");
		// A project linked elsewhere by the person stays with the Cloud project they chose.
		return cloud?.cloudOrgId && !linkedLocal.has(project.id) ? [{ projectId: project.id, cloudProjectId: cloud.id, orgId: cloud.cloudOrgId, accountId }] : [];
	});
	const asked = wanted.filter((link) => link.accountId === accountId && local.some((project) => project.id === link.projectId));
	return [...asked, ...same.filter((link) => !asked.some((other) => other.projectId === link.projectId && other.cloudProjectId === link.cloudProjectId))]
		.filter((link) => !isLinked(link, links));
}

/**
 * Keeps one orchestrator's projects on this computer and in Cloud joined, with
 * nothing asked. A failed try is repeated later, less and less often, and
 * never gets in the way of local work.
 */
export function useKeepProjectsTogether(projects: readonly WorkspaceSummary[]): void {
	const enabled = useProjectComputers();
	const queryClient = useQueryClient();
	const { client, ready, baseUrl, userId } = useCloudCp(enabled);
	const cloudUserId = useCloudMeUserId(enabled) ?? "";
	const links = useLinkedProjects(enabled);
	const { wanted, settle } = useWantedLinks();
	const missing = useMemo(
		() => (enabled && ready && cloudUserId ? missingLinks(projects, links, wanted, cloudUserId, userId) : []),
		[cloudUserId, enabled, links, projects, ready, userId, wanted],
	);
	// Its content, not its identity: the project list changes with every session update.
	const missingKey = JSON.stringify(missing);
	// The Cloud project two computers sync through; it needs no repository, since nothing has to run there.
	const latest = useRef(projects);
	latest.current = projects;
	const tries = useRef(new Map<string, { count: number; refused?: boolean; made?: boolean }>());
	useEffect(() => {
		const todo: WantedLink[] = JSON.parse(missingKey);
		if (!todo.length) return;
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const syncProjectOf = async (link: WantedLink) => {
			const project = latest.current.find((candidate) => candidate.id === link.projectId && candidate.kind !== CLOUD_PROJECT_KIND && !candidate.hostId);
			const linkedTo = links.find((other) => other.projectId === link.projectId)?.cloudProjectId;
			if (linkedTo) return linkedTo;
			const identity = project && await permanentIdentity(project);
			if (!identity) throw new AoError("PROJECT_NOT_LISTED", "The project is not listed yet");
			return ensureCloudTwin(client, link.orgId, project.id, identity, []);
		};
		const run = async () => {
			let again = 0;
			for (const link of todo) {
				const key = JSON.stringify(link);
				const tried = tries.current.get(key) ?? { count: 0 };
				if (tried.refused) continue;
				if (tried.made) {
					// Made in Cloud; this computer lists it after its next sync.
					void queryClient.invalidateQueries({ queryKey: linkedProjectsQueryKey });
					tries.current.set(key, { made: true, count: tried.count + 1 });
					again = Math.max(again, Math.min(SEEN_MS * 2 ** tried.count, RETRY_MAX_MS));
					continue;
				}
				try {
					await linkProject(client, baseUrl, { ...link, cloudProjectId: link.cloudProjectId || await syncProjectOf(link) });
					tries.current.set(key, { made: true, count: 0 });
					again = Math.max(again, SEEN_MS);
					void queryClient.invalidateQueries({ queryKey: linkedProjectsQueryKey });
					if (controller.signal.aborted) return;
				} catch (error) {
					if (controller.signal.aborted) return;
					const refused = !isRetryableLinkError(error);
					tries.current.set(key, { count: tried.count + 1, refused });
					if (!refused) again = Math.max(again, Math.min(RETRY_MS * 2 ** tried.count, RETRY_MAX_MS));
				}
			}
			if (again && !controller.signal.aborted) timer = setTimeout(() => void run(), again);
		};
		void run();
		return () => {
			controller.abort();
			clearTimeout(timer);
		};
	}, [baseUrl, client, links, missingKey, queryClient]);

	// Kept as asked for until this computer lists it, so nothing on screen comes apart in between.
	useEffect(() => {
		for (const link of wanted) if (isLinked(link, links)) settle(link);
	}, [links, settle, wanted]);

	// What the app sees change in Cloud reaches this computer at once, without a timer of its own.
	const cloudState = useMemo(() => {
		if (!enabled || !links.length) return "";
		const ids = new Set(links.map((link) => link.cloudProjectId));
		return projects
			.filter((project) => project.kind === CLOUD_PROJECT_KIND && ids.has(project.id))
			.flatMap((project) => project.sessions.map((session) => `${session.id}:${session.status}:${session.activity?.state ?? ""}:${session.isTerminated === true}`))
			.sort()
			.join("|");
	}, [enabled, links, projects]);
	const lastCloudState = useRef("");
	useEffect(() => {
		if (!cloudState || lastCloudState.current === cloudState) return;
		const first = !lastCloudState.current;
		lastCloudState.current = cloudState;
		if (!first) void nudgeProjectSync();
	}, [cloudState]);
}
