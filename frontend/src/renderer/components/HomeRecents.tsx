import { useNavigate } from "@tanstack/react-router";
import { type RefObject, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrchestratorMode, type OrchestratorMode } from "../hooks/useOrchestratorMode";
import { useOrchestratorPlaces } from "../hooks/useOrchestratorPlaces";
import { projectAvatarKey, useProjectAvatars } from "../hooks/useProjectAvatars";
import { useSessionShortcut } from "../hooks/useAppShortcut";
import { useSessionMenuAvailable } from "../hooks/useAppMenuCommand";
import { useRemoteWorkspaces, useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { formatTimeCompact } from "../lib/format-time";
import { projectNavigateTarget, sessionNavigateTarget } from "../lib/navigate-to-session";
import { type OrchestratorPlaces, SEPARATE_PLACES } from "../lib/orchestrator-places";
import { getProjectLastOpenedAt, recordProjectOpened } from "../lib/project-history";
import { cn } from "../lib/utils";
import { isOrchestratorSession, isScratchpadWorkspace, newestActiveOrchestrator, type WorkspaceSummary } from "../types/workspace";
import { BotMascot } from "./bots/BotMascot";
import { NAV_ROW_HIGHLIGHT_HOST_CLASS, NavRowHighlight } from "./NavRowHighlight";
import { ProjectIcon } from "./ProjectIcon";
import { isProjectBotWorkspace, projectBotTarget } from "./projectbots/ProjectBotsSidebar";
import { Button } from "./ui/button";
import { Pressable } from "./ui/pressable";

export const HOME_RECENTS_DEFAULT = 3;
export const HOME_RECENTS_MAX = 10;

/** When the project's orchestrator was last used: its orchestrator sessions, or this app opening the project. Workers never count. */
function latestActivity(project: WorkspaceSummary): string {
	return [
		getProjectLastOpenedAt(project.id),
		...project.sessions.filter(isOrchestratorSession).flatMap((session) => [session.lastUserMessageAt, session.createdAt]),
	]
		.filter((timestamp): timestamp is string => Boolean(timestamp))
		.sort()
		.at(-1) ?? "";
}

/** The project shows as a V2 bot (mascot, name, own view); in V1 it is a plain project, as in the sidebar. */
function isBot(project: WorkspaceSummary, mode: OrchestratorMode): boolean {
	return mode === "v2" && isProjectBotWorkspace(project);
}

/**
 * A project's orchestrator, one per project: a V2 bot, or an orchestrator
 * session. Scratchpad and standalone agents have none; workers never count.
 */
function hasOrchestrator(project: WorkspaceSummary, mode: OrchestratorMode): boolean {
	return !isScratchpadWorkspace(project) && (isBot(project, mode) || project.sessions.some(isOrchestratorSession));
}

/** An orchestrator with several places is one row, at the place that runs it. */
function orchestratorRecents(projects: readonly WorkspaceSummary[], mode: OrchestratorMode, places: OrchestratorPlaces) {
	return projects
		.filter((project) => hasOrchestrator(project, mode) && places.homeOf(project) === project)
		.map((project) => ({ project, at: places.placesOf(project).map(latestActivity).sort().at(-1) ?? "" }))
		.sort((left, right) => right.at.localeCompare(left.at));
}

const NO_PROJECTS: readonly WorkspaceSummary[] = [];

/** V1 shows every project by itself. */
function useRecentPlaces(projects: readonly WorkspaceSummary[], mode: OrchestratorMode): OrchestratorPlaces {
	const places = useOrchestratorPlaces(projects);
	return mode === "v2" ? places : SEPARATE_PLACES;
}

/** ⌘⇧O on the new session page: the picked project's orchestrator, else the most recent one, as Home lists them. */
export function useOpenOrchestratorShortcut(projectId: string, hostId?: string) {
	const navigate = useNavigate();
	const mode = useOrchestratorMode();
	const local = useWorkspaceQuery().data ?? NO_PROJECTS;
	const places = useRecentPlaces(local, mode);
	const remote = useRemoteWorkspaces({ enabled: Boolean(hostId) }).data;
	const picked = (hostId ? remote?.filter((project) => project.hostId === hostId) : local)?.find((project) => project.id === projectId);
	const mostRecent = useMemo(() => orchestratorRecents(local, mode, places)[0]?.project, [local, mode, places]);
	const target = picked && hasOrchestrator(picked, mode) ? places.homeOf(picked) : mostRecent;
	useSessionShortcut("open-orchestrator", () => {
		if (!target) return;
		if (isBot(target, mode)) {
			void navigate(projectBotTarget(target));
			return;
		}
		const orchestrator = newestActiveOrchestrator(target.sessions);
		void navigate(orchestrator
			? sessionNavigateTarget(target.id, orchestrator.id, target.hostId)
			: projectNavigateTarget(target.id, target.hostId));
	}, Boolean(target));
	useSessionMenuAvailable("open-orchestrator", Boolean(target));
}

/**
 * Home's recents under the New session composer: each project's orchestrator,
 * most recent first, with its coloured mascot in V2 (the project's avatar in V1). Three show; Show more opens the
 * list in place to ten.
 */
export function HomeRecents() {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const mode = useOrchestratorMode();
	const projects = useWorkspaceQuery().data ?? NO_PROJECTS;
	const places = useRecentPlaces(projects, mode);
	const [expanded, setExpanded] = useState(false);
	const listRef = useRef<HTMLDivElement>(null);
	const recents = useMemo(() => orchestratorRecents(projects, mode, places).slice(0, HOME_RECENTS_MAX), [mode, places, projects]);
	const avatars = useProjectAvatars(useMemo(() => recents.map(({ project }) => project), [recents]));
	useFitColumn(listRef, recents.length > 0);
	if (recents.length === 0) return null;
	const shown = expanded ? recents : recents.slice(0, HOME_RECENTS_DEFAULT);
	// V2 opens the orchestrator's own view; V1's orchestrator lives on its project page.
	const open = (project: WorkspaceSummary) => {
		if (!isBot(project, mode)) {
			void navigate({ to: "/projects/$projectId", params: { projectId: project.id } });
			return;
		}
		// The shell records a visit only for project routes, so the orchestrator view records its own.
		if (!project.hostId) recordProjectOpened(project.id);
		void navigate({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: project.id }, search: project.hostId ? { host: project.hostId } : {} });
	};

	return (
		<div ref={listRef} className="overflow-y-auto pt-3" data-testid="home-recents">
			{shown.map(({ project, at }) => {
				const bot = isBot(project, mode);
				return <Pressable
					key={`${project.hostId ?? ""}:${project.id}`}
					// Host must use NAV_ROW_HIGHLIGHT_HOST_CLASS: the pill owns the fill.
					className={cn("flex w-full items-center gap-3 rounded-lg px-3 py-1 text-muted-foreground", NAV_ROW_HIGHLIGHT_HOST_CLASS)}
					onClick={() => open(project)}
				>
					<NavRowHighlight className="bg-card" />
					<span className="relative z-[1] grid size-8 shrink-0 place-items-center" aria-hidden="true">
						{bot
							? <BotMascot color={project.identity?.color ?? ""} size="sm" />
							: <ProjectIcon avatarUrl={avatars.get(projectAvatarKey(project))} expanded={false} name={project.name} seed={project.path || project.id} />}
					</span>
					<span className="relative z-[1] min-w-0 truncate text-sm font-medium leading-5 text-foreground">
						{bot ? project.identity?.name ?? project.name : project.name}
					</span>
					<span className="relative z-[1] ml-auto shrink-0 text-right text-caption tabular-nums text-muted-foreground">
						{at ? formatTimeCompact(at) : t("home.never")}
					</span>
				</Pressable>;
			})}
			{!expanded && recents.length > HOME_RECENTS_DEFAULT ? (
				<Button className="mt-1 ml-1" size="sm" variant="quiet" onClick={() => setExpanded(true)}>
					{t("home.showMore")}
				</Button>
			) : null}
		</div>
	);
}

/**
 * The composer dock does not scroll, so the list takes only the room its column
 * has left and scrolls within it: the composer and the last row both stay in
 * reach in a short window or under a tall draft.
 */
function useFitColumn(listRef: RefObject<HTMLDivElement | null>, shown: boolean) {
	useLayoutEffect(() => {
		const list = listRef.current;
		const dock = list?.closest<HTMLElement>(".cursor-chat-composer-dock");
		const column = dock?.parentElement;
		if (!list || !dock || !column || typeof ResizeObserver === "undefined") return;
		const fit = () => {
			const style = getComputedStyle(column);
			const others = [...column.children].reduce((sum, child) => (child === dock ? sum : sum + (child as HTMLElement).offsetHeight), 0);
			const room = column.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - others - (dock.offsetHeight - list.offsetHeight);
			list.style.maxHeight = `${Math.max(Math.floor(room), 0)}px`;
		};
		const observer = new ResizeObserver(fit);
		observer.observe(column);
		observer.observe(dock);
		fit();
		return () => observer.disconnect();
	}, [listRef, shown]);
}
