import type { BotWorkspace } from "../components/projectbots/ProjectBotsSidebar";
import { sessionLastMessageTimestamp, workerSessions, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { sessionUiKey } from "./hosts";
import { opensInPanel } from "./session-panel";
import { isArchivedSession } from "./standalone-archive";

export type SessionMenuGroup = {
	key: string;
	orchestrator?: { name: string; color: string };
	sessions: WorkspaceSession[];
};

export function sessionMenuGroups(
	workspaces: readonly WorkspaceSummary[],
	orchestrators: readonly BotWorkspace[],
	owners: ReadonlyMap<string, WorkspaceSummary>,
	exclude: ReadonlySet<string>,
	query = "",
): SessionMenuGroup[] {
	const needle = query.trim().toLowerCase();
	const matches = (session: WorkspaceSession) => !needle || [session.title, session.id, session.branch].some((value) => value?.toLowerCase().includes(needle));
	const byOwner = new Map<WorkspaceSummary, WorkspaceSession[]>();
	const standalone: WorkspaceSession[] = [];
	const seen = new Set<string>();
	for (const workspace of workspaces) {
		for (const session of workerSessions(workspace.sessions)) {
			const key = sessionUiKey(session.id, session.hostId ?? workspace.hostId);
			if (seen.has(key) || exclude.has(session.id) || exclude.has(key) || isArchivedSession(session) || !opensInPanel(session)) continue;
			seen.add(key);
			const owner = owners.get(key);
			if (!owner) standalone.push(session);
			else byOwner.set(owner, [...(byOwner.get(owner) ?? []), session]);
		}
	}
	const newestFirst = (sessions: WorkspaceSession[]) => sessions.sort((a, b) => sessionLastMessageTimestamp(b) - sessionLastMessageTimestamp(a));
	const groups: SessionMenuGroup[] = [];
	for (const project of orchestrators) {
		const named = Boolean(needle) && project.identity.name.toLowerCase().includes(needle);
		const sessions = (byOwner.get(project) ?? []).filter((session) => named || matches(session));
		if (sessions.length > 0) {
			groups.push({ key: sessionUiKey(project.id, project.hostId), orchestrator: { name: project.identity.name, color: project.identity.color }, sessions: newestFirst(sessions) });
		}
	}
	const loose = standalone.filter(matches);
	if (loose.length > 0) groups.push({ key: "standalone", sessions: newestFirst(loose) });
	return groups;
}
