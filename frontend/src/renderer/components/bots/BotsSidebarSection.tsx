import { useNavigate, useRouterState } from "@tanstack/react-router";
import { MoreVertical, Plus, Settings, Trash2 } from "@/components/app-icons";
import { type ReactNode, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useStartBotCreation } from "../../hooks/useBotCreation";
import { type Bot, useBots } from "../../hooks/useBots";
import { useBotsExperience } from "../../hooks/useBotsExperience";
import { useOrchestratorMode } from "../../hooks/useOrchestratorMode";
import { newestActiveOrchestrator, type WorkspaceSummary } from "../../types/workspace";
import { isSessionRowWorking } from "../../lib/session-presentation";
import { savedRemoteHosts, subscribeSavedRemoteHosts } from "../../lib/saved-remote-hosts";
import { cn } from "../../lib/utils";
import { useBotPendingStore } from "../../stores/bot-pending-store";
import { NavRowHighlight } from "../NavRowHighlight";
import { Button } from "../ui/button";
import { dropdownMenuKit, MenuEntries, MenuKitContext, type MenuEntry } from "../menu-model";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "../ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Pressable } from "../ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { BotMascot } from "./BotMascot";
import { BotSettingsDialog } from "./BotSettingsDialog";
import { isProjectBotWorkspace } from "../projectbots/ProjectBotsSidebar";
import { DeleteBotDialog } from "./DeleteBotDialog";

/** What the sidebar's own section header takes, so this section's header matches the others. */
export type BotsSectionHeaderProps = {
	label: string;
	open: boolean;
	onToggle: () => void;
	trailing: ReactNode;
};

const OPEN_STORAGE_KEY = "ao.sidebar.bots-open";

function readOpen(): boolean {
	try {
		return window.localStorage?.getItem(OPEN_STORAGE_KEY) !== "false";
	} catch {
		return true;
	}
}

function saveOpen(open: boolean) {
	try {
		window.localStorage?.setItem(OPEN_STORAGE_KEY, String(open));
	} catch {}
}

type SectionProps = { workspaces?: readonly WorkspaceSummary[]; renderHeader: (props: BotsSectionHeaderProps) => ReactNode };
type RailProps = {
	workspaces: readonly WorkspaceSummary[];
	renderBot: (props: { bot: Pick<Bot, "id" | "name" | "color">; active: boolean; working: boolean; open: () => void }) => ReactNode;
};

function workingHomes(workspaces: readonly WorkspaceSummary[]) {
	const ids = new Set<string>();
	for (const workspace of workspaces) {
		for (const session of workspace.sessions) {
			if (!session.isTerminated && isSessionRowWorking(session)) ids.add(session.id);
		}
	}
	return ids;
}

/**
 * The sidebar's Bots section: one row per bot (mascot in its colour, name,
 * the newest line of its chat and when it came) and the + that starts a new
 * bot. Nothing renders while Bots Experience is off.
 */
export function BotsSidebarSection({ renderHeader, workspaces = [] }: SectionProps) {
	const enabled = useBotsExperience();
	const mode = useOrchestratorMode();
	// In Orchestrator V2 the project list shows every project as its
	// orchestrator, so neither this section nor the old bots show.
	if (mode === "v2") return null;
	if (!enabled) return null;
	return <BotsSection workspaces={workspaces} renderHeader={renderHeader} />;
}

/**
 * The bots as faces only, for the collapsed sidebar rail (Interface v2), each
 * drawn by `renderBot` in the rail's own button. Nothing while Bots is off.
 */
export function BotsSidebarRail({ renderBot, workspaces, remoteWorkspaces }: RailProps & { remoteWorkspaces: readonly WorkspaceSummary[] }) {
	const enabled = useBotsExperience();
	const mode = useOrchestratorMode();
	// In Orchestrator V2 the faces are the projects' orchestrators.
	if (mode === "v2") return <ProjectOrchestratorsRail workspaces={workspaces} remoteWorkspaces={remoteWorkspaces} renderBot={renderBot} />;
	if (!enabled) return null;
	return <BotsRail workspaces={workspaces} renderBot={renderBot} />;
}

