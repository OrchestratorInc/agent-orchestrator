import { useLayoutEffect, useMemo } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { useMachineId } from "../../hooks/useHostMove";
import { useOrchestratorV2Cached } from "../../hooks/useOrchestratorMode";
import { labelForHost } from "../../lib/host-clients";
import { LOCAL_HOST } from "../../lib/hosts";
import { useEveryWorkspace, workspacePlace } from "../../lib/listed-session";
import { CLOUD_LINK_HOST, sessionLink } from "../../lib/session-links";
import { getSessionStatusView } from "../../lib/session-presentation";
import {
	isOrchestratorSession,
	isProjectBotWorkspace,
	newestActiveOrchestrator,
	sessionIsActive,
	type WorkspaceSession,
	type WorkspaceSummary,
} from "../../types/workspace";
import { showsInV2 } from "../projectbots/ProjectBotsSidebar";
import { botKey } from "./botMentions";
import type { ComposerSessionCandidate } from "./composerSuggest";

/** The chat an `@` menu is open in: its session and project, and where they run. */
export type ComposerChatPlace = { sessionId?: string; projectId?: string; hostId?: string; cloud?: boolean };

function createdAt(session: WorkspaceSession): number {
	return session.createdAt ? Date.parse(session.createdAt) || 0 : 0;
}

/**
 * Every active session but the chat's own, from this computer, connected
 * machines and Cloud: its project's orchestrator and workers, then the rest,
 * newest first by when each was created, so rows do not trade places as agents
 * work. One that runs somewhere else than the chat says so in its link, since
 * two machines can use the same session ID.
 */
export function sessionCandidates(
	workspaces: readonly WorkspaceSummary[],
	chat: ComposerChatPlace,
	{ machineId, v2, t }: { machineId?: string; v2: boolean; t: TFunction },
): ComposerSessionCandidate[] {
	const chatPlace = chat.cloud ? CLOUD_LINK_HOST : chat.hostId ?? LOCAL_HOST;
	return workspaces
		.flatMap((workspace) => {
			const place = workspacePlace(workspace);
			const here = place === chatPlace;
			// Without this computer's ID, the link would name a session on the chat's machine.
			if (!here && place === LOCAL_HOST && !machineId) return [];
			const ownProject = here && workspace.id === chat.projectId;
			const orchestrator = newestActiveOrchestrator(workspace.sessions);
			const linkHost = here ? undefined : place === LOCAL_HOST ? machineId : place;
			const machine = here ? undefined
				: place === CLOUD_LINK_HOST ? t("shell.cloudProjectBadge")
				: place === LOCAL_HOST ? t("remote.thisComputer")
				: labelForHost(place) ?? place;
			const bot = showsInV2(workspace, v2 ? "v2" : "v1") && isProjectBotWorkspace(workspace) ? workspace.identity : undefined;
			return workspace.sessions
				.filter((session) => sessionIsActive(session) && !session.needsResume
					&& (session === orchestrator || !isOrchestratorSession(session))
					&& !(here && session.id === chat.sessionId))
				.map((session) => {
					const leads = session === orchestrator;
					const title = !leads ? session.title.trim() || session.id
						: bot?.name ?? (ownProject ? t("mention.orchestrator") : `${t("mention.orchestrator")} · ${workspace.name}`);
					const detail = !ownProject ? [workspace.name, machine].filter(Boolean).join(" · ")
						: leads ? t("mention.thisProject")
						: session.displayStatus || getSessionStatusView(session.status, t).label;
					return {
						order: ownProject ? (leads ? 0 : 1) : 2,
						createdAt: createdAt(session),
						candidate: { href: sessionLink(workspace.id, session.id, linkHost), title, provider: session.provider, detail, bot: leads ? botKey(workspace.id, workspace.hostId) : undefined, look: leads ? bot?.color : undefined },
					};
				});
		})
		.sort((a, b) => a.order - b.order || b.createdAt - a.createdAt || a.candidate.href.localeCompare(b.candidate.href))
		.map((row) => row.candidate);
}

/** Reads the sessions `@` offers. Mounted only while `@` is open, so a chat follows no session list otherwise. */
export function ComposerSessionSource({ chat, onSessions }: { chat: ComposerChatPlace; onSessions: (sessions: readonly ComposerSessionCandidate[]) => void }) {
	const { t } = useTranslation();
	const workspaces = useEveryWorkspace();
	const machineId = useMachineId(Boolean(chat.cloud || chat.hostId));
	const v2 = useOrchestratorV2Cached();
	const sessions = useMemo(() => sessionCandidates(workspaces, chat, { machineId, v2, t }), [chat, machineId, t, v2, workspaces]);
	useLayoutEffect(() => onSessions(sessions), [onSessions, sessions]);
	return null;
}
