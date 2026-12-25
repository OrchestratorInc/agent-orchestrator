import { Chat } from "@/components/app-icons";
import { type QueryClient } from "@tanstack/react-query";
import { type KeyboardEvent, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudMeUserId } from "../hooks/useCloudMeUserId";
import { useOrchestratorPlaces } from "../hooks/useOrchestratorPlaces";
import { useSessionPlaceName } from "../hooks/useSessionPlaceName";
import { useWorkspaceQuery, workspaceQueryOptions } from "../hooks/useWorkspaceQuery";
import { getSessionRowIndicator } from "../lib/session-presentation";
import { sessionMenuGroups } from "../lib/session-menu";
import { useSidebarViewStore } from "../stores/sidebar-view-store";
import { ownScratchpadWorkspaces, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { BotMascot } from "./bots/BotMascot";
import { sidebarOrchestrators, sidebarWorkerOwners } from "./projectbots/ProjectBotsSidebar";
import { SessionMessageAge, SessionStatusDot } from "./SessionRowStatus";
import { PlaceBadge } from "./WorkerPlace";
import { DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "./ui/dropdown-menu";

const NO_WORKSPACES: WorkspaceSummary[] = [];

export function prefetchSessionsMenu(queryClient: QueryClient): void {
	void queryClient.prefetchQuery(workspaceQueryOptions);
}

export function useRecentMenuSessions(exclude: readonly string[], limit: number): WorkspaceSession[] {
	const workspaces = useWorkspaceQuery().data;
	const excludeKey = exclude.join("\n");
	return useMemo(() => {
		const groups = sessionMenuGroups(workspaces ?? [], [], new Map(), new Set(excludeKey ? excludeKey.split("\n") : []));
		return (groups[0]?.sessions ?? []).slice(0, limit);
	}, [excludeKey, limit, workspaces]);
}

export function SessionMenuItem({ session, onOpen }: { session: WorkspaceSession; onOpen: (session: WorkspaceSession) => void }) {
	const place = useSessionPlaceName()(session);
	return (
		<DropdownMenuItem
			data-session-id={session.id}
			onSelect={() => onOpen(session)}
			textValue={session.title || session.id}
		>
			<span className="inline-flex size-icon-sm shrink-0 items-center justify-center">
				<SessionStatusDot indicator={getSessionRowIndicator(session)} session={session} />
			</span>
			<span className="min-w-0 flex-1 truncate">{session.title || session.id}</span>
			{place ? <PlaceBadge name={place} /> : null}
			<SessionMessageAge inline session={session} />
		</DropdownMenuItem>
	);
}

export function SessionsSubmenu({ exclude, icon = false, label, onOpen, testId }: {
	exclude: readonly string[];
	icon?: boolean;
	label?: string;
	onOpen: (session: WorkspaceSession) => void;
	testId: string;
}) {
	const { t } = useTranslation();
	const [query, setQuery] = useState("");
	const searchRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const liveWorkspaces = useWorkspaceQuery().data;
	const [openedWorkspaces, setOpenedWorkspaces] = useState<WorkspaceSummary[]>();
	const workspaces = openedWorkspaces ?? liveWorkspaces;
	const orchestratorProjectIds = useSidebarViewStore((state) => state.orchestratorProjectIds);
	const orchestratorOrder = useSidebarViewStore((state) => state.orchestratorOrder);
	const orchestratorSort = useSidebarViewStore((state) => state.orchestratorSort);
	const liveActivityAt = useSidebarViewStore((state) => state.orchestratorActivityAt);
	const [openedActivityAt, setOpenedActivityAt] = useState<typeof liveActivityAt>();
	const orchestratorActivityAt = openedActivityAt ?? liveActivityAt;
	const pinnedOrchestratorIds = useSidebarViewStore((state) => state.pinnedOrchestratorIds);
	const cloudUserId = useCloudMeUserId();
	const places = useOrchestratorPlaces(workspaces ?? NO_WORKSPACES);
	const excludeKey = exclude.join("\n");
	const groups = useMemo(() => {
		const all = workspaces ?? [];
		const scratchpads = new Set(ownScratchpadWorkspaces(all));
		const projects = all.filter((workspace) => !scratchpads.has(workspace));
		const owners = sidebarWorkerOwners(all, places);
		const orchestrators = sidebarOrchestrators(projects, [], { orchestratorProjectIds, orchestratorOrder, orchestratorSort, orchestratorActivityAt, pinnedOrchestratorIds, cloudUserId }, places, owners);
		return sessionMenuGroups(all, orchestrators, owners, new Set([...(excludeKey ? excludeKey.split("\n") : []), ...places.copies.keys()]), query);
	}, [cloudUserId, excludeKey, orchestratorActivityAt, orchestratorOrder, orchestratorProjectIds, orchestratorSort, pinnedOrchestratorIds, places, query, workspaces]);
	const typeIntoSearch = (event: KeyboardEvent) => {
		if (event.target === searchRef.current || event.nativeEvent.isComposing) return;
		if (event.key === "Backspace") {
			event.preventDefault();
			searchRef.current?.focus();
			setQuery((current) => current.slice(0, -1));
			return;
		}
		if (event.key.length === 1 && event.key !== " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
			event.preventDefault();
			event.stopPropagation();
			searchRef.current?.focus();
			setQuery((current) => current + event.key);
		}
	};
	return (
		<DropdownMenuSub onOpenChange={(open) => {
			setOpenedWorkspaces(open ? liveWorkspaces : undefined);
			setOpenedActivityAt(open ? liveActivityAt : undefined);
			if (!open) setQuery("");
		}}>
			<DropdownMenuSubTrigger data-testid={`${testId}-trigger`}>
				{icon ? <span className="inline-flex size-icon-sm shrink-0 items-center justify-center [&_svg]:size-icon-sm"><Chat aria-hidden="true" /></span> : null}
				<span className="truncate">{label ?? t("shell.sessions")}</span>
			</DropdownMenuSubTrigger>
			<DropdownMenuSubContent
				className="max-h-96 w-72"
				data-browser-native-overlay="true"
				data-testid={testId}
				onKeyDown={typeIntoSearch}
			>
				<div
					className="shrink-0 pb-1"
					onKeyDown={(event) => {
						if (event.nativeEvent.isComposing) {
							event.stopPropagation();
							return;
						}
						if (event.key === "Escape" || (event.key === "ArrowLeft" && !query)) return;
						event.stopPropagation();
						if (event.key === "Enter") {
							event.preventDefault();
							listRef.current?.querySelector<HTMLElement>("[role=menuitem]")?.click();
							return;
						}
						if (event.key === "ArrowDown" || event.key === "ArrowUp") {
							event.preventDefault();
							const items = listRef.current?.querySelectorAll<HTMLElement>("[role=menuitem]");
							(event.key === "ArrowDown" ? items?.[0] : items?.[items.length - 1])?.focus();
						}
					}}
				>
					<input
						aria-label={t("sessionsMenu.search")}
						className="menu-search-input h-control-md! px-2! text-xs!"
						onChange={(event) => setQuery(event.target.value)}
						placeholder={t("sessionsMenu.search")}
						ref={searchRef}
						type="search"
						value={query}
					/>
				</div>
				<div className="flex min-h-0 flex-col gap-px overflow-y-auto overscroll-contain" ref={listRef}>
					{groups.length === 0 ? (
						<p className="px-2 py-1.5 text-control text-muted-foreground" role="status">
							{query.trim() ? t("board.searchNoMatches", { query: query.trim() }) : t("sessionsMenu.empty")}
						</p>
					) : groups.map((group) => (
						<DropdownMenuGroup aria-label={group.orchestrator?.name ?? t("shell.standaloneSessions")} key={group.key}>
							<DropdownMenuLabel className="flex items-center gap-1.5">
								{group.orchestrator ? <BotMascot color={group.orchestrator.color} size="xs" /> : null}
								<span className="min-w-0 truncate">{group.orchestrator?.name ?? t("shell.standaloneSessions")}</span>
							</DropdownMenuLabel>
							{group.sessions.map((session) => <SessionMenuItem key={session.id} onOpen={onOpen} session={session} />)}
						</DropdownMenuGroup>
					))}
				</div>
			</DropdownMenuSubContent>
		</DropdownMenuSub>
	);
}
