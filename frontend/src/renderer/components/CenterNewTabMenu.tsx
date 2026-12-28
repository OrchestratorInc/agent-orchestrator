import { Plus } from "@/components/app-icons";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { useTranslation } from "react-i18next";
import { cacheAgentReadiness, ensureAgentReadiness, useAgentReadinessQuery, type AgentReadinessSnapshot } from "../hooks/useAgentReadinessQuery";
import { agentLabelCompare, agentUsageCompare, DEFAULT_AGENT_PRIORITY_RANK } from "../lib/agent-select-options";
import { LOCAL_HOST } from "../lib/hosts";
import type { SplitSide } from "../lib/pane-split";
import { isMacPlatform, isWindowsPlatform } from "../lib/platform";
import { useChatUnavailableAgents } from "../hooks/useChatUnavailableAgents";
import { useSettings } from "../hooks/useSettings";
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
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger, useShortcutKeys } from "./ui/tooltip";

const INLINE_COUNT = 5;
export const CHAT_ONLY_AGENTS: ReadonlySet<string> = new Set(["unreal-agent", "docker-agent"]);

function installedAgents(agents: readonly AgentReadinessSnapshot[] | undefined): AgentReadinessSnapshot[] {
	const priority = (agent: AgentReadinessSnapshot) => DEFAULT_AGENT_PRIORITY_RANK.get(agent.id) ?? Number.MAX_SAFE_INTEGER;
	return (agents ?? [])
		.filter((agent) => agent.installation.state === "installed")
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

const NO_AGENTS: readonly string[] = [];

/** The agents that can start a chat on the host. Empty until its daemon has said which. */
function useChatAgents(hostId: string | undefined, enabled: boolean): (agent: AgentReadinessSnapshot) => boolean {
	const harnesses: readonly string[] = useSettings(hostId, enabled).settings?.chatHarnesses ?? NO_AGENTS;
	const unavailable = useChatUnavailableAgents(harnesses, hostId, enabled && harnesses.length > 0);
	return useCallback(
		(agent) => enabled && harnesses.includes(agent.id) && unavailable?.has(agent.id) === false && agent.authentication.state !== "unauthorized",
		[enabled, harnesses, unavailable],
	);
}

// Mounted only while the menu is open, and fixed at that moment, so nothing in it moves while it is open.
function NewTabMenuItems({ liveAgents, sessionId, onOpenAgent, onOpenSession }: {
	liveAgents: AgentReadinessSnapshot[];
	sessionId: string;
	onOpenAgent: (agent: AgentReadinessSnapshot) => void;
	onOpenSession: (session: WorkspaceSession) => void;
}) {
	const { t } = useTranslation();
	const liveRecent = useRecentMenuSessions([sessionId], INLINE_COUNT);
	const [agents] = useState(liveAgents);
	const [recent] = useState(liveRecent);
	const inlineAgents = agents.length > INLINE_COUNT + 1 ? agents.slice(0, INLINE_COUNT) : agents;
	const moreAgents = agents.length > INLINE_COUNT + 1 ? agents.slice(INLINE_COUNT).sort(agentLabelCompare) : [];
	const agentItem = (agent: AgentReadinessSnapshot) => (
		<DropdownMenuItem data-new-tab-agent={agent.id} key={agent.id} onSelect={() => onOpenAgent(agent)}>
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

/**
 * The center strip's new-tab menu. ⌘D and ⌘⇧D open it through `openerRef` with
 * a side, and what is picked then opens on that side of the focused pane
 * instead of as a tab.
 */
export function CenterNewTabMenu({ hostId, offerAgents, openerRef, sessionId, terminalError, onNewTerminal, onOpenAgent, onOpenChat, onOpenSession }: {
	hostId?: string;
	offerAgents: boolean;
	openerRef?: MutableRefObject<((side: SplitSide) => void) | null>;
	sessionId: string;
	terminalError?: string;
	onNewTerminal: (side?: SplitSide) => void;
	onOpenAgent: (agentId: string, side?: SplitSide) => void;
	/** Opens a chat with an agent that has one; `terminal` tells whether it could open in a terminal instead. */
	onOpenChat: (agent: { id: string; label: string }, terminal: boolean, side?: SplitSide) => void;
	onOpenSession: (session: WorkspaceSession, side?: SplitSide) => void;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const sideRef = useRef<SplitSide | undefined>(undefined);
	const [splitSide, setSplitSide] = useState<SplitSide | undefined>(undefined);
	// Where the keyboard was before ⌘D, so Escape puts it back there rather than on the + button.
	const returnFocusRef = useRef<HTMLElement | null>(null);
	const pickedRef = useRef(false);
	useEffect(() => {
		if (!openerRef) return;
		openerRef.current = (side) => {
			sideRef.current = side;
			setSplitSide(side);
			pickedRef.current = false;
			returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
			prefetchSessionsMenu(queryClient);
			setOpen(true);
		};
		return () => {
			openerRef.current = null;
		};
	});
	const onOpenChange = (next: boolean) => {
		setOpen(next);
		if (next && !sideRef.current) returnFocusRef.current = null;
		if (next && !sideRef.current) setSplitSide(undefined);
	};
	const openTerminal = () => {
		pickedRef.current = true;
		onNewTerminal(sideRef.current);
	};
	const openAgent = (agent: AgentReadinessSnapshot) => {
		pickedRef.current = true;
		if (hasChat(agent)) onOpenChat({ id: agent.id, label: agent.label }, offer && !CHAT_ONLY_AGENTS.has(agent.id), sideRef.current);
		else onOpenAgent(agent.id, sideRef.current);
	};
	const openSession = (session: WorkspaceSession) => {
		pickedRef.current = true;
		onOpenSession(session, sideRef.current);
	};
	const prefetch = () => prefetchSessionsMenu(queryClient);
	const terminalKeys = useShortcutKeys("new-shell-terminal");
	const offer = useOfferAgents(hostId, offerAgents);
	const hasChat = useChatAgents(hostId, offerAgents);
	const readiness = useAgentReadinessQuery(offerAgents, hostId);
	useEffect(() => {
		if (offerAgents) checkInstalledAgentsOnce(queryClient, hostId);
	}, [hostId, offerAgents, queryClient]);
	const liveAgents = useMemo(
		() => (offerAgents ? installedAgents(readiness.data?.agents).filter((agent) => hasChat(agent) || (offer && !CHAT_ONLY_AGENTS.has(agent.id))) : []),
		[hasChat, offer, offerAgents, readiness.data?.agents],
	);
	useEffect(() => {
		for (const agent of liveAgents) preloadAgentLogo(agent.id);
	}, [liveAgents]);
	return (
		<DropdownMenu onOpenChange={onOpenChange} open={open}>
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
			<DropdownMenuContent
				align="start"
				className="menu-keeps-icons min-w-56 max-w-72"
				data-browser-native-overlay="true"
				data-testid="center-tab-menu"
				onCloseAutoFocus={(event) => {
					const opener = returnFocusRef.current;
					const split = sideRef.current;
					sideRef.current = undefined;
					returnFocusRef.current = null;
					if (!split) return;
					// What ⌘D opened takes the keyboard itself; a dismissed menu gives it back.
					event.preventDefault();
					if (!pickedRef.current && opener?.isConnected) opener.focus({ preventScroll: true });
				}}
			>
				{splitSide === "right" || splitSide === "bottom" ? (
					<>
						<DropdownMenuLabel>{t(splitSide === "right" ? "tabMenu.splitRight" : "tabMenu.splitDown")}</DropdownMenuLabel>
						<DropdownMenuSeparator />
					</>
				) : null}
				<DropdownMenuItem data-testid="center-tab-menu-terminal" onSelect={openTerminal}>
					<span className="truncate">{t("terminal.new")}</span>
					{terminalKeys && !terminalError ? <DropdownMenuShortcut aria-hidden="true">{terminalKeys.join(isMacPlatform() ? "" : "+")}</DropdownMenuShortcut> : null}
				</DropdownMenuItem>
				<NewTabMenuItems liveAgents={liveAgents} onOpenAgent={openAgent} onOpenSession={openSession} sessionId={sessionId} />
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
