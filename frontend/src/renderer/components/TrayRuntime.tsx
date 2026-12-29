import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { useCloudMeUserId } from "../hooks/useCloudMeUserId";
import { useOrchestratorMode } from "../hooks/useOrchestratorMode";
import type { RemoteHost } from "../hooks/useRemoteHosts";
import { useWorkspaceTraySessions } from "../hooks/useWorkspaceQuery";
import { aoBridge } from "../lib/bridge";
import { orderedSidebarProjects } from "../lib/sidebar-order";
import { trayMascotIcon, trayStayAwakeIcons } from "../lib/tray-mascot-icon";
import { useSidebarOrderStore } from "../stores/sidebar-order-store";
import { useSidebarViewStore } from "../stores/sidebar-view-store";
import { useResolvedTheme, useUiStore } from "../stores/ui-store";
import type { WorkspaceSummary } from "../types/workspace";
import { orchestratorSidebarLayout, projectBotTarget, sidebarOrchestrators } from "./projectbots/ProjectBotsSidebar";
import type { TrayOrchestratorEntry, TrayStayAwakeIcons } from "../../shared/tray";

type TrayBot = { projectId: string; hostId?: string; name: string; look: string };

const NO_WORKSPACES: WorkspaceSummary[] = [];

/** The orchestrators in the order the sidebar lists them: pinned first, then each place's. Empty in V1. */
function useTrayBots(workspaces: readonly WorkspaceSummary[], remoteWorkspaces: readonly WorkspaceSummary[], remoteHosts: readonly RemoteHost[]): TrayBot[] {
	const mode = useOrchestratorMode();
	const projectOrder = useSidebarOrderStore((state) => state.projectOrder);
	const pinnedProjectIds = useSidebarOrderStore((state) => state.pinnedProjectIds);
	const orchestratorProjectIds = useSidebarViewStore((state) => state.orchestratorProjectIds);
	const orchestratorOrder = useSidebarViewStore((state) => state.orchestratorOrder);
	const orchestratorSort = useSidebarViewStore((state) => state.orchestratorSort);
	const orchestratorActivityAt = useSidebarViewStore((state) => state.orchestratorActivityAt);
	const pinnedOrchestratorIds = useSidebarViewStore((state) => state.pinnedOrchestratorIds);
	const placeOrder = useSidebarViewStore((state) => state.placeOrder);
	const cloudUserId = useCloudMeUserId();
	return useMemo(() => {
		if (mode !== "v2") return [];
		const projects = orderedSidebarProjects(workspaces, projectOrder, pinnedProjectIds);
		const sorted = sidebarOrchestrators(projects, remoteWorkspaces, { orchestratorProjectIds, orchestratorOrder, orchestratorSort, orchestratorActivityAt, pinnedOrchestratorIds, cloudUserId });
		const layout = orchestratorSidebarLayout(sorted, pinnedOrchestratorIds, remoteHosts, placeOrder);
		const hostLabels = new Map(remoteHosts.map((host) => [host.hostId, host.label]));
		return [...layout.pinned, ...layout.places.flatMap((place) => place.projects)].map((bot) => ({
			projectId: bot.id,
			hostId: bot.hostId,
			name: [bot.identity.name || bot.name, bot.hostId ? hostLabels.get(bot.hostId) : undefined].filter(Boolean).join(" · "),
			look: bot.identity.color,
		}));
	}, [cloudUserId, mode, orchestratorActivityAt, orchestratorOrder, orchestratorProjectIds, orchestratorSort, pinnedOrchestratorIds, pinnedProjectIds, placeOrder, projectOrder, remoteHosts, remoteWorkspaces, workspaces]);
}

export function TrayRuntime({ workspaces = NO_WORKSPACES, remoteWorkspaces = NO_WORKSPACES, remoteHosts = [] }: {
	workspaces?: readonly WorkspaceSummary[];
	remoteWorkspaces?: readonly WorkspaceSummary[];
	remoteHosts?: readonly RemoteHost[];
}) {
	const sessions = useWorkspaceTraySessions().data ?? [];
	const navigate = useNavigate();
	const theme = useResolvedTheme();
	const themeStyle = useUiStore((state) => state.themeStyle);
	const bots = useTrayBots(workspaces, remoteWorkspaces, remoteHosts);
	const botsKey = JSON.stringify(bots);
	const [orchestrators, setOrchestrators] = useState<TrayOrchestratorEntry[]>([]);
	const [stayAwakeIcons, setStayAwakeIcons] = useState<TrayStayAwakeIcons>();

	useEffect(() => {
		let current = true;
		const listed: TrayBot[] = JSON.parse(botsKey);
		void Promise.all(listed.map(async ({ look, ...bot }) => ({ ...bot, icon: await trayMascotIcon(look) }))).then((next) => {
			if (current) setOrchestrators(next);
		});
		return () => {
			current = false;
		};
	}, [botsKey, theme, themeStyle]);

	useEffect(() => {
		let current = true;
		void trayStayAwakeIcons().then((icons) => {
			if (current) setStayAwakeIcons(icons);
		});
		return () => {
			current = false;
		};
	}, [theme, themeStyle]);

	const lastPushed = useRef<string | null>(null);
	const orchestratorsKey = useMemo(() => JSON.stringify(orchestrators), [orchestrators]);
	const serialized = `${JSON.stringify(sessions)}\n${orchestratorsKey}\n${stayAwakeIcons?.off.x2 ?? ""}`;
	useEffect(() => {
		if (lastPushed.current === serialized) return;
		lastPushed.current = serialized;
		aoBridge.tray.setAttentionState({ sessions, orchestrators, stayAwakeIcons });
	}, [orchestrators, serialized, sessions, stayAwakeIcons]);

	useEffect(() => {
		return aoBridge.tray.onOpenOrchestrator((target) => {
			if (useUiStore.getState().settingsModal) useUiStore.getState().leaveSettings();
			void navigate(projectBotTarget({ id: target.projectId, hostId: target.hostId }));
		});
	}, [navigate]);

	return null;
}