function ProjectOrchestratorsRail({ renderBot, workspaces, remoteWorkspaces }: RailProps & { remoteWorkspaces: readonly WorkspaceSummary[] }) {
	const navigate = useNavigate();
	const hosts = useSyncExternalStore(subscribeSavedRemoteHosts, savedRemoteHosts, savedRemoteHosts);
	// The orchestrator whose view is showing, keyed "host:id" (the host empty on this machine).
	const showing = useRouterState({
		select: (state) => {
			const id = /^\/orchestrators\/([^/]+)$/.exec(state.location.pathname)?.[1];
			if (!id) return undefined;
			const host = (state.location.search as { host?: string }).host;
			return `${host ?? ""}:${decodeURIComponent(id)}`;
		},
	});
	return (
		<>
			{[...workspaces, ...remoteWorkspaces].filter(isProjectBotWorkspace).map((workspace) => {
				const key = `${workspace.hostId ?? ""}:${workspace.id}`;
				const session = newestActiveOrchestrator(workspace.sessions);
				return renderBot({
					working: !!session && isSessionRowWorking(session),
					bot: { id: key, name: [workspace.identity?.name ?? workspace.name, hosts.find((host) => host.hostId === workspace.hostId)?.label].filter(Boolean).join(" · "), color: workspace.identity?.color ?? "" },
					active: key === showing,
					open: () => void navigate({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: workspace.id }, search: workspace.hostId ? { host: workspace.hostId } : {} }),
				});
			})}
		</>
	);
}

function BotsRail({ renderBot, workspaces }: RailProps) {
	const navigate = useNavigate();
	const bots = useBots();
	const homes = workingHomes(workspaces);
	// A bot being deleted leaves the rail, as its sidebar row turns into a status row.
	const deleting = useBotPendingStore((state) => state.deleting);
	const activeBotId = useRouterState({
		select: (state) => /^\/bots\/([^/]+)$/.exec(state.location.pathname)?.[1],
	});
	return <>{(bots.data ?? []).filter((bot) => !deleting[bot.id]).map((bot) => renderBot({ bot, working: homes.has(bot.homeSessionId ?? ""), active: bot.id === activeBotId, open: () => void navigate({ to: "/bots/$botId", params: { botId: bot.id } }) }))}</>;
}

function BotsSection({ renderHeader, workspaces = [] }: SectionProps) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(readOpen);
	const bots = useBots();
	const homes = workingHomes(workspaces);
	const { start } = useStartBotCreation();
	const activeBotId = useRouterState({
		select: (state) => /^\/bots\/([^/]+)$/.exec(state.location.pathname)?.[1],
	});
	const list = bots.data ?? [];

	return (
		<div
			// min-w-0: the sidebar lays its sections out in a grid, and a long last
			// message would otherwise widen the whole column past the sidebar.
			className="sidebar-expanded-chrome mb-2 flex min-h-0 min-w-0 shrink-0 flex-col group-data-[collapsible=icon]:hidden"
			data-bots-section=""
		>
			<div className="shrink-0">
				{renderHeader({
					label: t("bots.sidebar.title"),
					open,
					onToggle: () => {
						setOpen(!open);
						saveOpen(!open);
					},
					trailing: (
						<Tooltip>
							<TooltipTrigger asChild>
								<span className="inline-flex">
									<Button
										size="icon-xs"
										variant="quiet"
										data-telemetry-id="sidebar.new_bot"
										aria-label={t("bots.palette.new")}
										className="sidebar-icon-action [&_svg]:size-icon-sm"
										onClick={() => void start()}
										type="button"
									>
										<Plus aria-hidden="true" />
									</Button>
								</span>
							</TooltipTrigger>
							<TooltipContent>{t("bots.palette.new")}</TooltipContent>
						</Tooltip>
					),
				})}
			</div>
			{open && list.length > 0 ? (
				<ul className="flex flex-col gap-0.5 py-0.5" data-testid="sidebar-bots-list">
					{list.map((bot) => (
						<BotRow working={homes.has(bot.homeSessionId ?? "")} key={bot.id} bot={bot} active={bot.id === activeBotId} />
					))}
				</ul>
			) : null}
		</div>
	);
}

