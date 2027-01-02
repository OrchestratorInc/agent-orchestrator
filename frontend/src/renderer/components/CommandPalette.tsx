import { formatTimeCompact, formatTimeTerse } from "../lib/format-time";
import { uiUsage, useTelemetrySurface } from "../lib/ui-usage-telemetry";
import { apiErrorException } from "../lib/api-error-exception";
import { keepPreviousData, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { ArrowLeft, Bell, Check, ChevronRight, CircleAlert, Coffee, Loader2, Smartphone } from "@/components/app-icons";
import { effectiveShortcutBindings, shortcutBindingKeys, type AppShortcutId } from "../../shared/shortcuts";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type AnimationEvent } from "react";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudMemberOrgIds } from "../hooks/useCloudMeUserId";
import { useRestoreSession } from "../hooks/useRestoreSession";
import { cloudSessionsQueryKey, useWorkspaceQuery, workspaceQueryKey } from "../hooks/useWorkspaceQuery";
import { isNewChatLocation, openNewTask } from "../lib/open-new-task";
import { apiClient, apiErrorCode } from "../lib/api-client";
import { aoBridge } from "../lib/bridge";
import { spawnCloudOrchestrator } from "../lib/cloud-orchestrator";
import {
	buildArtifactCommands,
	buildChatSearchCommands,
	buildCommands,
	buildContentSearchCommands,
	buildFileSessionCommands,
	buildProjectActions,
	buildSessionActions,
	buildSessionSearchCommands,
	arrangeTextMatches,
	namedPullRequestSessions,
	unpolledPullRequestUrls,
	buildWorkspaceFileCommands,
	parseFileSearchQuery,
	goToCommands,
	findSubmenuEntries,
	menuEntryCommands,
	projectBotOf,
	type PaletteMenuView,
	displayGroups,
	filterCommands,
	isSearchGroup,
	findSession,
	type CommandItem as CommandItemModel,
	type NavigateTarget,
	type WorkspaceFileSearchTarget,
	sessionSupportsFileSearch,
	titleHighlights,
	workspaceFileSearchTarget,
} from "../lib/command-palette";
import {
	type CommandPaletteFileSearchResponse,
	commandPaletteChatSearchQueryOptions,
	commandPaletteCloudChatSearchQueryOptions,
	commandPaletteContentSearchQueryOptions,
	commandPaletteExactFileSearchQueryOptions,
	commandPaletteFileSearchAvailable,
	commandPaletteFileSearchQueryOptions,
} from "../lib/command-palette-file-search";
import { iconForCommand } from "../lib/command-palette-icons";
import { pullRequestPreviewQueryOptions } from "../hooks/usePullRequestPreview";
import { queryClient as sharedQueryClient } from "../lib/query-client";
import { prStateIcon } from "./PRPills";
import { pickerArtifacts, rankArtifacts, searchArtifacts, type PickerArtifact } from "../lib/artifact-picker";
import { readOpenedArtifacts } from "../lib/opened-artifacts";
import { useAllArtifacts } from "../hooks/useAllArtifacts";
import { useStableArray } from "../hooks/useStable";
import { useArtifactsViewStore } from "../stores/artifacts-view-store";
import { artifactFileIcon } from "./artifact-file-icon";
import { startProblemReport } from "../lib/report-problem";
import { buildChoiceCommands, buildSettingsCommands, buildShortcutCommands, choiceValue, type PalettePreferences } from "../lib/palette-registry";
import { previewDocumentThemeStyle } from "../lib/theme";
import { commitSessionRename } from "../lib/commit-session-rename";
import { runAppMenuAction } from "../hooks/useAppMenuCommand";
import { useTerminateSession } from "../hooks/useTerminateSession";
import { projectAvatarKey, useProjectAvatars } from "../hooks/useProjectAvatars";
import { ProjectIcon } from "./ProjectIcon";
import { BotMascot } from "./bots/BotMascot";
import { projectBotTarget } from "./projectbots/ProjectBotsSidebar";
import { useStayAwake } from "../hooks/useStayAwake";
import { useSessionSwitchStore } from "../stores/session-switch-store";
import { RoundedInterfaceIcon } from "./SessionInterfaceSwitch";
import { useLocaleStore } from "../stores/locale-store";
import { useSidebarOrderStore } from "../stores/sidebar-order-store";
import { useSoundNotificationsStore } from "../stores/sound-notifications-store";
import { useNotificationPreferencesStore } from "../stores/notification-preferences-store";
import { ConfirmDialog } from "./ConfirmDialog";
import { SessionArchiveDialog } from "./SessionArchiveDialog";
import { WorkerLabelContext } from "./WorkerLabelContext";
import { useCopyToClipboard, useSessionMenuEntries } from "./SessionContextMenuItems";
import type { MenuEntry } from "./menu-model";
import { useSplitPanesEnabled } from "../lib/split-panes";
import { isDialogOrMenuOpen } from "../lib/dom-selectors";
import { LOCAL_HOST } from "../lib/hosts";
import { isMacPlatform, isWindowsPlatform } from "../lib/platform";
import { revealSessionSearchMatch } from "../lib/session-search-reveal";
import { PALETTE_SESSION_SEARCH_LIMIT, usePaletteSessionSearch, useSessionSearchIndexStatus } from "../hooks/usePaletteSessionSearch";
import { useConnectedHosts } from "../hooks/useHostConnection";
import { useMachineSearchRows } from "../hooks/useMachineSearchRows";
import { useRemoteMachineSearch } from "../hooks/useRemoteMachineSearch";
import { machinesNotSearched } from "../lib/session-search-machines";
import { sessionReviewsQueryOptions, type PRReviewState } from "../lib/session-reviews";
import { spawnOrchestrator } from "../lib/spawn-orchestrator";
import { useShell } from "../lib/shell-context";
import { sessionUiKey } from "../lib/hosts";
import { beginModalHandoff } from "../lib/modal-handoff";
import { cn } from "../lib/utils";
import { getSessionRowIndicator, getSessionRowMarker } from "../lib/session-presentation";
import { SessionStatusDot } from "./Sidebar";
import { useKeybindingsStore } from "../stores/keybindings-store";
import {
	CLOUD_PROJECT_KIND,
	findProjectOrchestrator,
	isOrchestratorSession,
	isProjectBotWorkspace,
	isWorkerTarget,
	openPRs,
	primaryPR,
	STANDALONE_WORKSPACE_ID,
	workerSessions,
	worksOutOfSight,
	type PRState,
	type WorkspaceSession,
	type WorkspaceSummary,
} from "../types/workspace";
import { useUiStore } from "../stores/ui-store";
import { useOrchestratorMode } from "../hooks/useOrchestratorMode";
import { useShownRemoteWorkspaces } from "../hooks/useSidebarLists";
import { useSessionImportStore } from "../stores/session-import-store";
import { runAppShortcut, useAppShortcut } from "../hooks/useAppShortcut";
import { CreateProjectFlow } from "./CreateProjectFlow";
import { requestOpenShareLink } from "./OpenShareLinkDialog";
import { PullRequestContextMenu } from "./PullRequestContextMenu";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { CommandDialog, CommandEmpty, CommandFooter, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "./ui/command";
import { Switch } from "./ui/switch";

const PALETTE_REVIEW_STALE_TIME_MS = 60_000;
const PALETTE_REVIEW_DEFER_MS = 120;
const PALETTE_FILE_SEARCH_DEBOUNCE_MS = 150;
// With other AO machines connected, session-text search waits for a longer
// pause: each search goes to every machine, and at 150 ms a steady typist (about
// 200 ms between keys) sends one per keystroke to each of them. At 250 ms only
// the word they stop on is searched; this machine alone keeps the quicker one.
const PALETTE_MACHINE_SEARCH_DEBOUNCE_MS = 250;
/** Rows the file view lists; beside commands each search group shows a few. */
const PALETTE_FILE_VIEW_ROWS = 50;
const isMac = isMacPlatform();
const PALETTE_FILE_SEARCH_MIN_CHARS = 2;
// Session-text search starts at two characters: one character matches nearly
// every past session and would make the palette flash a useless list.
const PALETTE_SESSION_SEARCH_MIN_CHARS = 2;
// How many recent sessions the palette lists before a query is typed.
const PALETTE_RECENTS_LIMIT = 5;
const EMPTY_REVIEW_STATES: Readonly<Record<string, PRReviewState[]>> = {};
const NO_WORKSPACES: WorkspaceSummary[] = [];
type PaletteView =
	| { mode: "root" }
	| { mode: "session-actions"; sessionId: string }
	| { mode: "file-session-picker"; projectId: string }
	| { mode: "file-search"; target: WorkspaceFileSearchTarget; parent: "root" | "picker" }
	// Nested lists go back to the view they were opened from.
	| (PaletteMenuView & { parent: PaletteView });

/** The submenu entry with this id, searched through nested submenus. */
function findSubmenuOwner(entries: readonly MenuEntry[], entryId: string): Extract<MenuEntry, { kind: "submenu" }> | undefined {
	for (const entry of entries) {
		if (entry.kind !== "submenu") continue;
		if (entry.id === entryId) return entry;
		const nested = findSubmenuOwner(entry.items, entryId);
		if (nested) return nested;
	}
	return undefined;
}

/** Rows a daemon or Cloud search fills, which land after the rest of the list. */
function isTextMatch(item: CommandItemModel): boolean {
	return item.group === "search" || isSearchGroup(item.group);
}

/** The session a text match opens: its chat row and its past-session row share it. */
function textMatchSession({ action }: CommandItemModel): string | undefined {
	if (action?.kind === "open-search-result") return `${action.hostId ?? ""}:${action.sessionId}`;
	return action?.kind === "open-chat-message" && action.sessionId ? `:${action.sessionId}` : undefined;
}

/**
 * Whether two search keys differ only in their query text, so an answer for
 * the previous key belongs to the same host, org and session.
 */
function sameSearchTarget(previous: readonly unknown[] | undefined, current: readonly unknown[], query: string): boolean {
	if (!previous || previous.length !== current.length) return false;
	const queryAt = current.lastIndexOf(query);
	return queryAt >= 0 && previous.every((part, index) => index === queryAt || part === current[index]);
}

/** Keys cmdk moves the selection with: arrows, Home/End and its Ctrl+N/J/P/K. */
function isRowNavigationKey(event: { key: string; ctrlKey: boolean }): boolean {
	return ["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)
		|| (event.ctrlKey && ["n", "j", "p", "k"].includes(event.key));
}

// Memoized: it takes no props, so the shell's re-renders (several per route
// change) skip the closed palette.
/**
 * Thin shell kept mounted in the app root so ⌘K / ⌘P always work with zero
 * idle subscriptions. The heavy palette (useShell, queries, command memos,
 * Radix Dialog) only mounts while open or finishing its close transition.
 */
export const CommandPalette = memo(function CommandPalette() {
	const isOpen = useUiStore((s) => s.isCommandPaletteOpen);
	const setOpen = useUiStore((s) => s.setCommandPaletteOpen);
	const [mounted, setMounted] = useState(isOpen);
	const [keepMounted, setKeepMounted] = useState(false);
	const [quickOpenNonce, setQuickOpenNonce] = useState(0);
	const pendingQuickOpenRef = useRef(false);
	const keepMountedRef = useRef(false);
	keepMountedRef.current = keepMounted;
	const dismissRef = useRef<(() => void) | null>(null);
	const returnFocusRef = useRef<Element | null>(null);

	useEffect(() => {
		if (isOpen) {
			if (!mounted) returnFocusRef.current = document.activeElement;
			setMounted(true);
			return;
		}
		if (!mounted || keepMounted) return;
		const timer = window.setTimeout(() => {
			if (!useUiStore.getState().isCommandPaletteOpen && !keepMountedRef.current) {
				setMounted(false);
			}
		}, 300);
		return () => window.clearTimeout(timer);
	}, [isOpen, keepMounted, mounted]);

	useAppShortcut(
		"command-palette",
		() => {
			if (isOpen) {
				dismissRef.current?.();
				return;
			}
			if (isDialogOrMenuOpen()) return;
			uiUsage.noteIntent("shortcut");
			pendingQuickOpenRef.current = false;
			returnFocusRef.current = document.activeElement;
			setMounted(true);
			setOpen(true);
		},
	);

	useAppShortcut(
		"quick-open-file",
		() => {
			if (isOpen) {
				dismissRef.current?.();
				return;
			}
			if (isDialogOrMenuOpen()) return;
			uiUsage.noteIntent("shortcut");
			returnFocusRef.current = document.activeElement;
			pendingQuickOpenRef.current = true;
			setQuickOpenNonce((n) => n + 1);
			setMounted(true);
			setOpen(true);
		},
	);

	if (!mounted) return null;
	return (
		<CommandPaletteBody
			dismissRef={dismissRef}
			onKeepMountedChange={setKeepMounted}
			pendingQuickOpenRef={pendingQuickOpenRef}
			quickOpenNonce={quickOpenNonce}
			returnFocusRef={returnFocusRef}
		/>
	);
});

const CommandPaletteBody = memo(function CommandPaletteBody({
	dismissRef,
	onKeepMountedChange,
	pendingQuickOpenRef,
	quickOpenNonce,
	returnFocusRef,
}: {
	dismissRef: { current: (() => void) | null };
	onKeepMountedChange: (keep: boolean) => void;
	pendingQuickOpenRef: { current: boolean };
	quickOpenNonce: number;
	returnFocusRef: { current: Element | null };
}) {
	const { i18n, t } = useTranslation();
	const orchestrators = useOrchestratorMode() === "v2";
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const cloud = useCloudCp();
	const cloudReady = cloud.ready;
	const restoreSessionById = useRestoreSession();
	const params = useParams({ strict: false }) as { hostId?: string; projectId?: string; sessionId?: string };
	const { cloneProject, createProject, daemonStatus, initializeProjectRepository, remoteHosts, removeProject } = useShell();
	const toggleThemePreference = useUiStore((s) => s.toggleThemePreference);
	const showGlobalToast = useUiStore((s) => s.showGlobalToast);
	const isOpen = useUiStore((s) => s.isCommandPaletteOpen);
	const markCommandPick = useTelemetrySurface("cmdk", isOpen, { choice: true });
	const setOpen = useUiStore((s) => s.setCommandPaletteOpen);
	const restartingProjectIds = useUiStore((s) => s.restartingProjectIds);
	const developerMode = useUiStore((s) => s.developerMode);
	const diagnostics = useUiStore((s) => s.developerMode && s.diagnostics);
	const notificationsEnabled = useNotificationPreferencesStore((s) => s.enabled);
	const splitPanes = useSplitPanesEnabled();
	// The palette stays mounted to preserve its close animation and global
	// shortcut. While closed, commands are invisible, so retain the cached
	// snapshot without subscribing this hidden surface to streamed updates.
	const workspaces = useWorkspaceQuery({ subscribed: isOpen }).data ?? NO_WORKSPACES;
	const remoteWorkspaces = useShownRemoteWorkspaces();
	const hostLabels = useMemo(() => new Map((remoteHosts ?? []).map((host) => [host.hostId, host.label])), [remoteHosts]);
	const findProject = useCallback(
		(projectId: string, hostId?: string) => hostId
			? [...workspaces, ...remoteWorkspaces].find((workspace) => workspace.id === projectId && workspace.hostId === hostId)
			: workspaces.find((workspace) => workspace.id === projectId),
		[workspaces, remoteWorkspaces],
	);

	const [view, setView] = useState<PaletteView>({ mode: "root" });
	const [query, setQuery] = useState("");
	const [debouncedQuery, setDebouncedQuery] = useState("");
	const [debouncedSessionQuery, setDebouncedSessionQuery] = useState("");
	const [selectedValue, setSelectedValue] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [pendingId, setPendingId] = useState<string | null>(null);
	const [reviewStatesSnapshot, setReviewStatesSnapshot] = useState<Readonly<Record<string, PRReviewState[]>>>(EMPTY_REVIEW_STATES);
	const [reviewActionsReady, setReviewActionsReady] = useState(false);
	const [createProjectFlowStatus, setCreateProjectFlowStatus] = useState<"idle" | "opening" | "open">("idle");
	const [createProjectFlowOpenSignal, setCreateProjectFlowOpenSignal] = useState(0);
	const [createProjectFlowPendingOpen, setCreateProjectFlowPendingOpen] = useState(false);
	const createProjectFlowMounted = createProjectFlowStatus !== "idle";
	// The action that holds the palette, so a finished older one can't release a
	// newer one that is still running.
	const pendingRef = useRef<symbol | null>(null);
	// cmdk selects the first row by itself whenever the query changes; only a
	// navigation key or pointer move counts as the user choosing one.
	const userPickRef = useRef(false);
	// True only while such a key or move is handled: cmdk also selects a row by
	// itself when the chosen one leaves the list.
	const movingRef = useRef(false);
	const noteUserMove = () => {
		userPickRef.current = true;
		movingRef.current = true;
		// Not a microtask: one runs before cmdk's own handler of the same event.
		window.setTimeout(() => { movingRef.current = false; });
	};
	// cmdk only re-applies a controlled value when the string changes.
	// Flipping a trailing space (cmdk trims it) puts the best match back
	// after cmdk selects its own first row.
	const [valueResync, setValueResync] = useState(false);
	const runGenerationRef = useRef(0);
	const viewRef = useRef(view);
	viewRef.current = view;
	const closeResetTimerRef = useRef<number | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	useEffect(() => useUiStore.subscribe((state, previous) => {
		if (state.isCommandPaletteOpen && !previous.isCommandPaletteOpen) returnFocusRef.current = document.activeElement;
	}), [returnFocusRef]);
	// Every list view types into the search field: on open, after Back and
	// after leaving New task. The dialog's focus trap would otherwise pick
	// its first button.
	useEffect(() => {
		if (!isOpen) return;
		const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
		return () => window.cancelAnimationFrame(frame);
	}, [isOpen, view]);

	const currentSessionContext = useMemo(() => {
		if (!params.sessionId) return undefined;
		for (const workspace of workspaces) {
			if ((workspace.hostId ?? "") !== (params.hostId ?? "")) continue;
			const session = workspace.sessions.find((candidate) => candidate.id === params.sessionId);
			if (session) return { workspace, session };
		}
		return undefined;
	}, [params.hostId, params.sessionId, workspaces]);
	const currentSession = currentSessionContext?.session;
	const currentProjectId = currentSession?.workspaceId ?? params.projectId;
	// The Actions heading is the project they act on, drawn as the sidebar draws it.
	const currentProject = currentProjectId
		? workspaces.find((workspace) => workspace.id === currentProjectId && (workspace.hostId ?? "") === (params.hostId ?? ""))
		: undefined;
	const avatarProjects = useMemo(() => (currentProject ? [currentProject] : []), [currentProject]);
	const headingAvatars = useProjectAvatars(avatarProjects);
	const actionsHeading = currentProject ? (
		<span className="inline-flex min-w-0 items-center gap-2.5">
			<span className="flex size-icon-md shrink-0 items-center justify-center" aria-hidden="true">
				<ProjectIcon avatarUrl={headingAvatars.get(projectAvatarKey(currentProject))} className="size-icon-sm" expanded={false} name={currentProject.name} seed={currentProject.path || currentProject.id} />
			</span>
			<span className="truncate">{currentProject.name}</span>
		</span>
	) : undefined;
	// The session's own sidebar mark: spinner, alert, PR state or read dot.
	const sessionHeading = currentSession ? (
		<span className="inline-flex min-w-0 items-center gap-2.5">
			<span className="flex size-icon-md shrink-0 items-center justify-center" aria-hidden="true">
				<SessionStatusDot indicator={worksOutOfSight(currentSession, orchestrators) && currentSession.provisionState !== "provisioning" ? getSessionRowMarker(currentSession) : getSessionRowIndicator(currentSession)} session={currentSession} />
			</span>
			<span className="truncate">{currentSession.title}</span>
		</span>
	) : undefined;
	const currentWorkspace = useMemo(
		() => currentSessionContext?.workspace ?? workspaces.find((workspace) =>
			workspace.id === currentProjectId && (workspace.hostId ?? "") === (params.hostId ?? "")),
		[currentProjectId, currentSessionContext, params.hostId, workspaces],
	);
	const currentFileTarget = currentWorkspace && currentSession && sessionSupportsFileSearch(currentSession)
		? workspaceFileSearchTarget(currentWorkspace, currentSession)
		: undefined;

	useEffect(() => {
		if (!isOpen) {
			setDebouncedQuery("");
			return;
		}
		const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), PALETTE_FILE_SEARCH_DEBOUNCE_MS);
		return () => window.clearTimeout(timer);
	}, [isOpen, query, view.mode]);
	const otherMachinesConnected = useConnectedHosts().length > 0;
	useEffect(() => {
		if (!isOpen) {
			setDebouncedSessionQuery("");
			return;
		}
		const delay = otherMachinesConnected ? PALETTE_MACHINE_SEARCH_DEBOUNCE_MS : PALETTE_FILE_SEARCH_DEBOUNCE_MS;
		const timer = window.setTimeout(() => setDebouncedSessionQuery(query.trim()), delay);
		return () => window.clearTimeout(timer);
	}, [isOpen, otherMachinesConnected, query, view.mode]);

	// Workspace file search lives in Go to file (Cmd+P), not the root Cmd+K list.
	const activeFileTarget = view.mode === "file-search" ? view.target : undefined;
	const normalizedFileQuery = debouncedQuery.trim();
	const parsedFileQuery = useMemo(
		() => parseFileSearchQuery(normalizedFileQuery),
		[normalizedFileQuery],
	);
	const fileSearchTerm = parsedFileQuery.path;
	const normalizedSessionQuery = debouncedSessionQuery.trim();
	const fileSearchEnabled = isOpen
		&& normalizedFileQuery.length >= PALETTE_FILE_SEARCH_MIN_CHARS
		&& commandPaletteFileSearchAvailable(activeFileTarget, cloud.ready);
	const fileSearchOptions = commandPaletteFileSearchQueryOptions({
		target: activeFileTarget ?? { projectId: "", sessionId: "" },
		query: fileSearchTerm,
		errorMessage: t("command.searchFilesError"),
	});
	// Each search keeps its last answer on screen until the next one lands, so
	// typing never blanks the rows the user is reading. File answers are kept
	// only for the same target (host, org and session): another target's paths
	// would open in this one.
	const fileSearchQuery = useQuery<CommandPaletteFileSearchResponse>({
		...fileSearchOptions,
		enabled: fileSearchEnabled,
		placeholderData: (previous, previousQuery) =>
			sameSearchTarget(previousQuery?.queryKey, fileSearchOptions.queryKey, fileSearchTerm) ? previous : undefined,
	});
	const exactFileSearchEnabled = fileSearchEnabled && parsedFileQuery.line !== undefined;
	const exactFileSearchOptions = commandPaletteExactFileSearchQueryOptions({
		target: activeFileTarget ?? { projectId: "", sessionId: "" },
		query: normalizedFileQuery,
		errorMessage: t("command.searchFilesError"),
	});
	const exactFileSearchQuery = useQuery<CommandPaletteFileSearchResponse>({
		...exactFileSearchOptions,
		enabled: exactFileSearchEnabled,
	});
	// File contents and chats are searched beside file names.
	const searchQueryReady = isOpen && normalizedFileQuery.length >= PALETTE_FILE_SEARCH_MIN_CHARS;
	// A Cloud session's contents are searched by its worker, once Cloud is signed in.
	const contentTarget = activeFileTarget && (!activeFileTarget.cloudOrgId || cloudReady) ? activeFileTarget : undefined;
	// Text inside files is searched only from Go to file, not the main list.
	const contentSearchEnabled = searchQueryReady && view.mode === "file-search" && Boolean(contentTarget);
	const contentSearchOptions = commandPaletteContentSearchQueryOptions(contentTarget ?? { projectId: "", sessionId: "" }, normalizedFileQuery, t("command.searchContentError"));
	const contentSearchQuery = useQuery({
		...contentSearchOptions,
		enabled: contentSearchEnabled,
		placeholderData: (previous, previousQuery) =>
			sameSearchTarget(previousQuery?.queryKey, contentSearchOptions.queryKey, normalizedFileQuery) ? previous : undefined,
	});
	const chatSearchEnabled = searchQueryReady && view.mode === "root";
	const chatSearchQuery = useQuery({
		...commandPaletteChatSearchQueryOptions(normalizedFileQuery, t("command.searchChatsError")),
		enabled: chatSearchEnabled,
		placeholderData: keepPreviousData,
	});
	// Cloud chats are searched in the control plane, one organization at a time.
	// One that only shared a project refuses the search, so only the person's own are asked.
	const memberOrgIds = useCloudMemberOrgIds(isOpen && workspaces.some((workspace) => workspace.shared));
	const cloudChatOrgIds = useMemo(
		() => [...new Set(workspaces.flatMap((workspace) => workspace.kind === "cloud" && workspace.cloudOrgId && (!workspace.shared || memberOrgIds.has(workspace.cloudOrgId)) ? [workspace.cloudOrgId] : []))],
		[memberOrgIds, workspaces],
	);
	const cloudChatSearch = commandPaletteCloudChatSearchQueryOptions(cloud, cloudChatOrgIds, normalizedFileQuery);
	const cloudChatSearchQuery = useQuery({
		...cloudChatSearch,
		enabled: chatSearchEnabled && cloudReady && cloudChatOrgIds.length > 0,
		// Kept while typing, never across control planes, accounts or once an organization is gone.
		placeholderData: (previous, previousQuery) => ([1, 2, 3].every((part) => previousQuery?.queryKey[part] === cloudChatSearch.queryKey[part]) ? previous : undefined),
	});

	// Session-text search shares the debounced query with file search: one timer
	// per keystroke, two endpoints. Its rows show only in the root view, so it is
	// off while another view (session actions, a file picker) owns the input.
	// Recents before a query, matches after: opening the palette to get back to
	// a recent session should not require remembering a word from it.
	const sessionSearchEnabled = isOpen
		&& view.mode === "root"
		&& (normalizedSessionQuery.length === 0
			|| normalizedSessionQuery.length >= PALETTE_SESSION_SEARCH_MIN_CHARS);
	const sessionSearchQuery = usePaletteSessionSearch(normalizedSessionQuery, LOCAL_HOST, sessionSearchEnabled);
	const sessionSearchIndexStatus = useSessionSearchIndexStatus(LOCAL_HOST, isOpen && sessionSearchEnabled);
	// The same words on every connected remote AO machine, merged with this
	// machine's answer as the machines answer (see useMachineSearchRows). Recents
	// (no words) stay this machine's.
	const remoteSessionSearch = useRemoteMachineSearch(
		{ query: normalizedSessionQuery, limit: PALETTE_SESSION_SEARCH_LIMIT },
		sessionSearchEnabled,
	);
	// This machine's search finished and failed (its index is off or could not
	// be opened). That is one machine not answering, not a pending answer: the
	// machines that did answer still show, beside the local error notice.
	const localSessionSearchFailed = sessionSearchQuery.isError && !sessionSearchQuery.isFetching;
	const sessionSearchRows = useMachineSearchRows({
		query: normalizedSessionQuery,
		local: sessionSearchQuery.isPlaceholderData ? undefined : sessionSearchQuery.data,
		localFailed: localSessionSearchFailed,
		remote: remoteSessionSearch,
		limit: PALETTE_SESSION_SEARCH_LIMIT,
	});
	const sessionSearchHits = sessionSearchRows.rows;
	// Machines are named as soon as their reason is known: one that is offline
	// does not wait for a slow one to time out.
	const sessionSearchMachinesNotSearched = useMemo(
		() => (remoteSessionSearch.query === normalizedSessionQuery ? machinesNotSearched(remoteSessionSearch.answers, t) : []),
		[normalizedSessionQuery, remoteSessionSearch, t],
	);
	const sessionSearchPending = sessionSearchQuery.isFetching
		|| !sessionSearchRows.current
		|| remoteSessionSearch.query !== normalizedSessionQuery
		|| !remoteSessionSearch.settled;

	const sessionsWithOpenPRs = useMemo(
		() =>
			(reviewActionsReady ? workspaces : []).flatMap((workspace) =>
				workerSessions(workspace.sessions).filter((session) => !session.cloud && openPRs(session).length > 0),
			),
		[reviewActionsReady, workspaces],
	);
	// Opening the palette must first acknowledge the shortcut and focus its input.
	// Review actions are secondary and may require one query per PR-bearing session,
	// so defer their setup until the palette has had a chance to paint.
	useEffect(() => {
		if (!isOpen) {
			setReviewActionsReady(false);
			return;
		}
		const timer = window.setTimeout(() => setReviewActionsReady(true), PALETTE_REVIEW_DEFER_MS);
		return () => window.clearTimeout(timer);
	}, [isOpen]);
	// Review states are fetched only while the palette is open; the shared query
	// key means sessions already viewed in the inspector reuse the cached data.
	const reviewQuerySummary = useQueries({
		subscribed: reviewActionsReady,
		queries: sessionsWithOpenPRs.map((session) =>
			sessionReviewsQueryOptions(session, reviewActionsReady, PALETTE_REVIEW_STALE_TIME_MS),
		),
		combine: (results) => {
			const reviewStatesBySessionId: Record<string, PRReviewState[]> = {};
			results.forEach((result, index) => {
				const session = sessionsWithOpenPRs[index];
				if (session && result.data && !result.isFetching && !result.isStale && !result.isError) {
					reviewStatesBySessionId[session.id] = result.data.reviews ?? [];
				}
			});
			return { reviewStatesBySessionId };
		},
	});

	// Each session's review action stays hidden until we know whether it's
	// safe to trigger, then is frozen for the rest of this open — merging in
	// newly-resolved sessions but never overwriting one already captured, so
	// a later poll (e.g. a running review completing) can't retitle or
	// re-sort a row the user may already have selected.
	useEffect(() => {
		if (!isOpen) {
			setReviewStatesSnapshot({});
			return;
		}
		if (!reviewActionsReady) return;
		setReviewStatesSnapshot((previous) => {
			let changed = false;
			const next = { ...previous };
			for (const [sessionId, reviews] of Object.entries(reviewQuerySummary.reviewStatesBySessionId)) {
				if (!(sessionId in next)) {
					next[sessionId] = reviews;
					changed = true;
				}
			}
			return changed ? next : previous;
		});
	}, [isOpen, reviewActionsReady, reviewQuerySummary.reviewStatesBySessionId]);
	const reviewStatesForCommands = isOpen && reviewActionsReady ? reviewStatesSnapshot : EMPTY_REVIEW_STATES;

	const unpolledUrls = useStableArray(useMemo(
		() => (isOpen && view.mode === "root" ? unpolledPullRequestUrls([...workspaces, ...remoteWorkspaces], debouncedQuery) : []),
		[debouncedQuery, isOpen, remoteWorkspaces, view.mode, workspaces],
	));
	const pullRequestStates = useQueries({
		queries: unpolledUrls.map((url) => pullRequestPreviewQueryOptions(url)),
		combine: useCallback((results: { data?: { state: PRState } }[]) => new Map(
			results.flatMap((result, index): [string, PRState][] => (result.data ? [[unpolledUrls[index], result.data.state]] : [])),
		), [unpolledUrls]),
	}, sharedQueryClient);

	const themePreference = useUiStore((s) => s.themePreference);
	const themeStyle = useUiStore((s) => s.themeStyle);
	const locale = useLocaleStore((s) => s.locale);
	const terminalClickMode = useUiStore((s) => s.terminalClickMode);
	const chatSendKeyMode = useUiStore((s) => s.chatSendKeyMode);
	const chatFollowUpMode = useUiStore((s) => s.chatFollowUpMode);
	const windowTranslucency = useUiStore((s) => s.windowTranslucency);
	const pointerCursor = useUiStore((s) => s.pointerCursor);
	const projectAvatars = useUiStore((s) => s.projectAvatars);
	const renderMath = useUiStore((s) => s.renderMath);
	const navigationGestures = useUiStore((s) => s.navigationGestures);
	const openOrchestratorOnProjectClick = useUiStore((s) => s.openOrchestratorOnProjectClick);
	const terminalCopyOnSelect = useUiStore((s) => s.terminalCopyOnSelect);
	const soundNotifications = useSoundNotificationsStore((s) => s.enabled);
	// Stay Awake, as the sidebar's switch: polled only while the palette is open.
	const stayAwake = useStayAwake(isOpen && isMac);
	const stayToggleRef = useRef(stayAwake.toggle);
	stayToggleRef.current = stayAwake.toggle;
	// The chat ↔ terminal switch the session's own view offers.
	const switchMenus = useSessionSwitchStore((state) => state.menus);
	const switchItemFor = useCallback((sessionId: string | undefined): CommandItemModel[] => {
		const menu = sessionId ? switchMenus[sessionId] : undefined;
		const action = menu?.switchAction;
		if (!menu || !action) return [];
		return [{
			id: "session-switch-interface",
			group: "current",
			title: menu.switchTarget === "chat" ? t("agentSwitch.switchToChat") : t("agentSwitch.switchToTerminal"),
			icon: <RoundedInterfaceIcon className="size-icon-md" target={menu.switchTarget} />,
			keywords: ["tui", "terminal", "chat", "interface", "ui", "mode"],
			disabled: action.disabled,
			...(action.reason ? { disabledReason: action.reason } : {}),
			action: { kind: "run", run: action.run },
		}];
	}, [switchMenus, t]);

	const prefs = useMemo((): PalettePreferences => ({
		themePreference,
		themeStyle,
		locale,
		terminalClickMode,
		chatSendKeyMode,
		chatFollowUpMode,
		toggles: {
			transparency: windowTranslucency,
			"pointer-cursor": pointerCursor,
			"project-avatars": projectAvatars,
			"render-math": renderMath,
			"open-orchestrator-on-project-click": openOrchestratorOnProjectClick,
			"navigation-gestures": navigationGestures,
			"copy-on-select": terminalCopyOnSelect,
			sound: soundNotifications,
			"developer-mode": developerMode,
			"split-panes": splitPanes,
		},
	}), [themePreference, themeStyle, locale, terminalClickMode, chatSendKeyMode, chatFollowUpMode, windowTranslucency, pointerCursor, projectAvatars, renderMath, openOrchestratorOnProjectClick, navigationGestures, terminalCopyOnSelect, soundNotifications, developerMode, splitPanes]);

	const rootItems = useMemo(
		() => [
			...buildCommands({
				workspaces,
				remoteWorkspaces,
				hostLabels,
				currentProjectId,
				currentSessionId: params.sessionId,
				currentHostId: params.hostId,
				restartingProjectIds,
				reviewStatesBySessionId: reviewStatesForCommands,
				pullRequestStates,
				cloudReady,
				orchestrators,
			}, t),
			...buildShortcutCommands(t, {
				splitPanes,
				// A routed session is on screen even when it lives on a remote host
				// this list does not hold; only a local one has a worktree here.
				...(params.sessionId
					? { session: currentSession && !currentSession.cloud && !currentSession.hostId && !params.hostId ? "local" as const : "elsewhere" as const }
					: {}),
			}),
			...buildSettingsCommands(t, { developerMode, diagnostics, mac: isMac, windows: isWindowsPlatform(), notificationsEnabled, prefs }),
			// The bell's panel and the footer's Connect mobile, which have no route.
			{ id: "global-notifications", group: "global" as const, title: t("notify.title"), icon: <Bell aria-hidden="true" />, keywords: ["alerts", "inbox", "bell"], action: { kind: "run" as const, run: () => runAppMenuAction("toggle-notifications") } },
			...(isMac && stayAwake.supported
				? [{ id: "global-stay-awake", group: "global" as const, title: t("awake.title"), icon: <Coffee aria-hidden="true" />, keywords: ["awake", "sleep", "caffeinate", "lid closed", "keep awake"], searchOnly: true, toggled: stayAwake.on, keepOpen: true, action: { kind: "run" as const, run: () => stayToggleRef.current() } }]
				: []),
			{ id: "global-connect-mobile", group: "global" as const, title: t("settings.connectMobile"), icon: <Smartphone aria-hidden="true" />, keywords: ["phone", "pair", "ios", "android", "qr code"], searchOnly: true, action: { kind: "run" as const, run: () => useUiStore.getState().openGlobalSettings("mobile", { startPairing: true }) } },
		],
		[workspaces, remoteWorkspaces, hostLabels, currentProjectId, currentSession, params.hostId, params.sessionId, restartingProjectIds, reviewStatesForCommands, pullRequestStates, cloudReady, orchestrators, developerMode, diagnostics, notificationsEnabled, splitPanes, prefs, stayAwake.on, stayAwake.supported, t, i18n.resolvedLanguage],
	);
	const scoped = useMemo(
		() => (view.mode === "session-actions" ? findSession(workspaces, view.sessionId) : undefined),
		[view, workspaces],
	);
	// The session whose right-click menu the palette is showing: in its actions,
	// one of that menu's submenus, or renaming it.
	const menuSession = view.mode === "root"
		? currentSession
		: view.mode === "session-actions"
		? scoped?.session
		: view.mode === "menu-submenu" || view.mode === "rename-session"
			? findSession(workspaces, view.sessionId)?.session
			: undefined;
	const [archiveTarget, setArchiveTarget] = useState<{ session: WorkspaceSession; worker: boolean } | null>(null);
	const [removeTarget, setRemoveTarget] = useState<WorkspaceSummary | null>(null);
	const { mutate: terminateSession } = useTerminateSession();
	const copyToClipboard = useCopyToClipboard();
	const pinnedProjectIds = useSidebarOrderStore((state) => state.pinnedProjectIds);
	const worker = isWorkerTarget(menuSession, workspaces);
	const sessionMenuEntries = useSessionMenuEntries(menuSession, {
		workerLabels: worker,
		// Archive asks first, as from the sidebar; the confirm outlives the palette.
		onArchive: menuSession && !menuSession.cloud?.shared ? () => {
			setArchiveTarget({ session: menuSession, worker });
			closePalette();
		} : undefined,
		onRename: menuSession && !isOrchestratorSession(menuSession) ? () => {
			pushView({ mode: "rename-session", sessionId: menuSession.id, parent: viewRef.current });
			setQuery(menuSession.title);
		} : undefined,
	});
	const sessionActionItems = useMemo(() => {
		if (!scoped) return [];
		const own = buildSessionActions(scoped.workspace, scoped.session, t);
		// The palette's own rows already cover these.
		const skip = new Set(["menu:session-copy-branch", ...(own.some((item) => item.action?.kind === "resume-session") ? ["menu:session-resume"] : [])]);
		return [...own, ...switchItemFor(scoped.session.id), ...paletteMenuRows(sessionMenuEntries, scoped.session.id).filter((item) => !skip.has(item.id))];
	}, [scoped, sessionMenuEntries, switchItemFor, t]);
	const projectActionsFor = useCallback((workspace: WorkspaceSummary): CommandItemModel[] => {
		const canPin = workspace.id !== STANDALONE_WORKSPACE_ID && !workspace.hostId;
		return buildProjectActions(workspace, {
			canPin,
			isPinned: canPin && pinnedProjectIds.includes(workspace.id),
			restarting: restartingProjectIds.has(sessionUiKey(workspace.id, workspace.hostId)),
			hasOrchestrator: Boolean(findProjectOrchestrator(workspaces, workspace.id) || (!workspace.shared && projectBotOf(workspace, orchestrators))),
			setPinned: (pinned) => useSidebarOrderStore.getState().setProjectPinned(workspace.id, pinned),
			copyPath: () => copyToClipboard(workspace.path),
			// Remote projects remove through their host, which the sidebar handles.
			...(removeProject && !workspace.hostId ? { remove: () => setRemoveTarget(workspace) } : {}),
		}, t);
	}, [workspaces, orchestrators, pinnedProjectIds, restartingProjectIds, copyToClipboard, removeProject, t]);
	const menuViewItems = useMemo((): CommandItemModel[] => {
		switch (view.mode) {
			case "menu-submenu":
				return menuSession ? menuEntryCommands(findSubmenuEntries(sessionMenuEntries, view.entryId) ?? [], menuSession.id) : [];
			case "go-to":
				return goToCommands(rootItems, view.target);
			case "choices":
				return buildChoiceCommands(view.menu, t, prefs);
			case "rename-session": {
				const name = query.trim();
				return [{
					id: "rename:commit",
					group: "current",
					title: name || (menuSession?.title ?? ""),
					subtitle: t("shell.rename"),
					disabled: !menuSession || !name || name === menuSession.title,
					action: { kind: "run", run: () => {
						// Shows at once everywhere; a failure rolls back and says so.
						if (menuSession) void commitSessionRename(queryClient, menuSession, name);
					} },
				}];
			}
			case "project-actions": {
				const workspace = findProject(view.projectId, view.hostId);
				return workspace ? projectActionsFor(workspace) : [];
			}
			default:
				return [];
		}
	}, [view, rootItems, menuSession, sessionMenuEntries, prefs, query, findProject, projectActionsFor, queryClient, t]);
	// On the blank list: the open session's own menu under its name, and the
	// project's remaining sidebar-menu actions beside the ones above.
	const rootContextItems = useMemo((): CommandItemModel[] => {
		if (view.mode !== "root") return [];
		// The blank list keeps a session's few main actions; the rest wait for a search.
		const sessionRows = currentSession
			? [...switchItemFor(currentSession.id), ...paletteMenuRows(sessionMenuEntries, currentSession.id).filter((item) => item.id !== "menu:session-copy-branch")]
				.map((item) => ({ ...item, group: "session" as const, ...(BLANK_SESSION_ACTIONS.has(item.id) ? {} : { searchOnly: true }) }))
			: [];
		const projectRows = currentProject
			? projectActionsFor(currentProject)
				.filter((item) => ["project-action:board", "project-action:copy-path", "project-action:pin", "project-action:remove"].includes(item.id))
				// Removing waits for a search, so it never sits in the default list.
				.map((item) => (item.id === "project-action:remove" ? { ...item, searchOnly: true } : item))
			: [];
		// On a session page the project's actions wait for a search too.
		return [...sessionRows, ...(currentSession ? projectRows.map((item) => ({ ...item, searchOnly: true })) : projectRows)];
	}, [view.mode, currentSession, currentProject, sessionMenuEntries, switchItemFor, projectActionsFor]);
	const filePickerWorkspace = view.mode === "file-session-picker"
		? workspaces.find((workspace) => workspace.id === view.projectId && (workspace.hostId ?? "") === (params.hostId ?? ""))
		: undefined;
	const fileSessionItems = useMemo(
		() => filePickerWorkspace ? buildFileSessionCommands(filePickerWorkspace) : [],
		[filePickerWorkspace],
	);
	const exactFileMatches = useMemo(
		() => exactFileSearchEnabled && exactFileSearchQuery.data ? exactFileSearchQuery.data.results : [],
		[exactFileSearchEnabled, exactFileSearchQuery.data],
	);
	const fileItems = useMemo(
		() => activeFileTarget && fileSearchEnabled
			? exactFileMatches.length > 0
				? buildWorkspaceFileCommands(activeFileTarget, exactFileMatches)
				: exactFileSearchEnabled && !exactFileSearchQuery.isSuccess
					? []
					: fileSearchQuery.data
						? buildWorkspaceFileCommands(activeFileTarget, fileSearchQuery.data.results, parsedFileQuery.line)
						: []
			: [],
		[activeFileTarget, exactFileMatches, exactFileSearchEnabled, exactFileSearchQuery.isSuccess, fileSearchEnabled, fileSearchQuery.data, parsedFileQuery.line],
	);
	const contentItems = useMemo(
		() => contentTarget && contentSearchEnabled && contentSearchQuery.data
			? buildContentSearchCommands(contentTarget, contentSearchQuery.data.results)
			: [],
		[contentTarget, contentSearchEnabled, contentSearchQuery.data],
	);
	const findLocalChatWorkspace = useCallback(
		(sessionId: string | undefined) => workspaces.find((workspace) =>
			!workspace.hostId && workspace.kind !== "cloud"
			&& workspace.sessions.some((session) => session.id === sessionId && !session.hostId && !session.cloud)),
		[workspaces],
	);
	const findCloudChatWorkspace = useCallback(
		(sessionId: string | undefined) => workspaces.find((workspace) =>
			workspace.kind === "cloud" && workspace.sessions.some((session) => session.id === sessionId && session.cloud)),
		[workspaces],
	);
	// A chat this machine or Cloud holds; Cloud's hits are kept only for sessions listed here.
	const findChatWorkspace = useCallback(
		(sessionId: string | undefined) => findLocalChatWorkspace(sessionId) ?? findCloudChatWorkspace(sessionId),
		[findCloudChatWorkspace, findLocalChatWorkspace],
	);
	const chatItems = useMemo(
		() => {
			if (!chatSearchEnabled) return [];
			const hits = [
				...(chatSearchQuery.data?.results ?? []).filter((hit) => findLocalChatWorkspace(hit.sessionId)),
				...(cloudReady ? cloudChatSearchQuery.data?.results ?? [] : []).filter((hit) => findCloudChatWorkspace(hit.sessionId)),
			];
			return buildChatSearchCommands(hits, t, (hit) => {
				const workspace = findChatWorkspace(hit.sessionId);
				const session = workspace?.sessions.find((session) => session.id === hit.sessionId);
				return {
					title: session?.title,
					session,
					// The project is named only when it is not the one on screen.
					place: workspace && workspace.id !== currentProjectId ? workspace.name : undefined,
				};
			});
		},
		[currentProjectId, chatSearchEnabled, chatSearchQuery.data, cloudChatSearchQuery.data, cloudReady, findChatWorkspace, findCloudChatWorkspace, findLocalChatWorkspace, t],
	);
	// Session-text rows are only shown once the query has settled, so a row the
	// person is about to press cannot be replaced by a later response.
	const sessionSearchSettled = normalizedSessionQuery === query.trim();
	// Past-session rows kept from the previous query while this one answers are
	// shown but disabled: they may not match what is typed now, so neither a
	// click, the arrow keys nor Enter can pick one until this query's rows land.
	const sessionRowsStale = !sessionSearchRows.current;
	// Artifacts whose name (or project) matches, best first; none until something is
	// typed. Read only while the palette is open on its root list; closed, the
	// palette neither reads them nor re-renders on their updates.
	const artifactsShown = isOpen && view.mode === "root";
	const { groups: artifactGroups, hostLabels: artifactHostLabels, remote: remoteWorkspaceQuery } = useAllArtifacts({ enabled: artifactsShown });
	// The opens are read again each time the palette opens.
	const openedArtifacts = useMemo(() => (artifactsShown ? readOpenedArtifacts() : NO_OPENED_ARTIFACTS), [artifactsShown]);
	const searchingArtifacts = artifactsShown && query.trim() !== "";
	const rankedArtifacts = useMemo(
		() => (searchingArtifacts ? rankArtifacts(pickerArtifacts(artifactGroups, openedArtifacts, { includeBundles: true })) : NO_ARTIFACTS),
		[searchingArtifacts, artifactGroups, openedArtifacts],
	);
	const artifactItems = useMemo(() => {
		if (!searchingArtifacts) return [];
		return buildArtifactCommands(searchArtifacts(rankedArtifacts, query), artifactHostLabels).map((item) => {
			const Icon = item.action?.kind === "open-artifact" ? artifactFileIcon(item.action.row) : undefined;
			return Icon ? { ...item, icon: <Icon aria-hidden="true" /> } : item;
		});
	}, [searchingArtifacts, query, rankedArtifacts, artifactHostLabels]);
	const sessionSearchItems = useMemo(() => {
		if (!sessionSearchSettled) return [];
		const items = buildSessionSearchCommands(sessionSearchHits, query.trim(), t, [...workspaces, ...remoteWorkspaceQuery.data], orchestrators);
		return sessionRowsStale ? items.map((item) => ({ ...item, disabled: true })) : items;
	}, [sessionSearchHits, query, sessionSearchSettled, sessionRowsStale, t, workspaces, remoteWorkspaceQuery.data, orchestrators]);

	const groups = useMemo(() => {
		if (view.mode === "session-actions") {
			return [{ id: "actions", label: "", items: filterCommands(sessionActionItems, query) }];
		}
		if (view.mode === "file-session-picker") {
			return [{ id: "file-sessions", label: "", items: filterCommands(fileSessionItems, query) }];
		}
		if (view.mode === "file-search") {
			return displayGroups([...fileItems, ...contentItems], query, t, PALETTE_FILE_VIEW_ROWS);
		}
		if (view.mode !== "root") {
			// Renaming shows its one row whatever is typed; other lists filter.
			return [{ id: "menu", label: "", items: view.mode === "rename-session" ? menuViewItems : filterCommands(menuViewItems, query) }];
		}
		// On a session page the project's actions and Copy branch wait for a search.
		const shownRootItems = currentSession
			? rootItems.map((item) => (item.group === "current" || item.id === "current-copy-branch" ? { ...item, searchOnly: true } : item))
			: rootItems;
		// The daemon puts a pasted PR link's owner first even when nothing in it matched; its PR row already opens it.
		const localGroups = displayGroups([...shownRootItems, ...rootContextItems, ...artifactItems], query, t);
		const pullRequestRows = localGroups.find((group) => group.id === "prs")?.items ?? [];
		const owners = namedPullRequestSessions(pullRequestRows, query);
		const ownerOnly = new Set(sessionSearchHits
			.filter((hit) => !hit.hostId && !hit.sessionMatches && !hit.messageId && !hit.reviewId && owners.has(hit.sessionId))
			.map((hit) => hit.sessionId));
		// A message the session-text group already lists is not repeated as a chat row.
		const textMatches = arrangeTextMatches(query, chatItems, sessionSearchItems.filter(({ action }) =>
			action?.kind !== "open-search-result" || action.hostId || !ownerOnly.has(action.sessionId)));
		// The open session's menu offers its main PR too; the Pull requests group says it once.
		const menuPR = currentSession && primaryPR(currentSession);
		const repeatedPRCommands = new Set(pullRequestRows.flatMap(({ action }) =>
			(action?.kind === "open-pr" || action?.kind === "copy-pr-url") && action.url === menuPR?.url
				? [action.kind === "open-pr" ? "menu:session-open-pr" : "menu:session-copy-pr"]
				: []));
		const commandGroups = [...localGroups, ...displayGroups(textMatches.chats, query, t)]
			.map((group) => (group.id === "session" ? { ...group, items: group.items.filter((item) => !repeatedPRCommands.has(item.id)) } : group))
			.filter((group) => group.items.length > 0)
			// Orchestrator V2 shows projects as orchestrators.
			.map((group) => (orchestrators && group.id === "projects" ? { ...group, label: t("shell.orchestrators") } : group));
		// Recents are a jumping-off point, so they sit last, capped, and skip
		// sessions Needs attention already lists. Once a query is typed, transcript
		// matches follow the commands and sessions, ahead of files and chats.
		const recents = normalizedSessionQuery === "";
		// The open session heads the list with its own actions, so it is listed too.
		const listed = new Set([
			...(recents && currentSession ? [currentSession.id] : []),
			// Needs attention and session rows are "attention:<id>" and "session:<id>".
			...commandGroups.flatMap((group) => (group.id === "attention" || group.id === "sessions"
				? group.items.map((item) => item.id.slice(item.id.indexOf(":") + 1))
				: [])),
		]);
		// A typed query keeps a listed session's text row when it opens at a message,
		// or when the name lacks the words, so its session row may be far down.
		const repeated = new Set(sessionSearchHits
			.filter((hit) => !hit.hostId && listed.has(hit.sessionId) && (recents || (hit.namedForQuery && !hit.messageId)))
			.map((hit) => hit.sessionId));
		const searchRows = textMatches.sessions
			.filter((item) => item.action?.kind !== "open-search-result" || item.action.hostId || !repeated.has(item.action.sessionId))
			.slice(0, recents ? PALETTE_RECENTS_LIMIT : undefined);
		if (searchRows.length === 0) return commandGroups;
		const searchGroup = { id: "search" as const, label: recents ? t("command.recentSessions") : t("command.sessionText"), items: searchRows };
		if (recents || textMatches.chatsFirst) return [...commandGroups, searchGroup];
		const at = commandGroups.findIndex((group) => isSearchGroup(group.id as CommandItemModel["group"]));
		return at === -1 ? [...commandGroups, searchGroup] : [...commandGroups.slice(0, at), searchGroup, ...commandGroups.slice(at)];
	}, [view.mode, rootItems, rootContextItems, artifactItems, currentSession, sessionActionItems, fileSessionItems, menuViewItems, fileItems, contentItems, chatItems, sessionSearchItems, sessionSearchHits, normalizedSessionQuery, query, normalizedFileQuery, orchestrators, t, i18n.resolvedLanguage]);

	const visibleItems = useMemo(() => groups.flatMap((group) => group.items), [groups]);
	// Rows a search found for an earlier query stay visible while the next one
	// answers, but are never picked for Enter on their own.
	const searchStale = normalizedFileQuery !== query.trim()
		|| fileSearchQuery.isPlaceholderData
		|| (exactFileSearchEnabled && !exactFileSearchQuery.isSuccess)
		|| contentSearchQuery.isPlaceholderData
		|| chatSearchQuery.isPlaceholderData
		|| cloudChatSearchQuery.isPlaceholderData;
	// What was highlighted at the last commit, and for which search.
	const highlightedRef = useRef<{ search: string; item: CommandItemModel } | null>(null);
	const autoSelectable = (item: CommandItemModel) => !item.disabled && !(searchStale && isSearchGroup(item.group));
	const searchKey = `${view.mode}:${query.trim()}`;
	const heldItem = (() => {
		const held = highlightedRef.current;
		if (held?.search !== searchKey || (!selectedValue && !isTextMatch(held.item))) return undefined;
		const session = textMatchSession(held.item);
		const enabled = visibleItems.filter((item) => !item.disabled);
		return enabled.find((item) => item.id === held.item.id)
			?? (session ? enabled.find((item) => textMatchSession(item) === session) : undefined);
	})();
	const value =
		(visibleItems.some((item) => item.id === selectedValue && !item.disabled)
			? selectedValue
			: (heldItem ?? visibleItems.find(autoSelectable) ?? (searchStale ? undefined : visibleItems[0]))?.id) ?? "";

	// Arrowing through Color theme previews each theme; leaving the list without
	// picking one puts the saved theme back.
	const previewTheme = view.mode === "choices" && view.menu === "color-theme" ? choiceValue(value) : undefined;
	useEffect(() => {
		if (!previewTheme) return;
		previewDocumentThemeStyle(previewTheme as Parameters<typeof previewDocumentThemeStyle>[0], useUiStore.getState().themeStyle);
		return () => previewDocumentThemeStyle(null, useUiStore.getState().themeStyle);
	}, [previewTheme]);

	const resetTransient = useCallback(() => {
		runGenerationRef.current += 1;
		setQuery("");
		setDebouncedQuery("");
		setSelectedValue("");
		setError(null);
	}, []);

	const closePalette = useCallback(() => {
		// Keep the current query visible while Radix plays the closing animation.
		// Clearing it here causes the palette to flash an empty search before it
		// is removed, especially when an action also changes the theme.
		runGenerationRef.current += 1;
		// An action still running belongs to the closed palette; the next open
		// must not have its rows blocked by it.
		pendingRef.current = null;
		setPendingId(null);
		setOpen(false);
		setView({ mode: "root" });
		if (closeResetTimerRef.current !== null) window.clearTimeout(closeResetTimerRef.current);
		// Reduced-motion mode disables the closing animation, so keep a fallback
		// reset for environments where no animationend event will arrive.
		closeResetTimerRef.current = window.setTimeout(() => {
			closeResetTimerRef.current = null;
			if (!useUiStore.getState().isCommandPaletteOpen) resetTransient();
		}, 150);
		// Hand focus back to where it was (a terminal, the composer), unless the
		// command already moved it somewhere on purpose.
		const returnTo = returnFocusRef.current;
		returnFocusRef.current = null;
		window.setTimeout(() => {
			const active = document.activeElement;
			if (returnTo instanceof HTMLElement && returnTo.isConnected && (!active || active === document.body)) returnTo.focus();
		}, 160);
	}, [resetTransient, setOpen]);
	// The import flow has its own cloud/query/dialog subtree. Mounting it beside a
	// permanently retained palette made every palette render pay for an unrelated
	// feature. Mount it only after the user chooses New project, then pulse its
	// existing programmatic-open signal on the following commit (the flow seeds its
	// signal ref on mount, so doing both in one render would intentionally no-op).
	useEffect(() => {
		if (!createProjectFlowMounted || !createProjectFlowPendingOpen) return;
		setCreateProjectFlowPendingOpen(false);
		setCreateProjectFlowOpenSignal((current) => current + 1);
	}, [createProjectFlowMounted, createProjectFlowPendingOpen]);
	const openNewProject = useCallback(() => {
		closePalette();
		// In V2 the sidebar's New orchestrator dialog answers the same request as ⌘N.
		if (orchestrators) {
			useUiStore.getState().requestCreateProject();
			return;
		}
		setCreateProjectFlowStatus("opening");
		setCreateProjectFlowPendingOpen(true);
	}, [closePalette, orchestrators]);
	const handleCreateProjectFlowActiveChange = useCallback((active: boolean) => {
		setCreateProjectFlowStatus((current) => {
			if (active) return "open";
			return current === "open" ? "idle" : current;
		});
	}, []);
	const openExistingProject = useCallback(
		(path: string) => {
			const workspace = workspaces.find((candidate) => candidate.path === path);
			if (!workspace) return;
			closePalette();
			void navigate({ to: "/projects/$projectId", params: { projectId: workspace.id } });
		},
		[closePalette, navigate, workspaces],
	);

	const resetAfterClose = useCallback(() => {
		if (closeResetTimerRef.current !== null) {
			window.clearTimeout(closeResetTimerRef.current);
			closeResetTimerRef.current = null;
		}
		if (!useUiStore.getState().isCommandPaletteOpen) resetTransient();
	}, [resetTransient]);

	useEffect(
		() => () => {
			if (closeResetTimerRef.current !== null) window.clearTimeout(closeResetTimerRef.current);
		},
		[],
	);

	const handlePaletteAnimationEnd = useCallback(
		(event: AnimationEvent<HTMLDivElement>) => {
			if (event.target === event.currentTarget) resetAfterClose();
		},
		[resetAfterClose],
	);

	const popView = useCallback(() => {
		const current = viewRef.current;
		if (current.mode === "file-search" && current.parent === "picker") {
			setView({ mode: "file-session-picker", projectId: current.target.projectId });
		} else if ("parent" in current && typeof current.parent === "object") {
			setView(current.parent);
		} else {
			setView({ mode: "root" });
		}
		resetTransient();
	}, [resetTransient]);

	const pushView = useCallback(
		(next: PaletteView) => {
			setView(next);
			resetTransient();
		},
		[resetTransient],
	);

	const requestDismiss = useCallback(
		(target: "pop" | "close") => {
			if (target === "close" || viewRef.current.mode === "root") {
				closePalette();
			} else {
				popView();
			}
		},
		[closePalette, popView],
	);

	useEffect(() => {
		if (view.mode === "session-actions" && !scoped) {
			setView({ mode: "root" });
			setQuery("");
			setSelectedValue("");
			setError(t("command.sessionUnavailable"));
		}
	}, [view, scoped, t]);

	const toggleTheme = useCallback(() => toggleThemePreference(), [toggleThemePreference]);

	const navigateToTarget = useCallback(
		(target: NavigateTarget) => {
			switch (target.to) {
				case "/":
				case "/usage":
				case "/automations":
				case "/artifacts":
				case "/pull-requests":
					void navigate({ to: target.to });
					break;
				case "/settings":
					// Modal — do not route to /settings (that legacy path redirects home).
					useUiStore.getState().openGlobalSettings();
					break;
				case "/sessions/$sessionId":
					void navigate({ to: target.to, params: target.params });
					break;
				case "/projects/$projectId":
				case "/host/$hostId/project/$projectId":
					void navigate({ to: target.to, params: target.params });
					break;
				case "/projects/$projectId/settings":
					useUiStore.getState().openProjectSettings(target.params.projectId, { hostId: target.hostId, cloudOrgId: target.hostId ? undefined : workspaces.find((workspace) => workspace.id === target.params.projectId)?.cloudOrgId });
					break;
				case "/projects/$projectId/sessions/$sessionId":
				case "/host/$hostId/project/$projectId/session/$sessionId":
				case "/host/$hostId/session/$sessionId":
					void navigate({ to: target.to, params: target.params });
					break;
			}
		},
		[navigate, workspaces],
	);

	const sessionRoute = useCallback(
		(projectId: string, sessionId: string): Extract<NavigateTarget, { to: "/sessions/$sessionId" | "/projects/$projectId/sessions/$sessionId" }> => {
			// A search hit for a standalone session carries no project id at all.
			return !projectId || projectId === STANDALONE_WORKSPACE_ID
				? { to: "/sessions/$sessionId", params: { sessionId } }
				: { to: "/projects/$projectId/sessions/$sessionId", params: { projectId, sessionId } };
		},
		[],
	);

	// A session on another machine opens on that machine's route.
	const hostSessionRoute = useCallback((hostId: string | undefined, projectId: string, sessionId: string): NavigateTarget => {
		if (hostId) {
			return !projectId || projectId === STANDALONE_WORKSPACE_ID
				? { to: "/host/$hostId/session/$sessionId", params: { hostId, sessionId } }
				: {
					to: "/host/$hostId/project/$projectId/session/$sessionId",
					params: { hostId, projectId, sessionId },
				};
		}
		return sessionRoute(projectId, sessionId);
	}, [sessionRoute]);

	const fileSessionRoute = useCallback(
		(target: WorkspaceFileSearchTarget): NavigateTarget => hostSessionRoute(target.hostId, target.projectId, target.sessionId),
		[hostSessionRoute],
	);

	// The machine a listed project is on, which is not always the one on screen.
	const projectHostId = useCallback((projectId: string) => {
		const listed = workspaces.filter((workspace) => workspace.id === projectId);
		return (listed.find((workspace) => (workspace.hostId ?? "") === (params.hostId ?? "")) ?? listed[0])?.hostId;
	}, [params.hostId, workspaces]);

	const blockedByRestart = useCallback((projectId: string) => {
		if (!useUiStore.getState().restartingProjectIds.has(projectId)) return false;
		setError(t("command.orchestratorRestarting"));
		return true;
	}, [t]);

	const openOrchestrator = useCallback(
		async (projectId: string, isCurrentRun: () => boolean, hostId?: string) => {
			const workspace = findProject(projectId, hostId);
			if (workspace && projectBotOf(workspace, orchestrators)) {
				void navigate(projectBotTarget(workspace));
				closePalette();
				return;
			}
			if (blockedByRestart(projectId)) return;
			const orchestrator = findProjectOrchestrator(workspaces, projectId);
			if (orchestrator) {
				navigateToTarget(sessionRoute(projectId, orchestrator.id));
				closePalette();
				return;
			}
			// Cloud projects carry no local orchestrator-agent config; spawn the
			// orchestrator as a cloud session in its own sandbox instead of falling
			// through to the project-settings page.
			if (workspace?.kind === "cloud") {
				const sessionId = await spawnCloudOrchestrator(queryClient, projectId);
				await queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
				navigateToTarget(sessionRoute(projectId, sessionId));
				if (isCurrentRun()) closePalette();
				return;
			}
			if (!workspace) return;
			// A project that lost its orchestrator agent starts on the ranked
			// default: the daemon fills the empty role as it starts.
			let sessionId: string;
			try {
				sessionId = await spawnOrchestrator(projectId, "command_palette");
			} catch (err) {
				if (apiErrorCode(err) === "AGENT_REQUIRED") {
					useUiStore.getState().openProjectSettings(projectId, { section: "agents" });
					if (isCurrentRun()) closePalette();
					return;
				}
				throw err;
			}
			await queryClient.invalidateQueries({ queryKey: workspaceQueryKey });
			navigateToTarget(sessionRoute(projectId, sessionId));
			// A palette reopened while the spawn ran stays open.
			if (isCurrentRun()) closePalette();
		},
		[workspaces, findProject, orchestrators, navigate, navigateToTarget, queryClient, closePalette, blockedByRestart, sessionRoute],
	);

	const resumeSession = useCallback(
		async (sessionId: string) => {
			const result = await restoreSessionById(sessionId);
			if (result.status === "success") return null;
			if (result.status === "not_resumable") return t("command.resumeNotResumable");
			return result.message;
		},
		[restoreSessionById, t],
	);

	const runAction = useCallback(
		async (item: CommandItemModel) => {
			const action = item.action;
			if (!action) return;
			setError(null);
			const owner = Symbol(item.id);
			pendingRef.current = owner;
			setPendingId(item.id);
			const generation = runGenerationRef.current;
			const isCurrentRun = () => runGenerationRef.current === generation;
			try {
				// Actions that open another modal hand the backdrop over to it. A New
				// task blocked by a restart keeps the palette open, so it has none.
				const blockedTask = action.kind === "open-new-task" && (
					useUiStore.getState().restartingProjectIds.has(sessionUiKey(action.projectId, action.hostId))
					|| useUiStore.getState().provisioningProjectIds.has(sessionUiKey(action.projectId, action.hostId ?? projectHostId(action.projectId)))
				);
				// New task opens a modal only for a cloud project; others get a page.
				const taskOpensModal = action.kind === "open-new-task" && !action.hostId
					&& workspaces.some((workspace) => workspace.id === action.projectId && workspace.kind === CLOUD_PROJECT_KIND);
				if (opensModal(action, taskOpensModal) && !blockedTask) beginModalHandoff();
				switch (action.kind) {
					case "navigate":
						navigateToTarget(action.target);
						closePalette();
						break;
					case "toggle-theme":
						toggleTheme();
						closePalette();
						break;
					case "copy-branch":
						await aoBridge.clipboard.writeText(action.branch);
						showGlobalToast(t("shell.copied"));
						if (!isCurrentRun()) break;
						closePalette();
						break;
					case "open-shared-link":
						closePalette();
						requestOpenShareLink();
						break;
					case "report-problem": {
						const failure = await startProblemReport(daemonStatus.state);
						if (failure) throw new Error(failure);
						if (!isCurrentRun()) break;
						closePalette();
						break;
					}
				case "open-artifact":
					void navigate({ to: "/artifacts" });
					useArtifactsViewStore.getState().requestOpenArtifact({ row: action.row, projectName: action.projectName });
					closePalette();
					break;
				case "open-pr":
					await aoBridge.app.openExternal(action.url);
					if (!isCurrentRun()) break;
					closePalette();
					break;
				case "copy-pr-url":
					await aoBridge.clipboard.writeText(action.url);
					showGlobalToast(t("shell.copied"));
					if (!isCurrentRun()) break;
					closePalette();
					break;
				case "trigger-review": {
					const { error: triggerError } = await apiClient.POST("/api/v1/sessions/{sessionId}/reviews/trigger", {
						params: { path: { sessionId: action.sessionId } },
					});
					if (triggerError) throw apiErrorException(triggerError, "Unable to start review");
					await queryClient.invalidateQueries({ queryKey: ["session-reviews", action.sessionId] });
					await queryClient.invalidateQueries({ queryKey: workspaceQueryKey });
					if (!isCurrentRun()) break;
					closePalette();
					break;
				}
				case "open-session-actions":
					pushView({ mode: "session-actions", sessionId: action.sessionId });
					break;
				case "open-view":
					pushView({ ...action.view, parent: viewRef.current });
					// Like opening the submenu in the context menu (Open in looks for new terminals).
					if (action.view.mode === "menu-submenu") findSubmenuOwner(sessionMenuEntries, action.view.entryId)?.onOpenChange?.(true);
					break;
				case "run":
					action.run();
					if (!item.keepOpen) closePalette();
					break;
				case "open-file-search":
					if (action.target) {
						pushView({
							mode: "file-search",
							target: action.target,
							parent: viewRef.current.mode === "file-session-picker" ? "picker" : "root",
						});
					} else {
						pushView({ mode: "file-session-picker", projectId: action.projectId });
					}
					break;
				case "open-workspace-file": {
					useUiStore.getState().requestWorkspaceFileOpen(
						action.target.sessionId,
						action.path,
						action.target.hostId,
						undefined,
						action.line,
					);
					const alreadyOpen = params.sessionId === action.target.sessionId
						&& (params.hostId ?? "") === (action.target.hostId ?? "");
					if (!alreadyOpen) navigateToTarget(fileSessionRoute(action.target));
					closePalette();
					break;
				}
				case "open-chat-message": {
					const workspace = findChatWorkspace(action.sessionId);
					if (!workspace || !action.sessionId) {
						setError(t("command.chatSessionUnavailable"));
						break;
					}
					navigateToTarget(sessionRoute(workspace.id, action.sessionId));
					useUiStore.getState().requestChatMessageFocus(action.sessionId, action.messageId, action.text, action.reviewId);
					closePalette();
					break;
				}
				case "open-settings-section":
					closePalette();
					useUiStore.getState().openGlobalSettings(action.section, action.focus ? { focusSetting: action.focus } : undefined);
					break;
				case "open-session-import":
					closePalette();
					if (action.projectId) useSessionImportStore.getState().openProjectImport(action.projectId);
					else useSessionImportStore.getState().openFolderImport();
					break;
				case "run-shortcut": {
					closePalette();
					// After the palette has closed, so the action sees the screen
					// it was asked about, not the palette.
					const shortcut = action.shortcut;
					window.setTimeout(() => runAppShortcut({ id: shortcut }), 0);
					break;
				}
				case "resume-session": {
					const message = await resumeSession(action.sessionId);
					if (!isCurrentRun()) break;
					if (message) {
						setError(message);
						break;
					}
					navigateToTarget(sessionRoute(action.projectId, action.sessionId));
						closePalette();
						break;
					}
					case "open-search-result": {
						// Hand the match to the session before navigating: the Chat
						// timeline is mounted by the shell, so it picks the target up
						// when it renders rather than from route state. A session on
						// another machine opens on that machine's route.
						revealSessionSearchMatch(action);
						navigateToTarget(hostSessionRoute(action.hostId, action.projectId, action.sessionId));
						closePalette();
						break;
					}
					case "copy-resume-command":
						await aoBridge.clipboard.writeText(action.command);
						showGlobalToast(t("shell.copied"));
						if (!isCurrentRun()) break;
						closePalette();
						break;
					case "open-new-task":
						if (blockedByRestart(sessionUiKey(action.projectId, action.hostId))) break;
						// New task opens the new chat page (a cloud project, the New task
						// modal), like ⌘N, after the palette closes.
						closePalette();
						openNewTask({
							projectId: action.projectId,
							hostId: action.hostId ?? projectHostId(action.projectId),
							isNewChatRoute: isNewChatLocation(),
							localWorkspaces: workspaces,
							navigate,
						});
						break;
					case "open-new-project":
						openNewProject();
						break;
					case "open-orchestrator":
							await openOrchestrator(action.projectId, isCurrentRun, action.hostId);
							break;
					case "open-archive": {
						// Over the current page, with no navigation. The palette's own
						// focus goes with it, so the modal returns to where the palette
						// was opened from (a composer, a terminal) when it closes.
						const returnFocus = returnFocusRef.current;
						useUiStore.getState().openArchive({
							...(action.projectId ? { projectId: action.projectId } : {}),
							hostId: action.hostId ?? (action.projectId ? projectHostId(action.projectId) : params.hostId),
							returnFocus: returnFocus instanceof HTMLElement ? returnFocus : null,
						});
						closePalette();
						break;
					}
				}
			} catch (err) {
				if (isCurrentRun()) setError(err instanceof Error ? err.message : t("command.failed"));
			} finally {
				if (pendingRef.current === owner) {
					pendingRef.current = null;
					setPendingId(null);
				}
			}
		},
		[daemonStatus.state, findChatWorkspace, sessionMenuEntries, navigate, navigateToTarget, closePalette, toggleTheme, openOrchestrator, resumeSession, pushView, blockedByRestart, openNewProject, queryClient, t, params.hostId, params.sessionId, fileSessionRoute, hostSessionRoute, projectHostId, returnFocusRef, sessionRoute, showGlobalToast, workspaces],
	);

	const onSelectItem = useCallback(
		(item: CommandItemModel, secondary = false) => {
			const chosen = secondary ? { ...item, action: item.secondaryAction } : item;
			if (chosen.disabled || !chosen.action) return;
			if (pendingRef.current) return;
			markCommandPick();
			// A row that does what a shortcut does counts as that shortcut run from Cmd+K,
			// whichever action runs it. Its secondary action is something else.
			if (!secondary && item.shortcut) uiUsage.shortcutUsed(item.shortcut, "cmdk");
			// What this pick opens or switches to is attributed to Cmd+K.
			uiUsage.noteIntent("cmdk");
			void runAction(chosen);
		},
		[markCommandPick, runAction],
	);

	const hasChildModalOpen = createProjectFlowStatus !== "idle" || archiveTarget !== null || removeTarget !== null;
	useEffect(() => {
		onKeepMountedChange(hasChildModalOpen);
		return () => onKeepMountedChange(false);
	}, [hasChildModalOpen, onKeepMountedChange]);

	dismissRef.current = () => requestDismiss("close");
	useEffect(() => () => { dismissRef.current = null; }, [dismissRef]);

	useEffect(() => {
		if (!pendingQuickOpenRef.current) return;
		pendingQuickOpenRef.current = false;
		resetTransient();
		setView(currentFileTarget ? { mode: "file-search", target: currentFileTarget, parent: "root" } : { mode: "root" });
	}, [quickOpenNonce, pendingQuickOpenRef, currentFileTarget, resetTransient]);

	// Digits belong to the palette's own list while it is open.
	useEffect(() => {
		if (!isOpen) return;
		const swallowIndexedChords = (event: KeyboardEvent) => {
			if ((event.metaKey || event.ctrlKey) && /^[1-9]$/.test(event.key)) {
				event.preventDefault();
				event.stopPropagation();
			}
		};
		window.addEventListener("keydown", swallowIndexedChords, true);
		return () => window.removeEventListener("keydown", swallowIndexedChords, true);
	}, [isOpen]);


	const keybindingOverrides = useKeybindingsStore((store) => store.overrides);
	const shortcutKeys = useCallback((id: AppShortcutId) => {
		const binding = effectiveShortcutBindings(id, isMac, keybindingOverrides)[0];
		return binding ? shortcutBindingKeys(binding, isMac) : undefined;
	}, [keybindingOverrides]);

	const fileSearchSession = view.mode === "file-search"
		? workspaces
			.find((workspace) => workspace.id === view.target.projectId
				&& (workspace.hostId ?? "") === (view.target.hostId ?? ""))
			?.sessions.find((session) => session.id === view.target.sessionId)
		: undefined;
	const contextLabel =
		view.mode === "session-actions" || view.mode === "rename-session"
			? (scoped?.session.title ?? menuSession?.title ?? t("command.sessionFallback"))
			: view.mode === "menu-submenu" || view.mode === "choices" || view.mode === "go-to"
				? view.title
				: view.mode === "project-actions"
					? (findProject(view.projectId, view.hostId)?.name ?? "")
			: view.mode === "file-session-picker"
					? t("command.chooseFileSession")
					: view.mode === "file-search"
						? (fileSearchSession?.title ?? t("command.sessionFallback"))
						: "";
	const typedQuery = query.trim();
	const fileSearchActive = view.mode === "file-search";
	const searchCatchingUp = typedQuery.length >= PALETTE_FILE_SEARCH_MIN_CHARS
		&& normalizedFileQuery !== typedQuery
		&& (view.mode === "root" || view.mode === "file-search");
	const searching = searchCatchingUp
		|| (fileSearchEnabled && fileSearchQuery.isFetching)
		|| (exactFileSearchEnabled && exactFileSearchQuery.isFetching)
		|| (contentSearchEnabled && contentSearchQuery.isFetching)
		|| (chatSearchEnabled && (chatSearchQuery.isFetching || cloudChatSearchQuery.isFetching));
	const searchingPastSessions = sessionSearchEnabled && sessionSearchSettled && sessionSearchPending;
	const activeFileSearchError = fileSearchQuery.error ?? (exactFileSearchEnabled ? exactFileSearchQuery.error : null);
	const fileSearchError = fileSearchActive && !searchCatchingUp && activeFileSearchError
		? (activeFileSearchError instanceof Error ? activeFileSearchError.message : t("command.searchFilesError"))
		: null;
	const contentSearchError = contentSearchEnabled && !searchCatchingUp && contentSearchQuery.error
		? (contentSearchQuery.error instanceof Error ? contentSearchQuery.error.message : t("command.searchContentError"))
		: null;
	const chatSearchError = chatSearchEnabled && !searchCatchingUp && chatSearchQuery.error
		? (chatSearchQuery.error instanceof Error ? chatSearchQuery.error.message : t("command.searchChatsError"))
		: null;
	const cloudChatSearchError = chatSearchEnabled && !searchCatchingUp && cloudReady && cloudChatSearchQuery.data?.failed
		? t("command.searchChatsError")
		: null;
	// One notice for everything that went wrong, so a daemon that is down reads
	// as one problem rather than three red boxes.
	const sessionSearchError = sessionSearchEnabled && sessionSearchSettled && sessionSearchQuery.error
		? (sessionSearchQuery.error instanceof Error ? sessionSearchQuery.error.message : t("command.searchSessionsError"))
		: null;
	const notices = [...new Set([error, fileSearchError, contentSearchError, chatSearchError, cloudChatSearchError, sessionSearchError].filter((message): message is string => Boolean(message)))];
	const selectedItem = visibleItems.find((item) => item.id === value);
	useEffect(() => {
		highlightedRef.current = selectedItem ? { search: searchKey, item: selectedItem } : null;
	}, [searchKey, selectedItem]);
	// cmdk names the highlighted row to screen readers only after an arrow key or pointer move.
	useEffect(() => {
		const rows = inputRef.current?.closest("[cmdk-root]")?.querySelectorAll("[cmdk-item]") ?? [];
		const row = value ? Array.from(rows).find((element) => element.getAttribute("data-value") === value) : undefined;
		if (row) inputRef.current?.setAttribute("aria-activedescendant", row.id);
		else inputRef.current?.removeAttribute("aria-activedescendant");
	});
	// Rows that land above the highlighted one must not push it out of view.
	useEffect(() => {
		if (heldItem) document.querySelector("[cmdk-item][aria-selected='true']")?.scrollIntoView?.({ block: "nearest" });
	}, [heldItem, groups]);
	const scopeSessionTitle = view.mode === "file-search"
		? (fileSearchSession?.title ?? t("command.sessionFallback"))
		: undefined;
	const scope = view.mode === "root"
		? t("command.scopeChats")
		: scopeSessionTitle
			? t("command.scopeFiles", { session: scopeSessionTitle })
			: "";
	// Nested views keep the bar as it is: Back takes the search glyph's place,
	// so the field never moves.
	const backButton = view.mode === "root" ? undefined : (
		<Button
			type="button"
			onClick={() => requestDismiss("pop")}
			className="-m-1"
			aria-label={t("command.back")}
			size="icon-xs"
			variant="quiet"
		>
			<ArrowLeft className="size-icon-md" aria-hidden="true" />
		</Button>
	);

	return (
		<>
				<CommandDialog
					// CommandDialog supplies an overlay plus trapped focus without the
					// body-wide scroll/pointer lock that made palette opening scale with
					// every retained shell node.
					modal={false}
					open={isOpen}
					telemetrySurface="cmdk"
					title={t("command.palette")}
					description={t("command.searchEverywherePlaceholder")}
				onOpenChange={(open) => (open ? setOpen(true) : requestDismiss("close"))}
					contentProps={{
						onAnimationEnd: handlePaletteAnimationEnd,
					onEscapeKeyDown: (event) => {
						event.preventDefault();
						if (event.isComposing) return;
						requestDismiss(viewRef.current.mode === "root" ? "close" : "pop");
					},
				}}
				commandProps={{
					shouldFilter: false,
					value: valueResync ? `${value} ` : value,
					// cmdk picks the first row in the list after each query; the palette
					// picks the best match instead, so only a row the person moved to
					// (arrow keys, pointer) replaces it.
					onValueChange: (next: string) => {
						if (movingRef.current) setSelectedValue(next);
						else if (next !== value) setValueResync((on) => !on);
					},
					onKeyDownCapture: (event) => {
						if (isRowNavigationKey(event)) userPickRef.current = true;
					},
						onPointerMoveCapture: (event) => {
							if (event.target instanceof Element && event.target.closest("[cmdk-item]:not([aria-disabled='true'])")) {
								noteUserMove();
							}
					},
					// cmdk calls this just before it moves the selection itself.
					onKeyDown: (event) => {
						if (isRowNavigationKey(event)) noteUserMove();
					},
					loop: true,
					label: contextLabel || t("command.palette"),
				}}
			>
				<>
						<CommandInput
							ref={inputRef}
							value={query}
							onValueChange={(next) => {
								setQuery(next);
								setError(null);
								// A new query picks its own first row.
								userPickRef.current = false;
								setSelectedValue("");
							}}
							leading={backButton}
							trailing={searching
								? <Loader2 className="size-icon-sm shrink-0 animate-spin text-muted-foreground" role="status" aria-label={t("command.searching")} />
								: null}
							placeholder={
								view.mode === "session-actions" || view.mode === "project-actions" || view.mode === "menu-submenu" || view.mode === "choices" || view.mode === "go-to"
									? `${contextLabel} · ${t("command.searchActionsPlaceholder")}`
									: view.mode === "file-session-picker"
										? t("command.chooseFileSession")
										: view.mode === "file-search"
											? t("command.searchFiles")
											: t("command.searchEverywherePlaceholder")
							}
							onKeyDown={(event) => {
								if (event.nativeEvent.isComposing) return;
								// ⌘↵ (or → at the end of the query) opens the selected row's
								// alternative, such as a session's actions.
								const wantsSecondary = (event.key === "Enter" && (event.metaKey || event.ctrlKey))
									|| (event.key === "ArrowRight" && !event.shiftKey && !event.metaKey && !event.altKey && !event.ctrlKey
										&& event.currentTarget.selectionStart === query.length);
								// A row an earlier search found, which cmdk selected on its own,
								// is not opened until the user moves onto it. cmdk keeps its own
								// copy of the selection, so ask the list which row it has.
								const cmdkSelectedId = event.currentTarget.closest("[cmdk-root]")
									?.querySelector("[cmdk-item][aria-selected='true']")?.getAttribute("data-value");
								const cmdkSelected = visibleItems.find((item) => item.id === cmdkSelectedId);
								if ((event.key === "Enter" || wantsSecondary) && cmdkSelected && !userPickRef.current && !autoSelectable(cmdkSelected)) {
									event.preventDefault();
									event.stopPropagation();
									return;
								}
								if (wantsSecondary && selectedItem?.secondaryAction) {
									event.preventDefault();
									event.stopPropagation();
									onSelectItem(selectedItem, true);
									return;
								}
								// → on a row that opens a list (the ones with ›) opens it, as Enter does.
								if (wantsSecondary && event.key === "ArrowRight" && selectedItem && !selectedItem.disabled && rowOpensList(selectedItem)) {
									event.preventDefault();
									event.stopPropagation();
									onSelectItem(selectedItem);
									return;
								}
								if (event.key === "Backspace" && query === "" && viewRef.current.mode !== "root") {
									event.preventDefault();
									requestDismiss("pop");
								}
								// ← at the start of the field goes back out of a nested list, as → went in.
								if (event.key === "ArrowLeft" && !event.shiftKey && !event.metaKey && !event.altKey && !event.ctrlKey
									&& viewRef.current.mode !== "root"
									&& event.currentTarget.selectionStart === 0 && event.currentTarget.selectionEnd === 0) {
									event.preventDefault();
									event.stopPropagation();
									requestDismiss("pop");
								}
							}}
						/>
						{notices.length > 0 && (
							<div
								role="alert"
								className="mx-[var(--size-command-item-inset)] mt-2 flex items-start gap-2 rounded-md bg-destructive/10 px-3 py-2 text-control leading-5 wrap-break-word text-destructive"
							>
								<CircleAlert className="mt-0.75 size-icon-sm shrink-0" aria-hidden="true" />
								<span className="min-w-0">{notices.join(" ")}</span>
							</div>
						)}
						<CommandList>
							<CommandEmpty>
								{view.mode === "file-search"
									? typedQuery.length < PALETTE_FILE_SEARCH_MIN_CHARS
										? t("command.searchFilesHint")
										: searching
											? t("command.searchFilesLoading")
											: t("command.searchFilesEmpty")
									: searching || searchingPastSessions
										? t(searching ? "command.searching" : "command.searchingSessions")
										: view.mode === "root" ? (
											<>
												<span className="block text-foreground">{t("command.noResults")}</span>
												<span className="mt-1 block text-caption">{orchestrators ? t("command.noResultsHintOrchestrators") : t("command.noResultsHint")}</span>
											</>
										) : t("command.noResults")}
							</CommandEmpty>
							{groups.map((group) => (
								<CommandGroup key={group.id} heading={(group.id === "current" && actionsHeading) || (group.id === "session" && sessionHeading) || group.label || undefined}>
									{group.items.map((item) => (
										<PaletteRow
											key={item.id}
											item={item}
											query={typedQuery}
											keys={item.shortcut ? shortcutKeys(item.shortcut) : undefined}
											pending={pendingId === item.id}
											blocked={pendingId !== null && pendingId !== item.id}
											onSelect={() => onSelectItem(item)}
										/>
									))}
								</CommandGroup>
							))}
							{sessionSearchEnabled && sessionSearchSettled && sessionSearchMachinesNotSearched.length > 0 && (
								<div role="status" className="px-[var(--size-command-pad-x)] py-2 text-caption text-muted-foreground" data-testid="palette-machines-not-searched">
									{t("command.machinesNotSearched", { machines: sessionSearchMachinesNotSearched.join(", ") })}
								</div>
							)}
							{searchingPastSessions && visibleItems.length > 0 && (
								<div role="status" className="px-[var(--size-command-pad-x)] py-2 text-caption text-muted-foreground">{t("command.searchingSessions")}</div>
							)}
							{/* An empty session-text result over an incomplete index is not the
							    same answer as one over a complete index. */}
							{sessionSearchEnabled && sessionSearchSettled && !sessionSearchQuery.error && sessionSearchItems.length === 0 && !sessionSearchPending && (
								<div role="status" className="px-[var(--size-command-pad-x)] py-2 text-caption text-muted-foreground">
									{sessionSearchIndexStatus.data?.state === "backfilling"
										? t("command.searchSessionsBackfilling", { count: sessionSearchIndexStatus.data.pendingSources })
										: sessionSearchIndexStatus.data?.state === "unavailable"
											? t("command.searchSessionsUnavailable")
											: t("command.noSessionMatches")}
									{sessionSearchIndexStatus.data?.unindexedHarnesses?.length
										? ` ${t("command.searchSessionsUnindexed", { harnesses: sessionSearchIndexStatus.data.unindexedHarnesses.join(", ") })}`
										: ""}
								</div>
							)}
						</CommandList>
						{view.mode === "file-search" && fileSearchEnabled && !searchCatchingUp && fileSearchQuery.data?.truncated && (
							<div role="status" className="px-[var(--size-command-pad-x)] py-2 text-caption text-muted-foreground">{t("command.searchFilesTruncated")}</div>
						)}
						<CommandFooter aria-hidden="true">
							<FooterHint keys={["↑", "↓"]} label={t("command.navigate")} />
							{selectedItem && !selectedItem.disabled && <FooterHint keys={["Enter"]} label={t("command.open")} />}
							{selectedItem?.secondaryAction && (
								<FooterHint
									keys={[isMac ? "⌘" : "Ctrl", "Enter"]}
									label={selectedItem.secondaryAction.kind === "copy-resume-command" ? t("command.copyResumeCommand") : t("command.actions")}
								/>
							)}
							<FooterHint keys={["Esc"]} label={view.mode === "root" ? t("command.close") : t("command.back")} />
							<span className="ml-auto min-w-0 truncate">{scope}</span>
						</CommandFooter>
					</>
			</CommandDialog>

			<WorkerLabelContext.Provider value={archiveTarget?.worker ?? false}>
				<SessionArchiveDialog
					open={archiveTarget !== null}
					session={archiveTarget?.session}
					onOpenChange={(open) => { if (!open) setArchiveTarget(null); }}
					onConfirm={({ deleteArtifacts }) => {
						if (archiveTarget) terminateSession({ ...archiveTarget.session, deleteArtifacts });
						setArchiveTarget(null);
					}}
				/>
			</WorkerLabelContext.Provider>
			<ConfirmDialog
				open={removeTarget !== null}
				title={removeTarget?.kind === CLOUD_PROJECT_KIND ? t("shell.deleteCloudProjectTitle") : t("shell.removeProjectTitle")}
				description={removeTarget?.kind === CLOUD_PROJECT_KIND
					? t("shell.deleteCloudProjectLead", { name: removeTarget.name })
					: t(removeTarget && isProjectBotWorkspace(removeTarget) ? "shell.removeOrchestratorBody" : "shell.removeProjectBody")}
				confirmLabel={removeTarget?.kind === CLOUD_PROJECT_KIND ? t("shell.deleteCloudProjectConfirm") : t("shell.remove")}
				destructive
				onOpenChange={(open) => { if (!open) setRemoveTarget(null); }}
				onConfirm={() => {
					if (removeTarget) removeProject?.(removeTarget.id, removeTarget.kind === CLOUD_PROJECT_KIND);
					setRemoveTarget(null);
					closePalette();
				}}
			/>
			{createProjectFlowMounted ? (
				<CreateProjectFlow
					mode="choose"
					openSignal={createProjectFlowOpenSignal}
					onActiveChange={handleCreateProjectFlowActiveChange}
					onCloneProject={cloneProject}
					onCreateProject={createProject}
					onCreateStandaloneAgent={() =>
						openNewTask({
							projectId: STANDALONE_WORKSPACE_ID,
							isNewChatRoute: isNewChatLocation(),
							navigate,
						})
					}
					onInitializeProject={initializeProjectRepository}
					onOpenExistingProject={openExistingProject}
					existingProjectPaths={workspaces.map((workspace) => workspace.path)}
					existingProjectNames={workspaces.map((workspace) => workspace.name)}
				/>
			) : null}
		</>
	);
});

