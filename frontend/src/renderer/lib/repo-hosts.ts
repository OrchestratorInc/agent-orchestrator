import { LOCAL_HOST, type HostId } from "./hosts";
import type { WorkspaceSummary } from "../types/workspace";

/** A project for one repository on one computer. */
export type RepoHost = { hostId: HostId; projectId: string; projectName: string };

export type RepoKeys = Pick<WorkspaceSummary, "repoKey" | "currentRepoKey">;

/** Every project for repo's repository under either of its keys: this computer's first, then remote hosts' in list order. */
export function projectsWithRepo(local: WorkspaceSummary[], remote: WorkspaceSummary[], repo: RepoKeys | undefined): RepoHost[] {
	return projectsMatching(local, remote, repo, (workspace) => [workspace], (count) => count > 0);
}

/** Every workspace of several repositories that holds repo's repository once, in the same order. */
export function workspacesWithRepo(local: WorkspaceSummary[], remote: WorkspaceSummary[], repo: RepoKeys | undefined): RepoHost[] {
	return projectsMatching(local, remote, repo, (workspace) => workspace.workspaceRepoKeys ?? [], (count) => count === 1);
}

/** Every workspace that holds repo's repository more than once, so a session has no one place in it. */
export function workspacesRepeatingRepo(local: WorkspaceSummary[], remote: WorkspaceSummary[], repo: RepoKeys | undefined): RepoHost[] {
	return projectsMatching(local, remote, repo, (workspace) => workspace.workspaceRepoKeys ?? [], (count) => count > 1);
}

function projectsMatching(local: WorkspaceSummary[], remote: WorkspaceSummary[], repo: RepoKeys | undefined, reposOf: (workspace: WorkspaceSummary) => RepoKeys[], fits: (count: number) => boolean): RepoHost[] {
	const keys = [repo?.repoKey, repo?.currentRepoKey].filter(Boolean);
	if (!keys.length) return [];
	const out: RepoHost[] = [];
	const add = (workspace: WorkspaceSummary, hostId: HostId) => {
		if (fits(reposOf(workspace).filter((each) => keys.includes(each.repoKey) || keys.includes(each.currentRepoKey)).length)) out.push({ hostId, projectId: workspace.id, projectName: workspace.name });
	};
	for (const workspace of local) add(workspace, LOCAL_HOST);
	for (const workspace of remote) if (workspace.hostId) add(workspace, workspace.hostId);
	return out;
}

/** Every computer with a project for repo's repository, each with its first such project. */
export function hostsWithRepo(local: WorkspaceSummary[], remote: WorkspaceSummary[], repo: RepoKeys | undefined): RepoHost[] {
	return projectsWithRepo(local, remote, repo).filter((project, index, all) => all.findIndex((other) => other.hostId === project.hostId) === index);
}
