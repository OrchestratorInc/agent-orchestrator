import { type ReactNode, useContext, useMemo } from "react";
import { Bot, ChevronRight } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { useOrchestratorMode } from "../hooks/useOrchestratorMode";
import { projectAvatarKey, useProjectAvatars } from "../hooks/useProjectAvatars";
import { type SessionOrchestrator, sessionOrchestrator, SessionOrchestratorContext, useSessionOrchestratorAction } from "../hooks/useSessionOrchestrator";
import { useWorkspaceScope } from "../hooks/useWorkspaceQuery";
import { captureTopbarAction } from "../lib/topbar-telemetry";
import { useOrchestratorReplyState } from "../stores/orchestrator-reply-store";
import type { WorkspaceSession } from "../types/workspace";
import { BotMascot } from "./bots/BotMascot";
import { orchestratorReplyLabel, ReplyBadge } from "./OrchestratorReplyIcon";
import { ProjectIcon } from "./ProjectIcon";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

/** Finds the open session's orchestrator once, for the crumb of whichever pane draws its tabs. */
export function SessionOrchestratorProvider({ route, session, children }: { route: { hostId?: string; projectId?: string; sessionId?: string }; session?: WorkspaceSession; children: ReactNode }) {
	const scope = useWorkspaceScope(route.projectId ?? session?.workspaceId, route.sessionId, route.hostId, session).data;
	const mode = useOrchestratorMode();
	const value = useMemo(() => sessionOrchestrator(scope, mode, session), [mode, scope, session]);
	return <SessionOrchestratorContext.Provider value={value}>{children}</SessionOrchestratorContext.Provider>;
}

/** Before a session's tab: the orchestrator it belongs to, and the outside bot that drives it through its Cloud key ("Grok Bot › Worker 1"). */
export function SessionOwnerCrumb({ session }: { session?: WorkspaceSession }) {
	const orchestrator = useContext(SessionOrchestratorContext);
	return (
		<>
			{session && orchestrator ? <OrchestratorCrumb {...orchestrator} sessionId={session.id} /> : null}
			{session?.ownerName ? <OwnerCrumb name={session.ownerName} /> : null}
		</>
	);
}

/** A V1 project's icon, as its sidebar row shows it. */
function V1ProjectIcon({ project }: Pick<SessionOrchestrator, "project">) {
	const avatars = useProjectAvatars(useMemo(() => [project], [project]));
	return <ProjectIcon avatarUrl={avatars.get(projectAvatarKey(project))} expanded={false} name={project.name} seed={project.path || project.id} />;
}

function OrchestratorCrumb({ project, orchestrator, inV2, sessionId }: SessionOrchestrator & { sessionId: string }) {
	const { t } = useTranslation();
	const { busy, open } = useSessionOrchestratorAction({ projectId: project.id, hostId: project.hostId, project, orchestrator, inV2, sessionId });
	const reply = useOrchestratorReplyState({ projectId: project.id, hostId: project.hostId, orchestrator, viewing: false });
	const name = (inV2 && project.identity?.name) || project.name;
	const label = orchestratorReplyLabel(t(inV2 ? "shell.openNamedOrchestrator" : "shell.openProjectOrchestrator", { name }), reply, t);
	return (
		<nav aria-label={t("common.breadcrumb")} className="flex min-w-0 max-w-56 shrink items-center px-1" data-orchestrator-crumb="">
			<Tooltip>
				<TooltipTrigger asChild>
					<Button
						type="button"
						variant="quiet"
						className="min-w-0 shrink"
						aria-label={label}
						data-telemetry-id="topbar.open_orchestrator"
						disabled={busy}
						onClick={() => {
							captureTopbarAction("open_orchestrator", "worker");
							open();
						}}
					>
						<span className="relative inline-flex shrink-0">
							{inV2 ? <BotMascot color={project.identity?.color ?? ""} baton={false} size="sm" /> : <V1ProjectIcon project={project} />}
							{reply ? <ReplyBadge data-orchestrator-reply={reply} reply={reply} surface="topbar" /> : null}
						</span>
						<span className="min-w-0 truncate @max-lg/workspace-topbar:hidden">{name}</span>
					</Button>
				</TooltipTrigger>
				<TooltipContent shortcut="open-orchestrator" side="bottom">{label}</TooltipContent>
			</Tooltip>
			<ChevronRight aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
		</nav>
	);
}

function OwnerCrumb({ name }: { name: string }) {
	const { t } = useTranslation();
	return (
		<nav aria-label={t("common.breadcrumb")} className="flex min-w-0 max-w-48 shrink items-center gap-1 pl-1 pr-1" data-bot-session-crumb="">
			<span className="flex min-w-0 shrink items-center gap-2 px-2 text-sm font-medium" title={name}>
				<Bot aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
				<span className="min-w-0 truncate">{name}</span>
			</span>
			<ChevronRight aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
		</nav>
	);
}
