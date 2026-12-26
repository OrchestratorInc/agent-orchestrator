import { Plus } from "@/components/app-icons";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cacheAgentReadiness, ensureAgentReadiness, useAgentReadinessQuery, type AgentReadinessSnapshot } from "../hooks/useAgentReadinessQuery";
import { agentLabelCompare, agentUsageCompare, DEFAULT_AGENT_PRIORITY_RANK } from "../lib/agent-select-options";
import { LOCAL_HOST } from "../lib/hosts";
import { isMacPlatform, isWindowsPlatform } from "../lib/platform";
import { useTerminalShells } from "../hooks/useTerminalShells";
import { useTerminalShellStore } from "../stores/terminal-shell-store";
import type { WorkspaceSession } from "../types/workspace";
import { AgentAvatar, preloadAgentLogo } from "./AgentAvatar";
import { prefetchSessionsMenu, SessionMenuItem, SessionsSubmenu, useRecentMenuSessions } from "./SessionsSubmenu";
import { Button } from "./ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger, useShortcutKeys } from "./ui/tooltip";

const INLINE_COUNT = 5;
const CHAT_ONLY_AGENTS = new Set(["unreal-agent", "docker-agent"]);

function terminalAgents(agents: readonly AgentReadinessSnapshot[] | undefined): AgentReadinessSnapshot[] {
	const priority = (agent: AgentReadinessSnapshot) => DEFAULT_AGENT_PRIORITY_RANK.get(agent.id) ?? Number.MAX_SAFE_INTEGER;
	return (agents ?? [])
		.filter((agent) => agent.installation.state === "installed" && !CHAT_ONLY_AGENTS.has(agent.id))
		.sort((a, b) => agentUsageCompare(a, b) || priority(a) - priority(b) || agentLabelCompare(a, b));
}

const checkedHosts = new Set<string>();

// Re-checks which agents are installed once per host per app run, so the menu lists only agents that are there.
function checkInstalledAgentsOnce(queryClient: QueryClient, hostId: string | undefined): void {
	const key = hostId ?? LOCAL_HOST;
	if (checkedHosts.has(key)) return;
	checkedHosts.add(key);
	ensureAgentReadiness([], "display", hostId)
		.then((next) => cacheAgentReadiness(queryClient, next, hostId))
		.catch(() => checkedHosts.delete(key));
}

const AGENT_SHELLS = new Set(["bash", "zsh", "sh", "fish"]);
const WINDOWS_AGENT_SHELLS = new Set(["bash", "sh", "pwsh", "powershell", "cmd"]);

function shellStartsAgents(shellPath: string | undefined, windows: boolean): boolean {
	const path = shellPath?.trim().toLowerCase().replaceAll("/", "\\") ?? "";
	const name = path.split("\\").at(-1)?.replace(/\.exe$/, "");
	if (!name) return true;
	if (windows && name === "bash" && path.includes("\\system32\\")) return false;
	return (windows ? WINDOWS_AGENT_SHELLS : AGENT_SHELLS).has(name);
}

// A remote host's shell is unknown here, so its daemon decides.
function useOfferAgents(hostId: string | undefined, enabled: boolean): boolean {
	const local = enabled && (!hostId || hostId === LOCAL_HOST);
	const preference = useTerminalShellStore((state) => state.preference);
	const preferenceLoaded = useTerminalShellStore((state) => state.loaded);
	const loadPreference = useTerminalShellStore((state) => state.load);
	useEffect(() => {
		if (local) void loadPreference();
	}, [loadPreference, local]);
	const catalog = useTerminalShells({ enabled: local && preference.kind === "auto" });
	if (!enabled) return false;
	if (!local) return true;
	if (!preferenceLoaded) return false;
	const windows = isWindowsPlatform();
	switch (preference.kind) {
		case "auto":
			return !catalog.isPending && shellStartsAgents(catalog.data?.default?.path, windows);
		case "custom":
			return shellStartsAgents(preference.path, windows);
		case "wsl":
			return false;
		default:
			return true;
	}
}

