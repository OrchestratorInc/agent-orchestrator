import { useNavigate, useRouterState } from "@tanstack/react-router";
import { type ReactNode, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useRemoteHosts } from "../../hooks/useRemoteHosts";
import { useRemoteWorkspaces, useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { cn } from "../../lib/utils";
import { isScratchpadWorkspace, type WorkspaceSummary } from "../../types/workspace";
import type { BotsSectionHeaderProps } from "../bots/BotsSidebarSection";
import { BotMascot } from "../bots/BotMascot";
import { NavRowHighlight } from "../NavRowHighlight";
import { Pressable } from "../ui/pressable";

/** A project V2 shows as a bot: a local or self-hosted one whose daemon knows bots. Cloud projects stay projects. */
export function isProjectBotWorkspace(workspace: WorkspaceSummary): boolean {
	return Boolean(workspace.identity) && !isScratchpadWorkspace(workspace) && workspace.kind !== "cloud";
}

export type ProjectBotEntry = {
	/** Unique across hosts: the project id, prefixed by its host when remote. */
	key: string;
	projectId: string;
	hostId?: string;
	hostLabel?: string;
	name: string;
	color: string;
};

/**
 * Every project V2 shows as a bot, local first, then each self-hosted host's.
 * `outdatedHosts` are connected hosts whose daemon predates V2: their projects
 * stay in the project list until the host updates.
 */
export function useProjectBots(): { bots: ProjectBotEntry[]; outdatedHosts: string[] } {
	const local = useWorkspaceQuery({ includeCloud: false });
	const remote = useRemoteWorkspaces();
	const { hosts } = useRemoteHosts();
	return useMemo(() => {
		const labels = new Map(hosts.map((host) => [host.hostId, host.label]));
		const bots: ProjectBotEntry[] = [];
		for (const workspace of local.data ?? []) {
			if (!isProjectBotWorkspace(workspace) || !workspace.identity) continue;
			bots.push({ key: workspace.id, projectId: workspace.id, name: workspace.identity.name, color: workspace.identity.color });
		}
		const outdated = new Set<string>();
		for (const workspace of remote.data ?? []) {
			const hostId = workspace.hostId;
			if (!hostId || isScratchpadWorkspace(workspace)) continue;
			if (!workspace.identity) {
				outdated.add(labels.get(hostId) ?? hostId);
				continue;
			}
			bots.push({ key: `${hostId}:${workspace.id}`, projectId: workspace.id, hostId, hostLabel: labels.get(hostId) ?? hostId, name: workspace.identity.name, color: workspace.identity.color });
		}
		return { bots, outdatedHosts: [...outdated] };
	}, [hosts, local.data, remote.data]);
}

function useActiveProjectBot(): string | undefined {
	return useRouterState({
		select: (state) => {
			const id = /^\/bots\/([^/]+)$/.exec(state.location.pathname)?.[1];
			if (!id) return undefined;
			const host = (state.location.search as { host?: string }).host;
			return host ? `${host}:${id}` : id;
		},
	});
}

function useOpenProjectBot() {
	const navigate = useNavigate();
	return (bot: ProjectBotEntry) => void navigate({ to: "/bots/$botId", params: { botId: bot.projectId }, search: bot.hostId ? { host: bot.hostId } : {} });
}

const OPEN_STORAGE_KEY = "ao.sidebar.project-bots-open";

function readOpen(): boolean {
	try {
		return window.localStorage?.getItem(OPEN_STORAGE_KEY) !== "false";
	} catch {
		return true;
	}
}

/** The sidebar's Bots section in V2: one row per project, as its bot. */
export function ProjectBotsSection({ renderHeader }: { renderHeader: (props: BotsSectionHeaderProps) => ReactNode }) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(readOpen);
	const { bots, outdatedHosts } = useProjectBots();
	const active = useActiveProjectBot();
	const openBot = useOpenProjectBot();
	return (
		<div className="sidebar-expanded-chrome mb-2 flex min-h-0 min-w-0 shrink-0 flex-col group-data-[collapsible=icon]:hidden" data-project-bots-section="">
			<div className="shrink-0">
				{renderHeader({
					label: t("bots.sidebar.title"),
					open,
					onToggle: () => {
						setOpen(!open);
						try {
							window.localStorage?.setItem(OPEN_STORAGE_KEY, String(!open));
						} catch {}
					},
					trailing: null,
				})}
			</div>
			{open ? (
				<ul className="flex flex-col gap-0.5 py-0.5" data-testid="sidebar-project-bots-list">
					{bots.map((bot) => (
						<li key={bot.key}>
							<div className={cn("group/nav-row relative flex w-full items-center rounded-lg text-muted-foreground hover:text-foreground", active === bot.key && "text-foreground")}>
								<NavRowHighlight active={active === bot.key} />
								<Pressable
									aria-current={active === bot.key ? "page" : undefined}
									aria-label={t("bots.sidebar.open", { name: bot.name })}
									data-telemetry-id="sidebar.project_bot_row"
									className="relative z-[1] flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 text-left outline-hidden focus-visible:ring-2 focus-visible:ring-sidebar-ring"
									onClick={() => openBot(bot)}
									type="button"
								>
									<BotMascot color={bot.color} baton={false} size="xs" />
									<span className="min-w-0 flex-1 truncate text-sm font-medium">{bot.name}</span>
									{bot.hostLabel ? <span className="max-w-24 shrink-0 truncate text-caption text-passive">{bot.hostLabel}</span> : null}
								</Pressable>
							</div>
						</li>
					))}
					{outdatedHosts.map((host) => (
						<li key={host} className="flex h-8 items-center px-2.5 text-caption text-passive">{t("projectBots.hostNeedsUpdate", { host })}</li>
					))}
				</ul>
			) : null}
		</div>
	);
}

/** The bots as faces for the collapsed rail in V2. */
export function ProjectBotsRail({ renderBot }: { renderBot: (props: { bot: { id: string; name: string; color: string }; active: boolean; open: () => void }) => ReactNode }) {
	const { bots } = useProjectBots();
	const active = useActiveProjectBot();
	const openBot = useOpenProjectBot();
	return <>{bots.map((bot) => renderBot({ bot: { id: bot.key, name: bot.name, color: bot.color }, active: active === bot.key, open: () => openBot(bot) }))}</>;
}
