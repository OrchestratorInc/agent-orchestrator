import { useNavigate } from "@tanstack/react-router";
import { Bot, ChevronRight } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { useBots } from "../../hooks/useBots";
import { useBotsExperience } from "../../hooks/useBotsExperience";
import { useSettings } from "../../hooks/useSettings";
import { useRemoteHostWorkspacesQuery, useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import type { WorkspaceSession } from "../../types/workspace";
import { Button } from "../ui/button";
import { BotMascot } from "./BotMascot";

/**
 * In a session a bot started, the way back to that bot: its face and name,
 * then a chevron before the session's own tab ("Bot 1 › Worker 1"). Nothing
 * for any other session, or while Bots Experience is off.
 */
export function BotSessionCrumb({ botId, ownerName, session }: {
	botId?: string;
	ownerName?: string;
	/** The session itself, for one an Orchestrator V2 orchestrator started: the way back to that orchestrator. */
	session?: WorkspaceSession;
}) {
	// Most sessions have no bot: those read no settings and no bots at all.
	return (
		<>
			{botId ? <BotCrumb botId={botId} /> : session?.parentSessionId ? <OrchestratorCrumb session={session} parentId={session.parentSessionId} /> : null}
			{ownerName ? <OwnerCrumb name={ownerName} /> : null}
		</>
	);
}

/** For a worker whose parent is its project's orchestrator, in Orchestrator V2: that orchestrator's face and name. */
function OrchestratorCrumb({ session, parentId }: { session: WorkspaceSession; parentId: string }) {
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
		<CrumbLink
			name={bot.name}
			color={bot.color}
			onOpen={() => void navigate({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: project.id }, search: hostId ? { host: hostId } : {} })}
		/>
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

function BotCrumb({ botId }: { botId: string }) {
	const enabled = useBotsExperience();
	return enabled ? <Crumb botId={botId} /> : null;
}

function Crumb({ botId }: { botId: string }) {
	const navigate = useNavigate();
	const bot = useBots().data?.find((item) => item.id === botId);
	if (!bot) return null;
	return <CrumbLink name={bot.name} color={bot.color} onOpen={() => void navigate({ to: "/bots/$botId", params: { botId: bot.id } })} />;
}

function CrumbLink({ name, color, onOpen }: { name: string; color: string; onOpen: () => void }) {
	const { t } = useTranslation();
	return (
		// Capped and shrinkable, so a long bot name truncates and the tabs keep their room.
		<nav aria-label={t("common.breadcrumb")} className="flex min-w-0 max-w-48 shrink items-center gap-1 pl-1 pr-1 [-webkit-app-region:no-drag]" data-bot-session-crumb="">
			<Button
				type="button"
				variant="quiet"
				size="sm"
				className="min-w-0 shrink gap-2 px-2 text-sm font-medium"
				aria-label={t("bots.sidebar.open", { name })}
				onClick={onOpen}
			>
				<BotMascot color={color} baton={false} size="sm" />
				<span className="min-w-0 truncate">{name}</span>
			</Button>
			<ChevronRight aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
		</nav>
	);
}
