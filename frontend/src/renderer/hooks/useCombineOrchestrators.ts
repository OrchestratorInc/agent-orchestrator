import { useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { create } from "zustand";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { combinableWith } from "../lib/orchestrator-places";
import { linkProject, useWantedLinks } from "../lib/project-links";
import { CLOUD_PROJECT_KIND, isOrchestratorSession, sessionIsActive, type WorkspaceSummary } from "../types/workspace";
import { useCloudCp } from "./useCloudCp";
import { useCloudMeUserId } from "./useCloudMeUserId";
import { linkedProjectsQueryKey, useOrchestratorPlaces, useProjectComputers } from "./useOrchestratorPlaces";
import { useTerminateSession } from "./useTerminateSession";
import { useWorkspaceQuery } from "./useWorkspaceQuery";

const NO_PROJECTS: readonly WorkspaceSummary[] = [];
const OFFERED_KEY = "ao.orchestrators.combineOffered.v1";

function readOffered(): string[] {
	try {
		const saved: unknown = JSON.parse(localStorage.getItem(OFFERED_KEY) ?? "[]");
		return Array.isArray(saved) ? saved.filter((item): item is string => typeof item === "string") : [];
	} catch {
		return [];
	}
}

/** The pairs the person was already asked about, so each is offered once. */
export const useCombineOffered = create<{
	offered: readonly string[];
	note: (pair: string) => void;
	/** The pair whose dialog is open, by key: the notice outlives the page that showed it. */
	open?: string;
	show: (pair: string | undefined) => void;
}>((set, get) => ({
	offered: readOffered(),
	show: (open) => set({ open }),
	note: (pair) => {
		if (get().offered.includes(pair)) return;
		const offered = [...get().offered, pair];
		try {
			localStorage.setItem(OFFERED_KEY, JSON.stringify(offered));
		} catch {
			// Asked again after a restart.
		}
		set({ offered });
	},
}));

/** Two orchestrators of one project, on this computer and in Cloud. */
export type CombinePair = { key: string; computer: WorkspaceSummary; cloud: WorkspaceSummary };

/** The other orchestrator that this project's one can be combined with. */
export function useCombinePair(project: WorkspaceSummary | undefined): CombinePair | undefined {
	const enabled = useProjectComputers();
	const projects = useWorkspaceQuery({ enabled, subscribed: enabled }).data ?? NO_PROJECTS;
	const places = useOrchestratorPlaces(projects);
	const cloudUserId = useCloudMeUserId(enabled);
	return useMemo(() => {
		if (!enabled || !project || project.hostId) return undefined;
		const other = combinableWith(project, projects, places, cloudUserId ?? "");
		if (!other) return undefined;
		const [computer, cloud] = project.kind === CLOUD_PROJECT_KIND ? [other, project] : [project, other];
		return { key: `${computer.id}\0${cloud.id}`, computer, cloud };
	}, [cloudUserId, enabled, places, project, projects]);
}

/**
 * Makes two orchestrators one: their projects are linked first, so the workers
 * of the one that ends have someone to report to, then that one ends. Its chat
 * stays in the archive. Safe to run again after a failure.
 */
export function useCombineOrchestrators() {
	const queryClient = useQueryClient();
	const { client, ready, baseUrl, userId } = useCloudCp();
	const want = useWantedLinks((state) => state.want);
	const { mutateAsync: terminate } = useTerminateSession();
	return async ({ computer, cloud }: CombinePair, keep: "computer" | "cloud"): Promise<void> => {
		if (!ready || !cloud.cloudOrgId) throw new AoError("CLOUD_SIGNED_OUT", "Sign in to Orchestrator Cloud first.");
		const link = { projectId: computer.id, cloudProjectId: cloud.id, orgId: cloud.cloudOrgId, accountId: userId };
		await linkProject(client, baseUrl, link);
		want(link);
		void queryClient.invalidateQueries({ queryKey: linkedProjectsQueryKey });
		for (const session of (keep === "computer" ? cloud : computer).sessions) {
			if (isOrchestratorSession(session) && sessionIsActive(session)) await terminate(session);
		}
	};
}