/** Whether a palette action closes the palette into another modal. */
function opensModal(action: NonNullable<CommandItemModel["action"]>, taskOpensModal: boolean): boolean {
	switch (action.kind) {
		case "open-new-task":
			return taskOpensModal;
		case "open-new-project":
		case "open-session-import":
		case "open-archive":
		case "open-shared-link":
		case "open-settings-section":
			return true;
		case "navigate":
			return action.target.to === "/settings" || action.target.to === "/projects/$projectId/settings";
		case "run-shortcut":
			return action.shortcut === "keyboard-shortcuts";
		default:
			return false;
	}
}

function FooterHint({ keys, label }: { keys: readonly string[]; label: string }) {
	return (
		<span className="inline-flex shrink-0 items-center gap-1.5">
			<CommandShortcut keys={keys} variant="caps" />
			<span>{label}</span>
		</span>
	);
}

/** Groups whose subtitle is a folder path: cut from its start, where it repeats. */
const PATH_SUBTITLE_GROUPS = new Set<CommandItemModel["group"]>(["files", "content"]);

/**
 * One palette row: a fixed leading column (a session's status dot or the
 * command's icon), the title with what the query matched drawn brighter, its
 * context in a quieter tone, and at the end the row's keys or state.
 */
function PaletteRow({
	item,
	query,
	keys,
	pending,
	blocked,
	onSelect,
}: {
	item: CommandItemModel;
	query: string;
	keys?: readonly string[];
	pending: boolean;
	blocked: boolean;
	onSelect: () => void;
}) {
	const { t } = useTranslation();
	const Icon = iconForCommand(item);
	const prState = item.action?.kind === "navigate" ? item.pullRequest?.state : undefined;
	const PRStateIcon = prState && prStateIcon[prState].icon;
	const pathSubtitle = PATH_SUBTITLE_GROUPS.has(item.group);
	// A row that leads to a list of choices rather than doing something.
	const opensPicker = rowOpensList(item);
	const row = (
		<CommandItem
			value={item.id}
			disabled={item.disabled || blocked}
			onSelect={onSelect}
			className={item.snippet ? "items-start" : undefined}
		>
			<span className={cn("flex size-icon-md shrink-0 items-center justify-center", item.snippet && "mt-0.75")} aria-hidden="true">
				{item.botLook ? (
					<BotMascot color={item.botLook} size="xs" />
				) : item.status ? (
					<span className={cn("size-2 rounded-full", item.status.className, item.status.breathe && "animate-status-pulse")} />
				) : item.icon ? (
					item.icon
				) : PRStateIcon ? (
					<span className={cn("contents", prStateIcon[prState].className)}><PRStateIcon className="text-current!" /></span>
				) : Icon ? (
					<Icon />
				) : null}
			</span>
			<span className="flex min-w-0 flex-1 flex-col gap-0.5">
				<span className="flex min-w-0 items-baseline gap-2">
					<span className={cn("truncate", item.machine ? "min-w-0" : "max-w-full shrink-0")} data-slot="command-item-title">
						{item.group === "content" && item.title.includes(":") ? (
							<>
								{item.title.slice(0, item.title.lastIndexOf(":"))}
								<span className="text-muted-foreground">{item.title.slice(item.title.lastIndexOf(":"))}</span>
							</>
						) : (
							<Highlighted text={item.title} spans={item.contentMatch ? [] : titleHighlights(query, item.title)} />
						)}
					</span>
					{/* The other machine's name, drawn as the sidebar draws it beside a
					    remote project: it may shorten, but a long title never hides it. */}
					{item.machine ? (
						<Badge variant="outline" className="h-4 min-w-0 max-w-1/2 shrink-0 justify-start self-center px-1.5 text-caption" data-slot="command-item-machine">
							<span className="truncate">{item.machine}</span>
						</Badge>
					) : null}
					{item.subtitle ? (
						pathSubtitle ? (
							// Right-to-left layout puts the ellipsis at the start of a long
							// path; <bdi> keeps the path itself reading left to right.
							<span dir="rtl" className="min-w-0 truncate text-left text-muted-foreground group-data-[selected=true]/command-item:text-muted-foreground">
								<bdi>{item.subtitle}</bdi>
							</span>
						) : (
							<span className="min-w-0 truncate text-muted-foreground group-data-[selected=true]/command-item:text-muted-foreground">{item.subtitle}</span>
						)
					) : null}
				</span>
				{item.snippet ? <HighlightedSnippet snippet={item.snippet} /> : null}
			</span>
			{item.lastInteractionAt ? (
				<time
					className="shrink-0 whitespace-nowrap text-caption tabular-nums text-passive"
					dateTime={item.lastInteractionAt}
					title={t(
						item.lastInteractionSource === "updated" ? "shell.updatedAt" : "shell.lastMessageAt",
						{ time: formatTimeCompact(item.lastInteractionAt) },
					)}
				>
					{formatTimeTerse(item.lastInteractionAt)}
				</time>
			) : null}
			{pending ? (
				<Loader2 className="size-icon-sm animate-spin" aria-hidden="true" />
			) : item.disabled && item.disabledReason ? (
				<span className="max-w-[45%] shrink-0 truncate text-caption text-muted-foreground group-data-[selected=true]/command-item:text-muted-foreground">{item.disabledReason}</span>
			) : item.toggled !== undefined ? (
				// Shows the state only; the row itself is what flips it.
				<span className="flex shrink-0 items-center">
					<span className="sr-only">{item.toggled ? t("command.on") : t("command.off")}</span>
					<Switch checked={item.toggled} tabIndex={-1} aria-hidden="true" className="pointer-events-none" />
				</span>
			) : item.checked ? (
				<Check className="size-icon-sm" aria-label={t("command.on")} />
			) : keys ? (
				<CommandShortcut keys={keys} />
			) : item.state && !opensPicker ? (
				<span className="shrink-0 text-caption tabular-nums text-muted-foreground group-data-[selected=true]/command-item:text-muted-foreground">{item.state}</span>
			) : opensPicker ? (
				<span className="flex shrink-0 items-center gap-1 text-caption text-muted-foreground group-data-[selected=true]/command-item:text-muted-foreground">
					{item.state}
					<ChevronRight className="size-icon-sm" aria-hidden="true" />
				</span>
			) : null}
		</CommandItem>
	);
	if (!item.pullRequest || item.action?.kind !== "navigate") return row;
	const { target } = item.action;
	const owner: { sessionId: string; hostId?: string } | undefined = "params" in target && "sessionId" in target.params ? target.params : undefined;
	return <PullRequestContextMenu hostId={owner?.hostId} onOpen={onSelect} ownerId={owner?.sessionId} url={item.pullRequest.url}>{row}</PullRequestContextMenu>;
}