// Mounted only while the menu is open, and fixed at that moment, so nothing in it moves while it is open.
function NewTabMenuItems({ liveAgents, sessionId, onOpenAgent, onOpenSession }: {
	liveAgents: AgentReadinessSnapshot[];
	sessionId: string;
	onOpenAgent: (agentId: string) => void;
	onOpenSession: (session: WorkspaceSession) => void;
}) {
	const { t } = useTranslation();
	const liveRecent = useRecentMenuSessions([sessionId], INLINE_COUNT);
	const [agents] = useState(liveAgents);
	const [recent] = useState(liveRecent);
	const inlineAgents = agents.length > INLINE_COUNT + 1 ? agents.slice(0, INLINE_COUNT) : agents;
	const moreAgents = agents.length > INLINE_COUNT + 1 ? agents.slice(INLINE_COUNT).sort(agentLabelCompare) : [];
	const agentItem = (agent: AgentReadinessSnapshot) => (
		<DropdownMenuItem data-new-tab-agent={agent.id} key={agent.id} onSelect={() => onOpenAgent(agent.id)}>
			<AgentAvatar className="size-icon-sm" decorative provider={agent.id} />
			<span className="min-w-0 flex-1 truncate">{agent.label}</span>
		</DropdownMenuItem>
	);
	return (
		<>
			{agents.length > 0 ? <DropdownMenuSeparator /> : null}
			{inlineAgents.map(agentItem)}
			{moreAgents.length > 0 ? (
				<DropdownMenuSub>
					<DropdownMenuSubTrigger>
						<span className="truncate">{t("newTabMenu.moreAgents")}</span>
					</DropdownMenuSubTrigger>
					<DropdownMenuSubContent className="menu-keeps-icons max-h-96 min-w-48 overflow-y-auto" data-browser-native-overlay="true">
						{moreAgents.map(agentItem)}
					</DropdownMenuSubContent>
				</DropdownMenuSub>
			) : null}
			{recent.length > 0 ? <DropdownMenuSeparator /> : null}
			{recent.map((session) => <SessionMenuItem key={session.id} onOpen={onOpenSession} session={session} />)}
			<SessionsSubmenu exclude={[sessionId]} label={t("newTabMenu.moreSessions")} onOpen={onOpenSession} testId="center-sessions-menu" />
		</>
	);
}

export function CenterNewTabMenu({ hostId, offerAgents, sessionId, terminalError, onNewTerminal, onOpenAgent, onOpenSession }: {
	hostId?: string;
	offerAgents: boolean;
	sessionId: string;
	terminalError?: string;
	onNewTerminal: () => void;
	onOpenAgent: (agentId: string) => void;
	onOpenSession: (session: WorkspaceSession) => void;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const prefetch = () => prefetchSessionsMenu(queryClient);
	const terminalKeys = useShortcutKeys("new-shell-terminal");
	const offer = useOfferAgents(hostId, offerAgents);
	const readiness = useAgentReadinessQuery(offer, hostId);
	useEffect(() => {
		if (offer) checkInstalledAgentsOnce(queryClient, hostId);
	}, [hostId, offer, queryClient]);
	const liveAgents = useMemo(() => (offer ? terminalAgents(readiness.data?.agents) : []), [offer, readiness.data?.agents]);
	useEffect(() => {
		for (const agent of liveAgents) preloadAgentLogo(agent.id);
	}, [liveAgents]);
	return (
		<DropdownMenu>
			<Tooltip>
				<DropdownMenuTrigger asChild onFocus={prefetch} onPointerDown={prefetch} onPointerEnter={prefetch}>
					<TooltipTrigger asChild>
						<Button
							aria-label={t("browser.newTab")}
							data-telemetry-id="tab.new"
							data-terminal-focus-handoff="true"
							size="icon-sm"
							type="button"
							variant="quiet"
						>
							<Plus aria-hidden="true" className="size-icon-sm" />
						</Button>
					</TooltipTrigger>
				</DropdownMenuTrigger>
				<TooltipContent side="bottom">{terminalError ?? t("browser.newTab")}</TooltipContent>
			</Tooltip>
			<DropdownMenuContent align="start" className="menu-keeps-icons min-w-56 max-w-72" data-browser-native-overlay="true" data-testid="center-tab-menu">
				<DropdownMenuItem data-testid="center-tab-menu-terminal" onSelect={onNewTerminal}>
					<span className="truncate">{t("terminal.new")}</span>
					{terminalKeys && !terminalError ? <DropdownMenuShortcut aria-hidden="true">{terminalKeys.join(isMacPlatform() ? "" : "+")}</DropdownMenuShortcut> : null}
				</DropdownMenuItem>
				<NewTabMenuItems liveAgents={liveAgents} onOpenAgent={onOpenAgent} onOpenSession={onOpenSession} sessionId={sessionId} />
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
