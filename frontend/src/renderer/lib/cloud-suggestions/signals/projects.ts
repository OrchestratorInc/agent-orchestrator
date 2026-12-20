import { repoKey } from "../../repo-key";
import { CLOUD_PROJECT_KIND } from "../../../types/workspace";
import type { ProjectFact } from "../types";
import { defineSignal } from "./environment";

/** Whether a remote URL is a GitHub repository, the only kind Orchestrator Cloud clones today. */
export function isGitHubRemote(url: string): boolean {
	return repoKey(url).startsWith("github.com/");
}

/** Local projects and whether each has a GitHub remote (daemon project details). */
export const projectsSignal = defineSignal({
	id: "projects",
	source: "daemon",
	freshnessMs: 0,
	read(env) {
		if (!env.workspaces) return undefined;
		const projects: ProjectFact[] = [];
		for (const workspace of env.workspaces) {
			if (workspace.kind === CLOUD_PROJECT_KIND) continue;
			const repo = env.projectRepos[workspace.id];
			projects.push(repo === undefined ? { id: workspace.id } : { id: workspace.id, githubRemote: isGitHubRemote(repo) });
		}
		return projects;
	},
});
