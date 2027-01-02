import { LOCAL_HOST, type HostId } from "./hosts";
import type { WorkspaceSummary } from "../types/workspace";

/** A project for one repository on one computer. */
export type RepoHost = { hostId: HostId; projectId: string; projectName: string };

export type RepoKeys = Pick<WorkspaceSummary, "repoKey" | "currentRepoKey">;

/** Every project for repo's repository under either of its keys: this computer's first, then remote hosts' in list order. */
export function projectsWithRepo(local: WorkspaceSummary[], remote: WorkspaceSummary[], repo: RepoKeys | undefined): RepoHost[] {
	const keys = [repo?.repoKey, repo?.currentRepoKey].filter(Boolean);
	if (!keys.length) return [];
	const out: RepoHost[] = [];
	const add = (workspace: WorkspaceSummary, hostId: HostId) => {
		if (keys.includes(workspace.repoKey) || keys.includes(workspace.currentRepoKey)) out.push({ hostId, projectId: workspace.id, projectName: workspace.name });
	};
	for (const workspace of local) add(workspace, LOCAL_HOST);
	for (const workspace of remote) if (workspace.hostId) add(workspace, workspace.hostId);
	return out;
}

/** Every computer with a project for repo's repository, each with its first such project. */
export function hostsWithRepo(local: WorkspaceSummary[], remote: WorkspaceSummary[], repo: RepoKeys | undefined): RepoHost[] {
	return projectsWithRepo(local, remote, repo).filter((project, index, all) => all.findIndex((other) => other.hostId === project.hostId) === index);
}

const LOCAL_PATH = /^(?:[/\\.~]|file:|[a-z]:[/\\])/i;

export function reposOnSeveralHosts(local: readonly WorkspaceSummary[], remote: readonly WorkspaceSummary[]): WorkspaceSummary[][] {
	const groups: WorkspaceSummary[][] = [];
	for (const workspace of [...local, ...remote]) {
		const keys = [workspace.repoKey, workspace.currentRepoKey].filter((key) => key && !LOCAL_PATH.test(key));
		if (!keys.length) continue;
		const group = groups.find((projects) => projects.some((project) => keys.includes(project.repoKey) || keys.includes(project.currentRepoKey)));
		if (!group) groups.push([workspace]);
		else if (group.every((project) => project.hostId !== workspace.hostId)) group.push(workspace);
	}
	return groups.filter((projects) => projects.length > 1);
}

export function shortHostLabels(hosts: readonly { hostId: HostId; label: string }[]): Map<HostId, string> {
	const short = (label: string) => label.replace(/^\S+['’]s\s+/u, "");
	return new Map(hosts.map(({ hostId, label }) => [
		hostId,
		hosts.some((other) => other.hostId !== hostId && short(other.label) === short(label)) ? label : short(label),
	]));
}
