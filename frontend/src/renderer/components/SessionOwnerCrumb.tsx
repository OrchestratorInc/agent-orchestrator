import { Bot, ChevronRight } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { useParentOrchestrator } from "../hooks/useParentOrchestrator";
import type { ParentOrchestrator } from "../hooks/useWorkspaceQuery";
import { captureTopbarAction } from "../lib/topbar-telemetry";
import { useOrchestratorReplyState } from "../stores/orchestrator-reply-store";
import type { WorkspaceSession } from "../types/workspace";
import { BotMascot } from "./bots/BotMascot";
import { orchestratorReplyLabel, ReplyBadge } from "./OrchestratorReplyIcon";
import { useOpenProjectBotView } from "./projectbots/ProjectBotsSidebar";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

/** Before a session's tab: the V2 orchestrator that started it, and the outside bot that drives it through its Cloud key ("Grok Bot › Worker 1"). */
export function SessionOwnerCrumb({ ownerName, session }: { ownerName?: string; session?: WorkspaceSession }) {
	return (
		<>
			{session?.parentSessionId ? <ParentCrumb session={session} /> : null}
			{ownerName ? <OwnerCrumb name={ownerName} /> : null}
		</>
	);
}

function ParentCrumb({ session }: { session: WorkspaceSession }) {
	const parent = useParentOrchestrator(session.id, session.hostId);
	return parent ? <OrchestratorCrumb parent={parent} /> : null;
}

function OrchestratorCrumb({ parent: { project, orchestrator } }: { parent: ParentOrchestrator }) {
	const { t } = useTranslation();
	const open = useOpenProjectBotView(project);
	const reply = useOrchestratorReplyState({ projectId: project.id, hostId: project.hostId, orchestrator, viewing: false });
	const { name, color } = project.identity;
	const label = orchestratorReplyLabel(t("shell.openNamedOrchestrator", { name }), reply, t);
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
						onClick={() => {
							captureTopbarAction("open_orchestrator", "worker");
							open();
						}}
					>
						<span className="relative inline-flex shrink-0">
							<BotMascot color={color} baton={false} size="sm" />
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
