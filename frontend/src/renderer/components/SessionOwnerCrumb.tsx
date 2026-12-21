import { useNavigate } from "@tanstack/react-router";
import { Bot, ChevronRight } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { useSettings } from "../hooks/useSettings";
import { useRemoteHostWorkspacesQuery, useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import type { WorkspaceSession } from "../types/workspace";
import { BotMascot } from "./bots/BotMascot";
import { Button } from "./ui/button";

/**
 * Before a session's tab: the V2 project orchestrator that started this worker
 * (linking back to it), and/or the outside bot that drives it through its Cloud
 * key ("Grok Bot › Worker 1"). Nothing for any other session.
 */
export function SessionOwnerCrumb({ ownerName, session }: { ownerName?: string; session?: WorkspaceSession }) {
	return (
		<>
			{session?.parentSessionId ? <OrchestratorCrumb session={session} parentId={session.parentSessionId} /> : null}
			{ownerName ? <OwnerCrumb name={ownerName} /> : null}
		</>
	);
}

/** For a worker whose parent is its project's orchestrator, in Orchestrator V2: that orchestrator's face and name. */
function OrchestratorCrumb({ session, parentId }: { session: WorkspaceSession; parentId: string }) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { settings } = useSettings();
	const hostId = session.hostId;
	const local = useWorkspaceQuery({ enabled: !hostId, includeCloud: false });
	const remote = useRemoteHostWorkspacesQuery(hostId ?? "", { enabled: Boolean(hostId) });
	const project = (hostId ? remote.data : local.data)?.find((workspace) => workspace.id === session.workspaceId);
	const bot = project?.identity;
	if (settings?.orchestratorMode !== "v2" || !bot) return null;
	if (project.sessions.find((item) => item.id === parentId)?.kind !== "orchestrator") return null;
	return (
		<nav aria-label={t("common.breadcrumb")} className="flex min-w-0 max-w-48 shrink items-center gap-1 pl-1 pr-1" data-bot-session-crumb="">
			<Button
				type="button"
				variant="quiet"
				size="sm"
				className="min-w-0 shrink gap-2 px-2 text-sm font-medium"
				aria-label={t("bots.sidebar.open", { name: bot.name })}
				title={bot.name}
				onClick={() => void navigate({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: project.id }, search: hostId ? { host: hostId } : {} })}
			>
				<BotMascot color={bot.color} baton={false} size="sm" />
				<span className="min-w-0 truncate">{bot.name}</span>
			</Button>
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
