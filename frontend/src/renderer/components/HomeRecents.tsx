import { useNavigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrchestratorMode } from "../hooks/useOrchestratorMode";
import { useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { formatTimeCompact } from "../lib/format-time";
import { getProjectLastOpenedAt } from "../lib/project-history";
import { cn } from "../lib/utils";
import { isOrchestratorSession, isScratchpadWorkspace, type WorkspaceSummary } from "../types/workspace";
import { BotMascot } from "./bots/BotMascot";
import { NAV_ROW_HIGHLIGHT_HOST_CLASS, NavRowHighlight } from "./NavRowHighlight";
import { isProjectBotWorkspace } from "./projectbots/ProjectBotsSidebar";
import { Button } from "./ui/button";
import { Pressable } from "./ui/pressable";

export const HOME_RECENTS_DEFAULT = 3;
export const HOME_RECENTS_MAX = 10;

function latestActivity(project: WorkspaceSummary): string {
	return [
		getProjectLastOpenedAt(project.id),
		...project.sessions.flatMap((session) => [session.lastUserMessageAt, session.createdAt]),
	]
		.filter((timestamp): timestamp is string => Boolean(timestamp))
		.sort()
		.at(-1) ?? "";
}

/** A project's orchestrator, one per project. Scratchpad and standalone agents have none; workers never count. */
function hasOrchestrator(project: WorkspaceSummary): boolean {
	return !isScratchpadWorkspace(project) && (isProjectBotWorkspace(project) || project.sessions.some(isOrchestratorSession));
}

/**
 * Home's recents under the New session composer: each project's orchestrator,
 * most recent first, with its coloured mascot. Three show; Show more opens the
 * list in place to ten.
 */
export function HomeRecents() {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const mode = useOrchestratorMode();
	const projects = useWorkspaceQuery().data;
	const [expanded, setExpanded] = useState(false);
	const recents = useMemo(
		() => (projects ?? [])
			.filter(hasOrchestrator)
			.map((project) => ({ project, at: latestActivity(project) }))
			.sort((left, right) => right.at.localeCompare(left.at))
			.slice(0, HOME_RECENTS_MAX),
		[projects],
	);
	if (recents.length === 0) return null;
	const shown = expanded ? recents : recents.slice(0, HOME_RECENTS_DEFAULT);
	// V2 opens the orchestrator's own view; V1's orchestrator lives on its project page.
	const open = (project: WorkspaceSummary) => void (mode === "v2" && isProjectBotWorkspace(project)
		? navigate({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: project.id }, search: project.hostId ? { host: project.hostId } : {} })
		: navigate({ to: "/projects/$projectId", params: { projectId: project.id } }));

	return (
		<div className="pt-3" data-testid="home-recents">
			{shown.map(({ project, at }) => (
				<Pressable
					key={`${project.hostId ?? ""}:${project.id}`}
					// Host must use NAV_ROW_HIGHLIGHT_HOST_CLASS: the pill owns the fill.
					className={cn("flex w-full items-center gap-3 rounded-lg px-3 py-1 text-muted-foreground", NAV_ROW_HIGHLIGHT_HOST_CLASS)}
					onClick={() => open(project)}
				>
					<NavRowHighlight className="bg-card" />
					<span className="relative z-[1] grid size-8 shrink-0 place-items-center" aria-hidden="true">
						<BotMascot color={project.identity?.color ?? ""} size="sm" />
					</span>
					<span className="relative z-[1] min-w-0 truncate text-sm font-medium leading-5 text-foreground">
						{project.identity?.name ?? project.name}
					</span>
					<span className="relative z-[1] ml-auto shrink-0 text-right text-caption tabular-nums text-muted-foreground">
						{at ? formatTimeCompact(at) : t("home.never")}
					</span>
				</Pressable>
			))}
			{!expanded && recents.length > HOME_RECENTS_DEFAULT ? (
				<Button className="mt-1 ml-1" size="sm" variant="quiet" onClick={() => setExpanded(true)}>
					{t("home.showMore")}
				</Button>
			) : null}
		</div>
	);
}