/** The open session's actions the blank list shows; the others wait for a search. */
const BLANK_SESSION_ACTIONS = new Set(["session-switch-interface", "menu:open-in", "menu:session-rename", "menu:session-resume", "menu:session-open-pr", "menu:session-archive"]);

/** A session's menu rows; Rename opens the palette's own rename field, so it keeps the palette open. */
function paletteMenuRows(entries: readonly MenuEntry[], sessionId: string): CommandItemModel[] {
	return menuEntryCommands(entries, sessionId).map((item) => (item.id === "menu:session-rename" ? { ...item, keepOpen: true } : item));
}

/** A row whose action opens a nested list rather than doing something; drawn with ›. */
function rowOpensList(item: CommandItemModel): boolean {
	return (item.action?.kind === "open-file-search" && !item.action.target) || item.action?.kind === "open-view";
}

function Highlighted({ text, spans }: { text: string; spans: readonly { start: number; end: number }[] }) {
	if (spans.length === 0) return <>{text}</>;
	const parts: { text: string; hit: boolean }[] = [];
	let cursor = 0;
	for (const { start, end } of spans) {
		if (start < cursor || end > text.length || start >= end) continue;
		if (start > cursor) parts.push({ text: text.slice(cursor, start), hit: false });
		parts.push({ text: text.slice(start, end), hit: true });
		cursor = end;
	}
	if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false });
	return (
		<>
			{parts.map((part, index) => part.hit
				? <span key={index} className="font-semibold text-foreground">{part.text}</span>
				: <span key={index}>{part.text}</span>)}
		</>
	);
}

