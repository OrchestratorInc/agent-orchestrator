import type { DashboardSession, OrchestratorLink } from "../api";

/**
 * The project line under a local chat's title. It is never empty: a worker
 * whose project is still loading (or was deleted) shows the project id rather
 * than a bare state dot, and a worker without a project reads "Standalone".
 */
export function conversationProjectLabel<P extends { id: string; name?: string | null }>(
	session: DashboardSession | OrchestratorLink,
	projects: readonly P[],
	nameOf: (project: P) => string | null | undefined = (project) => project.name,
): string {
	if ("projectName" in session) return session.projectName || session.projectId;
	if (!session.projectId) return "Standalone";
	const project = projects.find((item) => item.id === session.projectId);
	return (project && nameOf(project)) || session.projectId;
}