/** A bot on its way out: its look and name with what is happening, not clickable. */
function PendingBotRow({ name, color, status }: { name: string; color: string; status: string }) {
	return (
		<li aria-busy="true" aria-label={`${name}: ${status}`} className="flex h-8 items-center gap-2 rounded-lg px-2.5 text-muted-foreground opacity-60" data-bot-row-pending="">
			<BotMascot sidebar color={color} size="xs" />
			<span className="min-w-0 truncate text-sm font-medium">{name}</span>
			<span className="ml-auto shrink-0 text-caption text-passive">{status}</span>
		</li>
	);
}

function BotRow({ bot, active, working }: { bot: Bot; active: boolean; working: boolean }) {
	const { t } = useTranslation();
	const deleting = useBotPendingStore((state) => Boolean(state.deleting[bot.id]));
	if (deleting) return <PendingBotRow name={bot.name} color={bot.color} status={t("bots.delete.busy")} />;
	return <LiveBotRow working={working} bot={bot} active={active} />;
}

function LiveBotRow({ bot, active, working }: { bot: Bot; active: boolean; working: boolean }) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const [confirming, setConfirming] = useState(false);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [menuOpen, setMenuOpen] = useState(false);
	// The ⋮ button and right-click show these same rows, as a project row's do.
	const menuEntries: MenuEntry[] = [
		{
			kind: "item",
			id: "settings",
			icon: <Settings aria-hidden="true" />,
			label: t("bots.settings.open"),
			onSelect: () => setSettingsOpen(true),
		},
		{
			kind: "item",
			id: "delete",
			icon: <Trash2 aria-hidden="true" />,
			label: t("bots.delete.action"),
			destructive: true,
			onSelect: () => setConfirming(true),
		},
	];

	return (
		<li>
			<ContextMenu>
				<ContextMenuTrigger asChild>
					<div
						className={cn(
							"group/bot-row group/nav-row relative flex w-full items-center rounded-lg text-muted-foreground hover:text-foreground",
							active && "text-foreground",
						)}
						data-bot-row=""
					>
						<NavRowHighlight active={active} />
						<Pressable
							aria-current={active ? "page" : undefined}
							aria-label={t("bots.sidebar.open", { name: bot.name })}
							data-telemetry-id="sidebar.bot_row"
							className="relative z-[1] flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 text-left outline-hidden focus-visible:ring-2 focus-visible:ring-sidebar-ring group-hover/bot-row:pr-9 group-focus-within/bot-row:pr-9"
							onClick={() => void navigate({ to: "/bots/$botId", params: { botId: bot.id } })}
							type="button"
						>
							<BotMascot sidebar working={working} color={bot.color} size="xs" />
							<span className="min-w-0 flex-1 truncate text-sm font-medium">{bot.name}</span>
						</Pressable>
						{/* The row's actions, outside its navigation surface: shown on hover or
						    focus (and while open) without moving the label. */}
						<div
							className={cn(
								"absolute inset-y-0 right-1 z-[1] flex items-center opacity-0 group-hover/bot-row:opacity-100 group-focus-within/bot-row:opacity-100",
								menuOpen && "opacity-100",
							)}
							data-bot-actions=""
						>
							<DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
								<DropdownMenuTrigger asChild>
									<Button
										size="icon-xs"
										variant="quiet"
										data-telemetry-id="sidebar.bot_menu"
										aria-label={t("bots.sidebar.actions", { name: bot.name })}
										className="sidebar-icon-action [&_svg]:size-icon-sm"
										type="button"
									>
										<MoreVertical aria-hidden="true" />
									</Button>
								</DropdownMenuTrigger>
								<DropdownMenuContent side="right" align="start" className="min-w-44">
									<MenuKitContext.Provider value={dropdownMenuKit}>
										<MenuEntries entries={menuEntries} />
									</MenuKitContext.Provider>
								</DropdownMenuContent>
							</DropdownMenu>
						</div>
					</div>
				</ContextMenuTrigger>
				<ContextMenuContent className="w-48">
					<MenuEntries entries={menuEntries} />
				</ContextMenuContent>
			</ContextMenu>
			<DeleteBotDialog bot={bot} open={confirming} onOpenChange={setConfirming} />
			<BotSettingsDialog bot={bot} open={settingsOpen} onOpenChange={setSettingsOpen} />
		</li>
	);
}
