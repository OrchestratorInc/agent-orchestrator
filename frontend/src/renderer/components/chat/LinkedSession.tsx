import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useMemo, type ReactNode } from "react";
import { linkReachesElsewhere, useListedSession, type ListedSession } from "../../lib/listed-session";
import { parseSessionLink, type SessionLinkTarget } from "../../lib/session-links";
import { useSessionLinkSource } from "../../lib/use-session-link-navigation";
import { isOrchestratorSession, isProjectBotWorkspace, type WorkspaceSummary } from "../../types/workspace";
import { AgentAvatar } from "../AgentAvatar";
import { BotMascot } from "../bots/BotMascot";
import { useProjectOrchestratorBot } from "../projectbots/ProjectBotsSidebar";

/** What a session's chip shows: an orchestrator's mascot and name where it is a bot, else its agent's logo and title. */
export type NamedSession = { title?: string; mark?: ReactNode; url?: string };

type Render = (named: NamedSession) => ReactNode;

/** Looks in the chat's own list first, then in every other list the sidebar keeps. */
export function LinkedSession({ href, workspaces, ready, children }: { href: string; workspaces: readonly WorkspaceSummary[]; ready: boolean; children: Render }) {
	const canRead = useContext(QueryClientContext) !== undefined;
	const target = useMemo(() => parseSessionLink(href), [href]);
	const found = useMemo(() => {
		if (!target || target.hostId) return undefined;
		const workspace = workspaces.find((candidate) => candidate.id === target.projectId);
		const session = workspace?.sessions.find((candidate) => candidate.id === target.sessionId);
		return workspace && session ? { workspace, session } : undefined;
	}, [target, workspaces]);
	return target && !found && canRead && linkReachesElsewhere(target, ready)
		? <SessionElsewhere target={target}>{children}</SessionElsewhere>
		: <FoundSession found={found}>{children}</FoundSession>;
}

function SessionElsewhere({ target, children }: { target: SessionLinkTarget; children: Render }) {
	return <FoundSession found={useListedSession(target).found}>{children}</FoundSession>;
}

function FoundSession({ found, children }: { found?: ListedSession; children: Render }) {
	const named: NamedSession = {
		title: found?.session.title?.trim(),
		url: found?.session.url,
		mark: found?.session.provider ? <AgentAvatar provider={found.session.provider} decorative className="size-icon-sm! shrink-0 self-center" /> : undefined,
	};
	// The mode is read only for an orchestrator, so other session chips add no settings reader.
	return found && isOrchestratorSession(found.session) && isProjectBotWorkspace(found.workspace)
		? <OrchestratorLink workspace={found.workspace} fallback={named}>{children}</OrchestratorLink>
		: <>{children(named)}</>;
}

function OrchestratorLink({ workspace, fallback, children }: { workspace: WorkspaceSummary; fallback: NamedSession; children: Render }) {
	const bot = useProjectOrchestratorBot(workspace);
	return <>{children(bot ? { ...fallback, title: bot.name, mark: <BotMascot color={bot.color} size="xs" className="shrink-0 self-center" /> } : fallback)}</>;
}

/** Renders `children` with the web address of the session a link names, or nothing while no list has one. */
export function LinkedSessionUrl({ href, sourceHostId, sourceKind, children }: { href: string; sourceHostId?: string; sourceKind?: "cloud"; children: (url: string) => ReactNode }) {
	const { workspaces, ready } = useSessionLinkSource(sourceHostId, sourceKind);
	return <LinkedSession href={href} workspaces={workspaces} ready={ready}>{({ url }) => url ? children(url) : null}</LinkedSession>;
}

/** The mark of a session named outside a chat's link context; `fallback` until its list is read. */
export function LinkedSessionMark({ href, sourceHostId, sourceKind, fallback }: { href: string; sourceHostId?: string; sourceKind?: "cloud"; fallback: ReactNode }) {
	const canRead = useContext(QueryClientContext) !== undefined;
	return canRead ? <SourcedSessionMark href={href} sourceHostId={sourceHostId} sourceKind={sourceKind} fallback={fallback} /> : <>{fallback}</>;
}

function SourcedSessionMark({ href, sourceHostId, sourceKind, fallback }: { href: string; sourceHostId?: string; sourceKind?: "cloud"; fallback: ReactNode }) {
	const { workspaces, ready } = useSessionLinkSource(sourceHostId, sourceKind);
	return <LinkedSession href={href} workspaces={workspaces} ready={ready}>{({ mark }) => mark ?? fallback}</LinkedSession>;
}
