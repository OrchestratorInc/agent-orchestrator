import { queryOptions } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { clientForSessionHost } from "./host-clients";
import { usesPreviewWorkspaceData } from "./preview-mode";
import { WORKER_DEFAULT_REVIEWERS, type ReviewerHarnessId } from "./reviewer-harnesses";

type ProjectConfig = components["schemas"]["ProjectConfig"];
export type ReviewerModelConfig = { model?: string; mode?: string; effort?: string };

export function projectConfigQueryOptions(projectId: string, hostId?: string) {
	return queryOptions({
		queryKey: hostId ? ["project-config", hostId, projectId] : ["project-config", projectId],
		queryFn: async () => {
			if (usesPreviewWorkspaceData) return mockProjectConfig();
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/projects/{id}", {
				params: { path: { id: projectId } },
			});
			if (error) return undefined;
			return projectConfig(data?.project);
		},
	});
}

/**
 * The project-level reviewer model/mode/effort the daemon puts under a session's
 * own reviewer settings when the session reviews with the same agent (see
 * projectReviewerSelection and DefaultWorkerReviewer in the daemon). An empty
 * session field means "use this", not the model's own default.
 */
export function inheritedReviewerConfig(config: ProjectConfig | undefined, harness: string): ReviewerModelConfig {
	const reviewer = config?.reviewers?.[0];
	if (reviewer) {
		if (reviewer.harness !== harness) return {};
		const { model, mode, effort } = reviewer.agentConfig ?? {};
		return { model: model || undefined, mode: mode || undefined, effort: effort || undefined };
	}
	const worker = config?.worker?.agent ?? "";
	// The project's default worker reviews with its own model and effort, but only
	// when that agent reviews as itself.
	if (!worker || WORKER_DEFAULT_REVIEWERS[worker] !== worker || worker !== harness) return {};
	return {
		model: config?.worker?.agentConfig?.model || config?.agentConfig?.model || undefined,
		effort: config?.worker?.agentConfig?.effort || config?.agentConfig?.effort || undefined,
	};
}

export function resolveDefaultReviewerHarness(config: ProjectConfig | undefined, workerHarness: string): ReviewerHarnessId {
	const configuredHarness = config?.reviewers?.[0]?.harness;
	if (configuredHarness) return configuredHarness as ReviewerHarnessId;
	return WORKER_DEFAULT_REVIEWERS[workerHarness] ?? "claude-code";
}

export function projectConfig(project: components["schemas"]["ProjectOrDegraded"] | undefined): ProjectConfig | undefined {
	if (!project || !("config" in project)) return undefined;
	return project.config;
}

function mockProjectConfig(): ProjectConfig {
	return {
		worker: { agent: "codex" },
		orchestrator: { agent: "codex" },
		reviewers: [{ harness: "codex" }],
	};
}