/** Characters of context kept before the first match when the line is cut. */
const SNIPPET_LEAD = 16;

/**
 * One matched line with the matched spans in the foreground. A line whose
 * first match sits deep in it starts just before that match, so the reason
 * for the hit is not lost to truncation.
 */
function HighlightedSnippet({ snippet }: { snippet: NonNullable<CommandItemModel["snippet"]> }) {
	const parts: { text: string; hit: boolean }[] = [];
	// The lead-in is measured from the first span that fits the text; a span
	// past its end would otherwise cut the whole line away.
	const firstMatch = snippet.highlights.find((span) => span.start >= 0 && span.start < span.end && span.end <= snippet.text.length)?.start ?? 0;
	const offset = firstMatch > SNIPPET_LEAD * 2 ? firstMatch - SNIPPET_LEAD : 0;
	if (offset > 0) parts.push({ text: "…", hit: false });
	let cursor = offset;
	for (const { start, end } of snippet.highlights) {
		if (start < cursor || end > snippet.text.length || start >= end) continue;
		if (start > cursor) parts.push({ text: snippet.text.slice(cursor, start), hit: false });
		parts.push({ text: snippet.text.slice(start, end), hit: true });
		cursor = end;
	}
	if (cursor < snippet.text.length) parts.push({ text: snippet.text.slice(cursor), hit: false });
	return (
		<span className={cn("truncate text-caption leading-body text-muted-foreground group-data-[selected=true]/command-item:text-muted-foreground", snippet.code && "font-mono")}>
			{parts.map((part, index) => part.hit
				? <span key={index} className="font-medium text-foreground">{part.text}</span>
				: <span key={index}>{part.text}</span>)}
		</span>
	);
}

const NO_ARTIFACTS: readonly PickerArtifact[] = [];
const NO_OPENED_ARTIFACTS: ReadonlyMap<string, number> = new Map();
