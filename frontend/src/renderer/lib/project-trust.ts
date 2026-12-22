import { create } from "zustand";
import type { components } from "../../api/schema";
import { apiClient } from "./api-client";
import { apiErrorException } from "./api-error-exception";

type Project = components["schemas"]["Project"];
type Review = { project: Project; action: "import" | "grant" | "revoke"; done: () => void };

export const useTrustReview = create<Review | null>(() => null);

export async function reviewProjectTrust(project: Project, action: Review["action"]) {
	if (project.kind !== "single_repo" || useTrustReview.getState()) return;
	await new Promise<void>((resolve) => {
		useTrustReview.setState({ project, action, done() {
			useTrustReview.setState(null, true);
			resolve();
		} }, true);
	});
}

export async function readProjectTrust(project: Project) {
	const { data, error } = await apiClient.GET("/api/v1/projects/{id}", {
		params: { path: { id: project.id }, query: { reviewTrust: true } },
	});
	if (error) throw apiErrorException(error);
	const current = data.project;
	if (data.status !== "ok" || !("configRevision" in current) || current.kind !== "single_repo" ||
		current.id !== project.id || current.path !== project.path || !current.configRevision) {
		throw new Error("Reopen project settings to review the current folder.");
	}
	return { project: current, digest: data.projectTrustDigest };
}

export async function saveProjectTrust(review: Awaited<ReturnType<typeof readProjectTrust>>, revoke: boolean) {
	const { project, digest } = review;
	if (!revoke && !digest) throw new Error("Check the Claude and Codex settings files before trusting this folder.");
	const { error } = await apiClient.PUT("/api/v1/projects/{id}/config", {
		params: { path: { id: project.id } },
		body: {
			baseRevision: project.configRevision,
			config: { ...project.config, projectTrust: revoke ? undefined : digest, claudeTrust: undefined },
		},
	});
	if (error) throw apiErrorException(error);
}
