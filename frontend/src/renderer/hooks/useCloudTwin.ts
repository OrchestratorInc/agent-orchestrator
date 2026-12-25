import { useQueryClient } from "@tanstack/react-query";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { clientForSessionHost } from "../lib/host-clients";
import { ensureCloudTwin, permanentIdentity } from "../lib/cloud-twin";
import type { OrchestratorPlaces } from "../lib/orchestrator-places";
import { useWantedLinks } from "../lib/project-links";
import { repoKey } from "../lib/repo-key";
import { CLOUD_PROJECT_KIND, type WorkspaceSummary } from "../types/workspace";
import { useCloudCp } from "./useCloudCp";
import { useCloudGitHubAppRepositories } from "./useCloudGitHubAppRepositories";
import { useCloudOrg } from "./useCloudOrg";
import { cloudProjectsQueryKey } from "./useWorkspaceQuery";

/** The Cloud place of an orchestrator, when it has one. */
export function cloudPlaceOf(places: OrchestratorPlaces, project: WorkspaceSummary): WorkspaceSummary | undefined {
	return places.placesOf(project).find((place) => place.kind === CLOUD_PROJECT_KIND);
}

/** What is being made now, by project: a second ask while one runs gets the same answer. */
const making = new Map<string, Promise<string>>();

/**
 * Gives an orchestrator of this computer its place in Cloud, with the
 * project's repositories, and answers with the Cloud project's id. It runs
 * because the person or their orchestrator sent work there, never on its own.
 */
export function useEnsureCloudTwin() {
	const queryClient = useQueryClient();
	const { client, userId } = useCloudCp();
	const { org } = useCloudOrg();
	const granted = useCloudGitHubAppRepositories(org?.id, false);
	const want = useWantedLinks((state) => state.want);
	const ensure = async (project: WorkspaceSummary, known?: WorkspaceSummary): Promise<string> => {
		if (!org || !userId) throw new AoError("CLOUD_SIGNED_OUT", "Sign in to Orchestrator Cloud first.");
		const { data, error } = await clientForSessionHost(undefined).GET("/api/v1/projects/{id}/repos", { params: { path: { id: project.id } } });
		if (error) throw error;
		const keys = [...new Set((data.repos ?? []).map((repo) => repoKey(repo.repo ?? "")).filter(Boolean))];
		if (!keys.length) throw new AoError("CLOUD_REPO_MISSING", "Cloud works from GitHub, and this project has no GitHub repository yet.");
		const grantIds = async (fresh: boolean) => {
			const repositories = (fresh ? (await granted.refetch()).data : granted.data) ?? [];
			return keys.map((key) => repositories.find((repo) => repoKey(repo.htmlUrl || `https://github.com/${repo.fullName}`) === key)?.githubRepositoryId);
		};
		let ids = await grantIds(false);
		// A repository granted a moment ago is not in the list read earlier.
		if (ids.some((id) => !id)) ids = await grantIds(true);
		const missing = keys.filter((_, index) => !ids[index]).map((key) => key.split("/").slice(1).join("/"));
		if (missing.length) {
			throw new AoError("CLOUD_REPO_NOT_GRANTED", `Give the Orchestrator GitHub App access to ${missing.join(", ")}, then try again.`);
		}
		const identity = await permanentIdentity(project);
		if (!identity) throw new AoError("CLOUD_PROJECT_UNSUPPORTED", "This project can't run in Cloud yet.");
		const cloudProjectId = await ensureCloudTwin(client, org.id, project.id, identity, ids.filter((id): id is string => Boolean(id)), known && { id: known.id, orchestratorMode: known.cloudOrchestratorMode });
		want({ projectId: project.id, cloudProjectId, orgId: org.id, accountId: userId });
		await queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey });
		return cloudProjectId;
	};
	return (project: WorkspaceSummary, known?: WorkspaceSummary): Promise<string> => {
		const running = making.get(project.id);
		if (running) return running;
		const made = ensure(project, known).finally(() => making.delete(project.id));
		making.set(project.id, made);
		return made;
	};
}
