import { CloudSuggestionSidebarBanner } from "./cloud-suggestions/CloudSuggestionSidebarBanner";
import { markNavRowPending, settleNavRowPending } from "../lib/optimistic-nav-row";
import { useTelemetrySurface } from "../lib/ui-usage-telemetry";
import { noteAddProjectClosed } from "./onboarding/FirstTaskFunnel";
import { useQueryClient } from "@tanstack/react-query";
import { projectAvatarKey, useProjectAvatars } from "../hooks/useProjectAvatars";
import { paidPlanBadge, useCloudBilling } from "../hooks/useCloudBilling";
import { useTranslation } from "react-i18next";
import { useNavigate, useParams, useRouterState } from "@tanstack/react-router";
import {
	DndContext,
	KeyboardSensor,
	PointerSensor,
	closestCenter,
	useSensor,
	useSensors,
	type Modifier,
	type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
	Archive,
	CalendarClock,
	ChevronDown,
	ChevronRight,
	Copy,
	LayoutGrid,
	Package,
	Gauge,
	LogIn,
	LogOut,
	MoreVertical,
	PanelLeft,
	Pin,
	PinOff,
	LoaderCircle,
	Laptop,
	Monitor,
	Plus,
	Search,
	Settings,
	Trash2,
	User,
	ArrowLeft,
	MessagesSquare,
	Folder,
	FolderOpen,
	FolderPlus,
	MoreHorizontal,
	Pencil,
} from "@/components/app-icons";
import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useId,
	useLayoutEffect,
	memo,
	useMemo,
	useRef,
	useState,
	type CSSProperties,
	type DragEvent as ReactDragEvent,
	type KeyboardEvent as ReactKeyboardEvent,
	type ReactNode,
	type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { artifactCount, groupArtifactsByProject, withKeptArtifacts } from "../lib/artifacts";
import { useKeptArtifacts } from "../hooks/useKeptArtifacts";
import { useTitleMarquee } from "../hooks/useTitleMarquee";
import {
	newestActiveOrchestrator,
	openPRs,
	type WorkspaceSession,
	type WorkspaceSummary,
	sessionLastMessageTimestamp,
	sortedWorkerSessions,
	isOrchestratorSession,
	resolveNextNavigationAfterSessionKill,
	workerSessions,
	sessionIsActive,
	CLOUD_PROJECT_KIND,
	ownScratchpadWorkspaces,
	STANDALONE_PROJECT_KIND,
	STANDALONE_WORKSPACE_ID,
} from "../types/workspace";
import {
	getSessionRowIndicator,
	isSessionRowWorkingIndicator,
	sessionNeedsInput,
} from "../lib/session-presentation";
import { SessionContextMenuItems, useCopyToClipboard } from "./SessionContextMenuItems";
import { sessionPaneTargetFor } from "../lib/session-pane-target";
import { liftSessionRow } from "../lib/drag-references";
import { warmSessionArtifactPreviews } from "../lib/artifact-preview";
import { prefetchEditorHandoffState } from "../hooks/useEditorHandoff";
import { dropdownMenuKit, MenuEntries, MenuKitContext, type MenuEntry } from "./menu-model";
import { isArchivedSession } from "../lib/standalone-archive";
import { apiErrorCode, hasTrustedApiBaseUrl } from "../lib/api-client";
import { useEdgeFade } from "../hooks/useEdgeFade";
import { canResumeAgent, resumeAgentOnOpen, useCanResumeAgent } from "../hooks/useCanResumeAgent";
import { cloudSessionsQueryKey, workspaceQueryKey, workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { useUnreadCommentThreads } from "../hooks/useCommentThreads";
import { conversationQueryKey, conversationQueryOptions, refreshLocalConversationOnce, refreshRemoteConversationOnce } from "../hooks/useConversation";
import { prefetchSessionCard } from "../lib/prefetch-session-card";
import { usePinSession, useUnpinSession } from "../hooks/usePinSession";
import { spawnCloudOrchestrator } from "../lib/cloud-orchestrator";
import { resumeOrchestrator, spawnOrchestrator } from "../lib/spawn-orchestrator";
import { formatTimeCompact, formatTimeTerse } from "../lib/format-time";
import { useTerminateSession } from "../hooks/useTerminateSession";
import { useResizable } from "../hooks/useResizable";
import { useLatestCallback, useStableArray } from "../hooks/useStable";
import { useCloudLocalAuth } from "../hooks/useCloudLocalAuth";
import { useLocalSignInDialogStore } from "../stores/local-signin-dialog-store";
import { useShellMaybe } from "../lib/shell-context";
import { useUpdateStatus } from "../hooks/useUpdateStatus";
import { MAX_SESSION_DISPLAY_NAME_LEN, useSessionRename } from "../hooks/useSessionRename";
import { useSessionPreviewHover } from "../hooks/useSessionPreviewHover";
import { type AppShortcutId, effectiveShortcutBindings, shortcutBindingKeys } from "../../shared/shortcuts";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuTrigger,
} from "./ui/context-menu";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "./ui/hover-card";
import { SessionPreviewCardAdapter } from "./SessionsBoardAdapters";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSegment,
	DropdownMenuSegmentedRow,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import {
	Sidebar as SidebarRoot,
	SidebarContent,
	SidebarFooter,
	SidebarGroup,
	SidebarGroupContent,
	SidebarHeader,
	SidebarMenu,
	SidebarMenuButton,
	SidebarMenuItem,
	SidebarRail,
	SidebarMenuSub,
	SidebarMenuSubItem,
	useSidebar,
} from "./ui/sidebar";
import { BuildInfoTooltip } from "./BuildInfoTooltip";
import { AOMascot } from "./AOMascot";
import { Button } from "./ui/button";
import { Pressable } from "./ui/pressable";
import { menuFocusReturnTarget } from "./ui/menu-focus";
import { lastProjectId } from "../lib/last-project";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { SharedProjectMark } from "./teams/SharedProjectMark";
import { CloudMark } from "./CloudMark";
import { AgentAvatar } from "./AgentAvatar";
import { agentLabel } from "../lib/agent-options";
import { ProjectIcon } from "./ProjectIcon";
import { useProjectOrchestratorAction } from "../hooks/useProjectOrchestratorAction";
import { OrchestratorIcon } from "./icons";
import { OrchestratorReplyIcon, orchestratorReplyLabel, ReplyBadge } from "./OrchestratorReplyIcon";
import { Badge } from "./ui/badge";
import { cn } from "../lib/utils";
import { sessionPRLine } from "../lib/session-pr-line";
import { recordManualWorkerOpen } from "../lib/session-management-telemetry";
import { captureRendererException } from "../lib/telemetry";
import { FooterDevicesMenu } from "./FooterDevicesMenu";
import { FOOTER_RAIL_BUTTON_CLASS, SidebarUpdateRail, SidebarUpdateRow } from "./SidebarUpdate";
import { SettingsSaveStatus, useSettingsPage, type SettingsSearchResult } from "./SettingsDialog";
import { Input } from "./ui/input";
import { useUiStore } from "../stores/ui-store";
import { useLeaveShareSupported } from "../lib/leave-share";
import { useSidebarOrderStore } from "../stores/sidebar-order-store";
import { useSessionImportStore } from "../stores/session-import-store";
import { isSessionUnread, sessionReadKey, useSessionReadStore, useSessionUnread } from "../stores/session-read-store";
import { useOrchestratorReplyState } from "../stores/orchestrator-reply-store";
import { recentOrchestratorProjectIds, useSidebarViewStore, type SidebarDensity, type SidebarFolder, type SidebarGroupBy, type SidebarOrchestratorSort } from "../stores/sidebar-view-store";
import { isUrgentMarker, useSidebarGroup } from "../hooks/useSidebarGroup";
import { applyOrder, FLAT_SESSION_ORDER_KEY, isPinnedWorker, pinnedFirst, splitGroupOrder } from "../lib/sidebar-order";
import { useKeybindingsStore } from "../stores/keybindings-store";
import { ConfirmDialog } from "./ConfirmDialog";
import { SessionArchiveDialog, type SessionArchiveChoice } from "./SessionArchiveDialog";
import { CreateProjectFlow, type CloneProjectInput, type CreateProjectInput } from "./CreateProjectFlow";
import { ResizeHandle } from "./ResizeHandle";
import { NAV_ROW_HIGHLIGHT_HOST_CLASS, NavRowHighlight } from "./NavRowHighlight";
import { SessionActivityGlyph, SessionMarkerIcon } from "./SessionMarkerGlyph";
import { BotMascot } from "./bots/BotMascot";
import { BotsSidebarRail, BotsSidebarSection } from "./bots/BotsSidebarSection";
import { useOrchestratorMode } from "../hooks/useOrchestratorMode";
import { useNewOrchestratorEntry } from "./projectbots/NewOrchestratorDialog";
import { isProjectBotWorkspace, useOpenProjectBotView, useProjectBotViewActive, useProjectOrchestratorBot } from "./projectbots/ProjectBotsSidebar";
import { isBotSession } from "../lib/bots";
import { isMacPlatform } from "../lib/platform";
import { useCloudSession } from "../lib/cloud-session";
import type { RemoteHost } from "../hooks/useRemoteHosts";
import { sessionNavigateTarget } from "../lib/navigate-to-session";
import { sessionUiKey } from "../lib/hosts";
import { openPR } from "../lib/pr-tabs";
import { stopOwnPointerDown } from "../lib/row-actions-events";
import { liftSidebarSession } from "../lib/reference-drag";
import { splitPanesEnabled } from "../lib/split-panes";
import { RemoteHostsSection } from "./RemoteHostsSection";

// macOS paints framed chrome: the fixed TitlebarNav cluster carries the
// sidebar toggle + history arrows above this surface. Windows hangs the sidebar
// under its custom titlebar.
const isMac = isMacPlatform();
const noDragStyle = isMac ? ({ WebkitAppRegion: "no-drag" } as React.CSSProperties) : undefined;

// One row-action layout shared by project rows, session rows, and the section
// header "+": 24px quiet icon buttons (Button size="icon-xs"), 14px icons, a 6px
// gap, and a 4px right inset, vertically centered in the row, so every action's
// right edge lines up. `.sidebar-icon-action` opts out of the sidebar focus fill
// in styles.css; the Button's hover pill owns the fill.
const ROW_ACTIONS_CLASS = "absolute inset-y-0 right-1 flex items-center gap-0.5";
/** Long enough that sweeping the pointer across the list starts no agents. */
const AGENT_WARM_UP_HOVER_MS = 300;
/** How long the pointer rests on a chat row before its history is read. */
const CHAT_PREFETCH_REST_MS = 100;
const ROW_ACTION_BUTTON_CLASS = "sidebar-icon-action [&_svg]:size-icon-sm";
const HOVER_ACTION_CLASS = ROW_ACTION_BUTTON_CLASS;
const SESSION_ACTION_CLASS = ROW_ACTION_BUTTON_CLASS;

// Shared nav-row chrome (Codex-style): inset pill, 14px type, no accent bar.
// Plain fill stays for non-interactive status rows; interactive rows use
// {@link NavRowHighlight} via {@link NAV_ROW_HIGHLIGHT_HOST_CLASS}.
const NAV_ROW_CLASS =
	"h-9 gap-2.5 rounded-lg px-2.5 text-sm font-medium text-sidebar-foreground hover:bg-interactive-hover hover:text-foreground active:bg-interactive-hover active:text-foreground data-[active=true]:bg-interactive-active data-[active=true]:font-medium data-[active=true]:text-foreground";

/** Expanded footer action row: growing highlight behind icon + label. */
const FOOTER_NAV_BUTTON_CLASS = cn(
	NAV_ROW_CLASS,
	NAV_ROW_HIGHLIGHT_HOST_CLASS,
	"flex h-9 w-full items-center text-left transition-none",
);

/** Update rows above the account row; collapses away when nothing is pending. */
const FOOTER_UPDATES_CLASS = "flex flex-col gap-0.5 pt-2 empty:hidden";

/** The footer's bottom row, under any update rows. */
const FOOTER_BOTTOM_ROW_CLASS = "flex w-full items-center gap-0.5 pt-2";

// Top-of-sidebar rows (Search, Automations) and project rows: one 32px row with
// a 10px inset, 8px icon gap, and 14px icons so edges match the section headers
// and session rows.
const SIDEBAR_ROW_CLASS = "h-8 gap-2 [&_svg]:size-icon-sm";

/** A project tree row's pill starts after the rail's arm; this keeps the
 *  indent left of the pill pressable, so the row's hit target never shrinks. */
const TREE_ROW_HIT_CLASS = "before:absolute before:inset-y-0 before:right-full before:w-(--tree-indent) before:content-['']";
// Detailed rows sit 5-6px apart. The sidebar's fine-pointer hover area
// (`--nav-row-reach` in styles.css) reaches 3px above and below them, so the
// gap still belongs to one row or the next.
const DETAILED_ROW_REACH_CLASS = "[--nav-row-reach:3px]";
// That rule reaches out from the session row's own box, but the row opens from
// its button: the button reaches as far, so a click in the gap opens the row
// it lights. The cover sits behind the button's content, so the title still
// gets its own taps (a double tap renames it). A project tree's first and last
// rows reach further, matched in styles.css through data-session-open.
const SESSION_BUTTON_REACH_CLASS =
	"pointer-fine:after:absolute pointer-fine:after:inset-x-0 pointer-fine:after:inset-y-[calc(-1*var(--nav-row-reach,1px))] pointer-fine:after:-z-10 pointer-fine:after:content-['']";

// Sessions/Projects section chrome: quieter 12px muted header so primary nav
// and session rows carry the visual contrast.
const SECTION_ROW_CLASS =
	"flex h-7.5 w-full min-w-0 items-center gap-2 rounded-md px-2.5 text-xs font-medium text-muted-foreground [&_svg]:size-icon-sm [&_svg]:shrink-0";

// Mirrors the daemon's display-name cap (maxDisplayNameLen) and the spawn
// `--name` flag, so inline edits never round-trip a value the API would reject.

// Reorder drags start from the row's primary click surface. The 4px activation
// distance keeps a plain navigation/disclosure click from starting a drag;
// nested action buttons remain outside that activator surface.
const REORDER_ACTIVATION_DISTANCE = 8;
// A transparent 1x1 image replaces the browser's default drag ghost, so the
// dragged row stays put at reduced opacity instead of trailing under the cursor.
const EMPTY_DRAG_IMAGE = typeof Image === "undefined" ? null : new Image();
if (EMPTY_DRAG_IMAGE) EMPTY_DRAG_IMAGE.src = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

/** Stable drag-context id per project's session list. */
const sessionDndId = (projectId: string) => `sidebar-sessions-${projectId}`;

// Module constants: useSensor memoizes on the options object, and new sensors
// change dnd-kit's context, which re-renders every sortable row in the list.
const POINTER_SENSOR_OPTIONS = { activationConstraint: { distance: REORDER_ACTIVATION_DISTANCE } };
// Space-only start so Enter keeps opening the row.
const KEYBOARD_SENSOR_OPTIONS = {
	coordinateGetter: sortableKeyboardCoordinates,
	keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space"] },
};

function useReorderSensors() {
	return useSensors(
		useSensor(PointerSensor, POINTER_SENSOR_OPTIONS),
		useSensor(KeyboardSensor, KEYBOARD_SENSOR_OPTIONS),
	);
}

// Browsers dispatch a click after pointerup even when dnd-kit has just completed
// a drag. Suppress only that same-turn synthetic click; if no click follows,
// clear the guard before the next user interaction.
function usePostDragClickGuard() {
	const guardedIdRef = useRef<string | null>(null);
	const clearTimerRef = useRef<number | null>(null);

	const markDragEnded = useCallback((id: string) => {
		guardedIdRef.current = id;
		if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current);
		clearTimerRef.current = window.setTimeout(() => {
			guardedIdRef.current = null;
			clearTimerRef.current = null;
		}, 0);
	}, []);

	const consumeClick = useCallback((id: string) => {
		if (guardedIdRef.current !== id) return false;
		guardedIdRef.current = null;
		if (clearTimerRef.current !== null) {
			window.clearTimeout(clearTimerRef.current);
			clearTimerRef.current = null;
		}
		return true;
	}, []);

	useEffect(() => () => {
		if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current);
	}, []);

	return useMemo(() => ({ consumeClick, markDragEnded }), [consumeClick, markDragEnded]);
}

type SortableRow = ReturnType<typeof useSortable>;

/** Session sorting stays vertical and never inherits dnd-kit's scale correction. */
function sortableRowStyle({ transform, transition, isDragging, dropTransitionDisabled }: Pick<SortableRow, "transform" | "transition" | "isDragging"> & { dropTransitionDisabled?: boolean }): CSSProperties {
	return {
		transform: transform ? CSS.Transform.toString({ ...transform, x: 0, scaleX: 1, scaleY: 1 }) : undefined,
		// The active row must clear its drag transform immediately on drop; its
		// siblings retain dnd-kit's smooth displacement while the pointer moves.
		transition: isDragging || dropTransitionDisabled ? "none" : (transition ?? "transform var(--duration-moderate) var(--ease-out)"),
	};
}

// Session drags use their owning list as the visual boundary.
const restrictToListBounds: Modifier = ({ activeNodeRect, containerNodeRect, transform }) => {
	if (!activeNodeRect || !containerNodeRect) return transform;
	const minY = containerNodeRect.top - activeNodeRect.top;
	const maxY = containerNodeRect.bottom - activeNodeRect.bottom;
	return {
		...transform,
		x: 0,
		y: Math.min(maxY, Math.max(minY, transform.y)),
	};
};

type ProjectDropPlacement = "before" | "after";

function reorderAtProjectBoundary(
	ids: string[],
	activeId: string,
	targetId: string,
	placement: ProjectDropPlacement,
): string[] | null {
	if (activeId === targetId || !ids.includes(activeId) || !ids.includes(targetId)) return null;
	const next = ids.filter((id) => id !== activeId);
	const targetIndex = next.indexOf(targetId);
	next.splice(targetIndex + (placement === "after" ? 1 : 0), 0, activeId);
	return next.every((id, index) => id === ids[index]) ? null : next;
}

function reorderById(ids: string[], activeId: string, overId: string): string[] | null {
	if (activeId === overId) return null;
	const from = ids.indexOf(activeId);
	const to = ids.indexOf(overId);
	if (from < 0 || to < 0) return null;
	const next = [...ids];
	const [moved] = next.splice(from, 1);
	next.splice(to, 0, moved);
	return next;
}

function useGrabbingCursor(active: boolean) {
	useEffect(() => {
		if (!active) return;
		document.documentElement.classList.add("sidebar-reordering");
		return () => document.documentElement.classList.remove("sidebar-reordering");
	}, [active]);
}

/** How the sidebar collapses. It collapses to a "rail" of the nav buttons while
 *  the lists fade away. Only the unused "icon" mode shows a rail where every
 *  list must be fully open; "offcanvas" slides the whole sidebar away, and its
 *  lists must keep their open/closed and Show more state while it is hidden. */
// Asserted rather than annotated: an annotation narrows to "rail" inside the
// memoized Sidebar, and the other branches would no longer typecheck.
const SIDEBAR_COLLAPSIBLE = "rail" as "offcanvas" | "icon" | "rail";
const SIDEBAR_DEFAULT_WIDTH = 240;
/** Floor/ceiling for sidebar resize — pass the same values to useResizable. */
const SIDEBAR_MIN_WIDTH = 200;
const SIDEBAR_MAX_WIDTH = 420;
const SIDEBAR_BRAND_TRAILING_GAP = 12;
/** Narrowest the sidebar may get: SIDEBAR_MIN_WIDTH, widened to show the whole
 *  brand label. Measured, because the label's left edge moves with window zoom
 *  (the traffic-light reserve is divided by the zoom factor) and native
 *  fullscreen (no reserve). The label alone fits in less than the footer's
 *  Settings row needs, so never go below SIDEBAR_MIN_WIDTH. */
function sidebarMinWidth(): number {
	const brand = Array.from(document.querySelectorAll<HTMLElement>("[data-sidebar-brand]")).find(
		(el) => el.getBoundingClientRect().width > 0,
	);
	const footer = footerStripFit();
	if (!brand) return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, footer));
	// Measure the label's natural width (its scrollWidth), not its painted width:
	// the titlebar clips the label to the sidebar, so the painted width would
	// shrink the floor to whatever the sidebar already is. Without a separate
	// label (the Windows header), the whole brand element is the label.
	const label = brand.querySelector<HTMLElement>("[data-brand-label]");
	// +1px of slack: scrollWidth is rounded, and a fractional label width would
	// otherwise clip the last letter at exactly the floor.
	const fit = label
		? Math.ceil(label.getBoundingClientRect().left + label.scrollWidth + SIDEBAR_BRAND_TRAILING_GAP + 1)
		: Math.ceil(brand.getBoundingClientRect().left + brand.scrollWidth + SIDEBAR_BRAND_TRAILING_GAP);
	return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, fit, footer));
}

/** The sidebar width the footer's bottom row needs to show every control: its
 *  buttons grow with Threads and Devices, and the footer clips
 *  what does not fit. 0 when the row is not on screen. */
function footerStripFit(): number {
	const strip = Array.from(document.querySelectorAll<HTMLElement>("[data-sidebar-nav-strip]")).find(
		(el) => el.getBoundingClientRect().width > 0,
	);
	const container = strip?.closest<HTMLElement>('[data-slot="sidebar-container"]');
	if (!strip || !container) return 0;
	const children = Array.from(strip.children).filter((el): el is HTMLElement => el instanceof HTMLElement);
	const gap = Number.parseFloat(getComputedStyle(strip).columnGap) || 0;
	// The flex-1 spacer collapses to nothing at the floor; its gaps stay.
	const content = children.reduce((sum, el) => sum + (el.classList.contains("flex-1") ? 0 : el.getBoundingClientRect().width), 0)
		+ gap * Math.max(0, children.length - 1);
	const box = container.getBoundingClientRect();
	const row = strip.getBoundingClientRect();
	return Math.ceil(row.left - box.left + content + (box.right - row.right) + 1);
}
/** Initial item count shown in expanded sections; Show more/less toggles the remainder.
 *  Collapsed icon rail always shows the full list so projects stay reachable. */
const SIDEBAR_INITIAL_SECTION_LIMIT = 10;
/** Initial agent count listed under each expanded project before its own Show more. */
const SIDEBAR_PROJECT_SESSION_LIMIT = 6;
/** Initial agent count listed in the Sessions section, which sits above Projects, before its Show more. */
const SIDEBAR_SESSIONS_LIMIT = 5;
/** Section scrollers fill the height their flex parent leaves them and scroll inside it. */
const SECTION_SCROLLER_CLASS =
	"scrollbar-none overflow-y-auto overflow-x-hidden overscroll-contain group-data-[collapsible=icon]:overflow-visible";

/** Caps a sidebar list at `limit` behind Show more/less. The cap lifts on its
 *  own when the active item sits past it, until the user collapses it again. */
function useShowMoreCap<T extends { id: string }>(
	items: T[],
	limit: number,
	activeId: string | undefined,
	isCollapsed = false,
) {
	const [showAll, setShowAll] = useState(false);
	const [showAllDismissed, setShowAllDismissed] = useState(false);
	const activeBeyondLimit = useMemo(() => {
		if (showAll || items.length <= limit || !activeId) return false;
		return items.findIndex((item) => item.id === activeId) >= limit;
	}, [activeId, items, limit, showAll]);
	useEffect(() => setShowAllDismissed(false), [activeId]);
	useEffect(() => {
		if (activeBeyondLimit && !showAllDismissed) setShowAll(true);
	}, [activeBeyondLimit, showAllDismissed]);
	const listed = useMemo(
		() => (isCollapsed || showAll || items.length <= limit ? items : items.slice(0, limit)),
		[isCollapsed, items, limit, showAll],
	);
	const toggleShowAll = () => {
		const next = !showAll;
		setShowAll(next);
		setShowAllDismissed(!next);
	};
	return { listed, hiddenCount: Math.max(0, items.length - limit), showAll, toggleShowAll };
}

function SidebarSectionScroller({
	children,
	className,
	style,
	testId,
	wrapperClassName,
}: {
	children: ReactNode;
	className: string;
	style?: CSSProperties;
	testId: string;
	wrapperClassName?: string;
}) {
	const scrollerRef = useRef<HTMLDivElement>(null);
	useEdgeFade(scrollerRef);

	return (
		<div className={`relative min-h-0 ${wrapperClassName ?? ""}`}>
			<div ref={scrollerRef} className={`edge-fade [--edge-fade-size:var(--space-4)] ${className}`} data-sidebar-section-scroller="" data-testid={testId} style={style}>
				{children}
			</div>
		</div>
	);
}

// Sidebar sections open, close and fill at their final size in one frame: no
// height animation, so a section gaining its first row never pushes the rows
// below it down over several frames. The single 1fr row bounds the content to
// the section's height so its scroller scrolls.
function SectionBody({ open, children, className }: { open: boolean; children: ReactNode; className?: string }) {
	if (!open) return null;
	return (
		<div className={cn("grid grid-rows-[1fr]", className)}>
			<div className="flex min-h-0 flex-col overflow-hidden">{children}</div>
		</div>
	);
}
const expandedProjectsStorageKey = "ao.sidebar.expanded-projects";

function readExpandedProjectIds(): ReadonlySet<string> {
	if (typeof window === "undefined" || !window.localStorage) return new Set();
	try {
		const value: unknown = JSON.parse(window.localStorage.getItem(expandedProjectsStorageKey) ?? "null");
		return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
	} catch {
		return new Set();
	}
}

type SidebarProps = {
	underTopbar?: boolean;
	/** Chrome height to clear when underTopbar is set. Defaults to --size-toolbar. */
	topbarOffset?: "toolbar" | "titlebar" | "trafficLights" | "session";
	workspaceError?: string;
	workspaces: WorkspaceSummary[];
	remoteHosts?: RemoteHost[];
	onCreateRemoteProject: (hostId: string, input: CreateProjectInput) => Promise<void>;
	onInitializeRemoteProject: (hostId: string, path: string) => Promise<void>;
	onOpenRemoteProject?: (hostId: string, projectId: string) => void;
	onOpenRemoteOrchestrator?: (hostId: string, projectId: string) => void;
	onConfigureRemoteProject?: (hostId: string, projectId: string) => void;
	/** Removes the project optimistically; the shell owns feedback and rollback. */
	onRemoveRemoteProject?: (hostId: string, projectId: string) => void;
	onRetryRemoteHosts?: () => Promise<void> | void;
	remoteWorkspaces?: WorkspaceSummary[];
	remoteFailedHostIds?: string[];
	onCloneProject: (input: CloneProjectInput) => Promise<void>;
	onCreateProject: (input: CreateProjectInput) => Promise<void>;
	onInitializeProject: (path: string) => Promise<void>;
	/**
	 * Removes the project optimistically; the shell owns feedback and rollback.
	 * `cloud` tells a local project from a cloud project with the same id.
	 */
	onRemoveProject: (projectId: string, cloud: boolean) => void;
	/** Fixed shell chrome that also consumes the live sidebar width. */
	resizeAuxiliaryTargetRef?: RefObject<HTMLElement | null>;
};

// Selection state comes from the URL: which project/session is active is the
// route params, and clicks navigate rather than mutate a store.
function useSelection() {
	const navigate = useNavigate();
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const openProjectSettings = useUiStore((state) => state.openProjectSettings);
	const params = useParams({ strict: false }) as {
		hostId?: string;
		projectId?: string;
		sessionId?: string;
	};
	const pathname = useRouterState({
		select: (state) => state.location.pathname,
	});
	const goHome = useCallback(() => void navigate({ to: "/" }), [navigate]);
	const goAutomations = useCallback(() => void navigate({ to: "/automations" }), [navigate]);
	const goArtifacts = useCallback(() => void navigate({ to: "/artifacts" }), [navigate]);
	const goThreads = useCallback(() => void navigate({ to: "/threads" }), [navigate]);
	const goUsage = useCallback(() => void navigate({ to: "/usage" }), [navigate]);
	const goStandaloneBoard = useCallback(() => void navigate({ to: "/sessions" }), [navigate]);
	const goGlobalSettings = useCallback(() => openGlobalSettings(), [openGlobalSettings]);
	// Only shows the page: looking at a paired device turns nothing on.
	const goMobileDevices = useCallback(() => openGlobalSettings("mobile"), [openGlobalSettings]);
	const goSettings = useCallback((projectId: string, cloudOrgId?: string) => openProjectSettings(projectId, { cloudOrgId }), [openProjectSettings]);
	const goProject = useCallback(
		(projectId: string) => void navigate({ to: "/projects/$projectId", params: { projectId } }),
		[navigate],
	);
	const goSession = useCallback(
		(projectId: string, sessionId: string) => {
			if (projectId === STANDALONE_WORKSPACE_ID) {
				void navigate({ to: "/sessions/$sessionId", params: { sessionId } });
				return;
			}
			void navigate({
				to: "/projects/$projectId/sessions/$sessionId",
				params: { projectId, sessionId },
			});
		},
		[navigate],
	);
	return useMemo(() => ({
		isHome: pathname === "/",
		isAutomations: pathname === "/automations",
		isArtifacts: pathname === "/artifacts",
		isThreads: pathname === "/threads",
		isUsage: pathname === "/usage",
		activeRemoteHostId: params.hostId,
		activeRemoteProjectId: params.hostId ? params.projectId : undefined,
		activeRemoteSessionId: params.hostId ? params.sessionId : undefined,
		activeProjectId: params.hostId ? undefined : params.projectId,
		activeSessionId: params.hostId ? undefined : params.sessionId,
		goHome,
		goAutomations,
		goArtifacts,
		goThreads,
		goUsage,
		goStandaloneBoard,
		// Settings is a modal — open it in place so the current page (session
		// terminal, board, etc.) stays underneath.
		goGlobalSettings,
		goMobileDevices,
		goSettings,
		goProject,
		goSession,
	}), [goArtifacts, goAutomations, goThreads, goUsage, goMobileDevices, goGlobalSettings, goHome, goProject, goSession, goSettings, goStandaloneBoard, params.hostId, params.projectId, params.sessionId, pathname]);
}

// The sidebar's resize line traces the center panel's left border, wherever its inset puts it.
const centerPanelEdge = () => document.querySelector(".center-panel-surface");

// A row flags only what the user has something to do about, a spinner while
// its agent works (ahead of any marker), and otherwise a quiet dot. A marker that appears after the row is on screen pops in once; one already
// there on mount does not.
function SessionStatusDot({ session, indicator }: {
	session: WorkspaceSession;
	indicator: ReturnType<typeof getSessionRowIndicator>;
}) {
	// A working agent shows the spinner even when its PR has a state to flag:
	// the agent may be on another PR, and the hover card has the PR detail.
	// The marker returns once the agent stops.
	const working = isSessionRowWorkingIndicator(indicator);
	const marker = isSessionRowWorkingIndicator(indicator) ? null : indicator;
	// Filled until the user has opened the session since it last changed.
	const unread = useSessionUnread(session);
	const previous = useRef(marker);
	const [popped, setPopped] = useState(false);
	useEffect(() => {
		if (previous.current !== marker && marker) setPopped(true);
		previous.current = marker;
	}, [marker]);
	// Rows with nothing to flag still get a quiet dot, so every title starts on
	// the same column: filled while unread, hollow once the user has read it.
	const stopped =
		session.activity?.state === "exited" || session.status === "exited" || session.status === "no_signal";
	return (
		<span
			aria-hidden="true"
			className="relative z-[1] inline-flex shrink-0 items-center justify-center px-1.5"
		>
			{marker ? (
				<SessionMarkerIcon
					data-session-status={session.status}
					marker={marker}
					onPopEnd={() => setPopped(false)}
					popped={popped}
				/>
			) : working ? (
				<SessionActivityGlyph
					data-session-spinner=""
					data-session-status={session.status}
					state={indicator === "fixing_ci" ? "fixing_ci" : "working"}
				/>
			) : (
				<SessionActivityGlyph
					data-session-idle={stopped ? "stopped" : "idle"}
					data-session-status={session.status}
					state={unread ? "unread" : "read"}
				/>
			)}
		</span>
	);
}

// Built on shadcn's sidebar primitives (components/ui/sidebar): the provider in
// _shell owns the persistent open state. Collapsed sidebars move fully off-canvas.
// Memoized: the shell re-renders several times per route change, and each
// sidebar render reaches every project row's presence wrapper and footer.
type SessionRowMutations = {
	pinSession: (session: WorkspaceSession) => void;
	unpinSession: (session: WorkspaceSession) => void;
	terminateSession: (session: WorkspaceSession & { deleteArtifacts?: boolean }, onKilled?: (session: WorkspaceSession) => void) => void;
	killingSessionId: string | null;
};

const SessionRowMutationsContext = createContext<SessionRowMutations | null>(null);

/**
 * The left sidebar behind Developer Mode's "Left sidebar v2" (lib/left-sidebar-v2):
 * a brand row, an Orchestrators section, a Sessions section and one bottom row.
 * Off, the shell mounts `Sidebar` instead.
 */
export const SidebarV2 = memo(function SidebarV2({
	underTopbar = true,
	topbarOffset = "toolbar",
	workspaceError,
	workspaces,
	remoteHosts = [],
	onCreateRemoteProject,
	onInitializeRemoteProject,
	onOpenRemoteProject = () => undefined,
	onOpenRemoteOrchestrator = () => undefined,
	onConfigureRemoteProject = () => undefined,
	onRemoveRemoteProject = () => undefined,
	onRetryRemoteHosts = () => undefined,
	remoteWorkspaces = [],
	remoteFailedHostIds = [],
	onCloneProject,
	onCreateProject,
	onInitializeProject,
	onRemoveProject,
	resizeAuxiliaryTargetRef,
}: SidebarProps) {
	const { t } = useTranslation();
	const orchestratorMode = useOrchestratorMode();
	const remoteNavigate = useNavigate();
	const selection = useSelection();
	const { state, setOpen, toggleSidebar } = useSidebar();
	const isCollapsed = state === "collapsed";
	const collapsible = SIDEBAR_COLLAPSIBLE;
	// List behavior (force-open sections, lifted Show more caps) belongs to the
	// icon rail only; toggling an offcanvas sidebar must not change any list.
	const isIconRail = isCollapsed && collapsible === "icon";
	// The collapsed rail: the bottom row fades out with the
	// labels, so its destinations move to icons at the top, as in the icon rail.
	const isCollapsedRail = isCollapsed && collapsible === "rail";
	useTelemetrySurface("sidebar", !isCollapsed || isIconRail);
	const [expandedChromeVisible, setExpandedChromeVisible] = useState(!isCollapsed);
	// One IPC subscription for both footer variants of the restart-to-update prompt.
	const updateStatus = useUpdateStatus();
	const openUpdateInstallPrompt = useUiStore((state) => state.openUpdateInstallPrompt);
	// Daemon status for the smoke suite's sr-only mirror in the footer. Null when
	// rendered outside the shell (unit tests) — the mirror simply doesn't render.
	const daemonStatus = useShellMaybe()?.daemonStatus ?? null;
	const settingsPage = useSettingsPage();
	const setCommandPaletteOpen = useUiStore((s) => s.setCommandPaletteOpen);
	// Cloud projects count only while the control plane keeps artifacts, as on the Artifacts page.
	const cloudArtifacts = useCloudOffering().artifacts;
	// Kept artifacts are listed there too.
	const kept = useKeptArtifacts().data;
	// The Threads item and its unread count, once the control plane has the threads view.
	const threads = useUnreadCommentThreads();
	const artifactTotal = useMemo(
		() => artifactCount(withKeptArtifacts(groupArtifactsByProject(cloudArtifacts ? workspaces : workspaces.filter((workspace) => workspace.kind !== "cloud")), kept, workspaces, "")),
		[cloudArtifacts, workspaces, kept],
	);
	const existingProjectPaths = useMemo(
		() => workspaces
			.filter((workspace) => workspace.kind !== STANDALONE_PROJECT_KIND)
			.map((workspace) => workspace.path)
			.filter((path): path is string => Boolean(path)),
		[workspaces],
	);
	const openExistingProject = useLatestCallback((path: string) => {
		const workspace = workspaces.find(
			(candidate) => candidate.kind !== STANDALONE_PROJECT_KIND && candidate.path === path,
		);
		if (workspace) selection.goProject(workspace.id);
	});
	const initialActiveSessionProjectId = useRef(
		selection.activeSessionId ? selection.activeProjectId : undefined,
	).current;
	useLayoutEffect(() => {
		// Offcanvas: the panel slides off-screen on collapse — no need to hide content.
		// Reveal immediately on expand so there's no fade-in delay.
		if (!isCollapsed) {
			setExpandedChromeVisible(true);
		}
	}, [isCollapsed]);

	// Disclosure state is persisted as the IDs of projects that were expanded.
	// An empty/missing store intentionally means all projects start collapsed.
	const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => readExpandedProjectIds());
	const [collapsedRemoteProjects, setCollapsedRemoteProjects] = useState<ReadonlySet<string>>(() => new Set());
	const [dismissedInitialActiveProjectIds, setDismissedInitialActiveProjectIds] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	// Every project row gets this handler: a new one per toggle would re-render
	// all of them to open or close one.
	const toggleProjectDisclosure = useLatestCallback((id: string) => {
		const routeFallbackActive =
			initialActiveSessionProjectId === id && !dismissedInitialActiveProjectIds.has(id);
		const currentlyExpanded = expandedIds.has(id) || routeFallbackActive;
		setExpandedIds((prev) => {
			const next = new Set(prev);
			currentlyExpanded ? next.delete(id) : next.add(id);
			if (typeof window !== "undefined") {
				window.localStorage?.setItem(expandedProjectsStorageKey, JSON.stringify([...next]));
			}
			return next;
		});
		setDismissedInitialActiveProjectIds((prev) => {
			if (initialActiveSessionProjectId !== id) return prev;
			const next = new Set(prev);
			currentlyExpanded ? next.add(id) : next.delete(id);
			return next;
		});
	});
	const importedProjects = useSessionImportStore((state) => state.importedCounts);
	const revealedImports = useRef(new Set<string>());
	useEffect(() => {
		const fresh = Object.keys(importedProjects).filter((id) => !revealedImports.current.has(id));
		if (!fresh.length) return;
		for (const id of fresh) revealedImports.current.add(id);
		setExpandedIds((prev) => {
			const next = new Set([...prev, ...fresh]);
			window.localStorage?.setItem(expandedProjectsStorageKey, JSON.stringify([...next]));
			return next;
		});
	}, [importedProjects]);
	const groupBy = useSidebarViewStore((state) => state.groupBy);
	const density = useSidebarViewStore((state) => state.density);

	// Keyboard navigation (⌘⇧[ / ⌘⇧], ⌘1-9, attention jumps) can land on a row
	// that is scrolled out, in a collapsed project or inside a closed section.
	// Open whatever hides the active session, then scroll its row into view.
	// Only a change of session triggers this, so a project the user collapses
	// while staying on a session is left alone.
	const activeSessionKey = selection.activeSessionId ?? selection.activeRemoteSessionId;
	const activeProjectKey = selection.activeProjectId;
	// A project row's Orchestrator button opens its chat without touching the
	// project's disclosure, so the reveal below must not expand the project for
	// the chat that button opened. Cleared by the next session change either way.
	const orchestratorButtonSessionId = useRef<string | null>(null);
	const noteOrchestratorButtonOpen = useLatestCallback((sessionId: string) => {
		orchestratorButtonSessionId.current = sessionId;
	});
	useEffect(() => {
		const openedFromOrchestratorButton = orchestratorButtonSessionId.current === activeSessionKey;
		orchestratorButtonSessionId.current = null;
		if (!activeSessionKey || isCollapsed) return;
		if (activeProjectKey && !openedFromOrchestratorButton) {
			setExpandedIds((prev) => {
				if (prev.has(activeProjectKey)) return prev;
				const next = new Set(prev);
				next.add(activeProjectKey);
				window.localStorage?.setItem(expandedProjectsStorageKey, JSON.stringify([...next]));
				return next;
			});
		}
		// A remote project keeps its own collapse state. Open it for a worker row;
		// an orchestrator has no row, so its project stays as the user left it.
		const remoteHostId = selection.activeRemoteHostId;
		const remoteProjectId = selection.activeRemoteProjectId;
		const remoteSession = remoteHostId && remoteProjectId
			? remoteWorkspaces
				.find((workspace) => workspace.hostId === remoteHostId && workspace.id === remoteProjectId)
				?.sessions.find((session) => session.id === selection.activeRemoteSessionId)
			: undefined;
		if (remoteHostId && remoteProjectId && remoteSession && !isOrchestratorSession(remoteSession)) {
			const remoteKey = sessionUiKey(remoteProjectId, remoteHostId);
			setCollapsedRemoteProjects((prev) => {
				if (!prev.has(remoteKey)) return prev;
				const next = new Set(prev);
				next.delete(remoteKey);
				return next;
			});
		}
		let frame = 0;
		let attempts = 0;
		const reveal = () => {
			const row = document.querySelector<HTMLElement>(
				"[data-slot='sidebar-container'] [data-session-row] button[aria-current='page']",
			);
			if (row) {
				row.scrollIntoView?.({ block: "nearest" });
				return;
			}
			// Not rendered yet: its folder may be collapsed. Open what
			// holds it, once, then retry. An orchestrator has no row (its button
			// sits on the project row), so it opens nothing here.
			if (attempts === 0) {
				const activeSession = [...workspaces, ...remoteWorkspaces]
					.flatMap((workspace) => workspace.sessions)
					// Two computers can each have a session with this id: match the host too.
					.find((session) => session.id === activeSessionKey && (session.hostId ?? "") === (selection.activeRemoteHostId ?? ""));
				if (activeSession && !isOrchestratorSession(activeSession)) {
					const view = useSidebarViewStore.getState();
					const key = sessionUiKey(activeSession.id, activeSession.hostId);
					const folder = view.folders.find((candidate) => candidate.sessionKeys.includes(key));
					if (view.groupBy === "folders" && folder) view.setFolderCollapsed(folder.id, false);
				}
			}
			if (attempts++ < 3) frame = requestAnimationFrame(reveal);
		};
		frame = requestAnimationFrame(() => requestAnimationFrame(reveal));
		return () => cancelAnimationFrame(frame);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [activeSessionKey, selection.activeRemoteHostId]);

	// agent-orchestrator's sidebar resize: drag the right edge (200-420px,
	// persisted), double-click to reset to 240px. Drives --ao-sidebar-w on :root,
	// only to the two layout consumers and fixed titlebar strip, rather than
	// :root. Dragging clamps
	// at SIDEBAR_MIN_WIDTH — collapsing stays on the explicit toggle (⌘B /
	// titlebar button), never on a drag.
	const resizeScopeRef = useRef<HTMLDivElement>(null);
	const getResizeTargets = useCallback(() => {
		const scope = resizeScopeRef.current;
		return [
			scope?.querySelector<HTMLElement>('[data-slot="sidebar-gap"]') ?? null,
			scope?.querySelector<HTMLElement>('[data-slot="sidebar-container"]') ?? null,
			resizeAuxiliaryTargetRef?.current ?? null,
		];
	}, [resizeAuxiliaryTargetRef]);
	const {
		onPointerDown: onResizePointerDown,
		onCollapsedPointerDown: onCollapsedResizePointerDown,
		onDoubleClick: onResizeDoubleClick,
		reclamp: reclampSidebarWidth,
	} = useResizable({
		cssVar: "--ao-sidebar-w",
		getCssTargets: getResizeTargets,
		storageKey: "ao-sidebar-w",
		defaultWidth: SIDEBAR_DEFAULT_WIDTH,
		min: sidebarMinWidth,
		max: SIDEBAR_MAX_WIDTH,
		edge: "right",
		reclampOnWindowResize: true,
		onExpand: () => setOpen(true),
	});
	// A width saved before the footer row grew, a control joining the row
	// (Threads turning up, Projects back after a workspace error), or the row
	// coming back after Settings (which hides it, so it was not measured while
	// narrowing) or a collapse can leave the row wider than the sidebar: re-clamp
	// to the measured floor then. The hook's own re-clamp is called directly: a
	// synthetic window resize would reach every other resize listener too.
	const footerStripShown = !settingsPage && state === "expanded";
	useEffect(() => {
		if (!footerStripShown) return;
		const strip = resizeScopeRef.current?.querySelector<HTMLElement>("[data-sidebar-nav-strip]");
		if (!strip) return;
		const recheck = () => {
			if (strip.scrollWidth > strip.clientWidth + 0.5) reclampSidebarWidth();
		};
		recheck();
		const observer = new MutationObserver(recheck);
		observer.observe(strip, { childList: true });
		return () => observer.disconnect();
	}, [footerStripShown, reclampSidebarWidth]);

	const projectOrder = useSidebarOrderStore((state) => state.projectOrder);
	const pendingCreatedProjectIds = useSidebarOrderStore((state) => state.pendingCreatedProjectIds);
	const setProjectOrder = useSidebarOrderStore((state) => state.setProjectOrder);
	const pinnedProjectIds = useSidebarOrderStore((state) => state.pinnedProjectIds);
	useLayoutEffect(() => {
		// Preserve absent IDs in place: creation can publish its order before the
		// query snapshot arrives. Reconcile before paint so a late snapshot cannot
		// briefly show older, newly discovered projects above that creation.
		useSidebarOrderStore.getState().reconcileProjectOrder(workspaces.map((workspace) => workspace.id));
	}, [workspaces, pendingCreatedProjectIds]);
	const orderedWorkspaces = useMemo(
		() => pinnedFirst(applyOrder(workspaces, (workspace) => workspace.id, projectOrder, "start"), (workspace) => workspace.id, pinnedProjectIds),
		[pinnedProjectIds, projectOrder, workspaces],
	);

	// The ad hoc group is a bucket for projectless sessions, not a project: it
	// gets its own Sessions section above the project list rather than a
	// project row appended to the end of it. The person's own Cloud standalone
	// agents join it there; each keeps its project, which routes it.
	// In Orchestrator V2 the same list shows each project as its orchestrator.
	const projectWorkspaces = useMemo(() => {
		const scratchpads = new Set(ownScratchpadWorkspaces(orderedWorkspaces));
		return orderedWorkspaces.filter((workspace) => !scratchpads.has(workspace));
	}, [orderedWorkspaces]);
	const listedRemoteWorkspaces = remoteWorkspaces;
	const standaloneWorkspace = useMemo((): WorkspaceSummary => {
		const scratchpads = ownScratchpadWorkspaces(workspaces);
		const local = scratchpads.find((workspace) => workspace.kind === STANDALONE_PROJECT_KIND);
		// Sessions always shows, even with no standalone session yet, so its "+"
		// is there to start the first one.
		if (scratchpads.length === 1 && local) return local;
		return {
			...(local ?? scratchpadSummary(t("standalone.workspaceName"))),
			sessions: scratchpads.flatMap((workspace) => workspace.sessions),
		};
	}, [t, workspaces]);
	const projectAvatars = useProjectAvatars(projectWorkspaces);
	// A pinned session lives under its project, so a project that holds one
	// stays listed rather than hiding behind Show more.
	const projectLimit = useMemo(() => Math.max(SIDEBAR_INITIAL_SECTION_LIMIT, projectWorkspaces.reduce(
		(count, workspace, index) => workspace.sessions.some((session) => isPinnedWorker(session) && session.isTerminated !== true) ? index + 1 : count,
		0,
	)), [projectWorkspaces]);
	const {
		listed: visibleWorkspaces,
		hiddenCount: hiddenProjectCount,
		showAll: showAllProjects,
		toggleShowAll: toggleShowAllProjects,
	} = useShowMoreCap(projectWorkspaces, projectLimit, selection.activeProjectId, isIconRail);
	const projectContentOpen = (projectWorkspaces.length > 0 || remoteHosts.length > 0);
	const projectIds = useMemo(
		() => projectWorkspaces.map((workspace) => workspace.id),
		[projectWorkspaces],
	);
	const projectDragClickGuard = usePostDragClickGuard();
	const [draggingProjectId, setDraggingProjectId] = useState<string | null>(null);
	// Keep the active id and drop target in refs so dragover can decide without a
	// full-list re-render while dragging: only the dragged row re-renders (via
	// `isDragged`), and the drop line updates through dedicated React state.
	const draggingProjectIdRef = useRef<string | null>(null);
	const projectDropTargetRef = useRef<{ overId: string; placement: ProjectDropPlacement } | null>(null);
	useGrabbingCursor(draggingProjectId !== null);
	// The drop line is a single element placed at the boundary's gap centre, so
	// "after A" and "before B" resolve to the same spot (no shift across the
	// boundary). Its top animates so the line slides between projects.
	const [dropLine, setDropLine] = useState<{ top: number; visible: boolean }>({ top: 0, visible: false });

	const clearProjectDropIndicator = useCallback(() => {
		projectDropTargetRef.current = null;
		setDropLine((previous) => ({ ...previous, visible: false }));
	}, []);

	const handleProjectDragStart = useCallback((event: ReactDragEvent<HTMLElement>, projectId: string) => {
		if (!projectIds.includes(projectId)) return;
		event.dataTransfer.effectAllowed = "move";
		// Some engines refuse to begin a drag unless the transfer carries data.
		event.dataTransfer.setData("text/plain", projectId);
		if (EMPTY_DRAG_IMAGE) event.dataTransfer.setDragImage(EMPTY_DRAG_IMAGE, 0, 0);
		draggingProjectIdRef.current = projectId;
		projectDropTargetRef.current = null;
		setDraggingProjectId(projectId);
	}, [projectIds]);

	const handleProjectDragEnd = useCallback(() => {
		const projectId = draggingProjectIdRef.current;
		if (projectId) projectDragClickGuard.markDragEnded(projectId);
		draggingProjectIdRef.current = null;
		clearProjectDropIndicator();
		setDraggingProjectId(null);
	}, [clearProjectDropIndicator, projectDragClickGuard]);

	const handleProjectDragOver = useCallback((event: ReactDragEvent<HTMLElement>, overId: string) => {
		const activeId = draggingProjectIdRef.current;
		if (!activeId || activeId === overId) {
			clearProjectDropIndicator();
			return;
		}
		const row = event.currentTarget;
		const rect = row.getBoundingClientRect();
		const placement: ProjectDropPlacement = event.clientY <= rect.top + rect.height / 2 ? "before" : "after";
		// Pinned and unpinned projects reorder only within their own group.
		const pinned = useSidebarOrderStore.getState().pinnedProjectIds;
		if (pinned.includes(activeId) !== pinned.includes(overId) || reorderAtProjectBoundary(projectIds, activeId, overId, placement) === null) {
			clearProjectDropIndicator();
			return;
		}
		// Only invite the drop once this is a real reorder target.
		event.preventDefault();
		event.dataTransfer.dropEffect = "move";
		const target = projectDropTargetRef.current;
		if (target?.overId === overId && target.placement === placement) return;
		projectDropTargetRef.current = { overId, placement };
		const rows = row.parentElement
			? Array.from(row.parentElement.querySelectorAll<HTMLElement>(":scope > [data-project-drop-target]"))
			: [row];
		const index = rows.indexOf(row);
		const insertAt = placement === "before" ? index : index + 1;
		const last = rows[rows.length - 1];
		const top =
			insertAt <= 0
				? rows[0].offsetTop
				: insertAt >= rows.length
					? last.offsetTop + last.offsetHeight
					: (rows[insertAt - 1].offsetTop + rows[insertAt - 1].offsetHeight + rows[insertAt].offsetTop) / 2;
		setDropLine({ top, visible: true });
	}, [clearProjectDropIndicator, projectIds]);

	const handleProjectDrop = useCallback((event: ReactDragEvent<HTMLElement>) => {
		const activeId = draggingProjectIdRef.current;
		const target = projectDropTargetRef.current;
		if (!activeId || !target) return;
		event.preventDefault();
		const next = reorderAtProjectBoundary(projectIds, activeId, target.overId, target.placement);
		if (next) setProjectOrder(next);
		handleProjectDragEnd();
	}, [handleProjectDragEnd, projectIds, setProjectOrder]);

	const { mutate: pinSessionMutate } = usePinSession();
	const { mutate: unpinSessionMutate } = useUnpinSession();
	const pendingOnKilledRef = useRef<((session: WorkspaceSession) => void) | undefined>(undefined);
	const { mutate: terminateSessionMutate, isPending: isTerminating, variables: terminatingSession } = useTerminateSession({
		onOptimistic: (killed) => {
			pendingOnKilledRef.current?.(killed);
		},
	});
	const killingSessionId = isTerminating ? (terminatingSession?.id ?? null) : null;
	const sessionRowMutations = useMemo<SessionRowMutations>(
		() => ({
			pinSession: pinSessionMutate,
			unpinSession: unpinSessionMutate,
			terminateSession: (target, onKilled) => {
				pendingOnKilledRef.current = onKilled;
				terminateSessionMutate(target);
			},
			killingSessionId,
		}),
		[killingSessionId, pinSessionMutate, terminateSessionMutate, unpinSessionMutate],
	);

	// Group by None and Folders list every listed worker in one recency-ordered
	// list: projectless agents, each project's, and remote hosts'. Pins lead.
	const listEntries = useMemo((): SidebarListEntry[] => {
		if (groupBy === "projects") return [];
		const hostLabels = new Map(remoteHosts.map((host) => [host.hostId, host.label]));
		const scratchpads = new Set(ownScratchpadWorkspaces(workspaces));
		const entries: SidebarListEntry[] = [];
		const seen = new Set<string>();
		const add = (workspace: WorkspaceSummary, routeOf: (session: WorkspaceSession) => string) => {
			for (const session of workerSessions(workspace.sessions)) {
				// The Bots section lists a bot's home, as in the grouped view and the keyboard order.
				if (session.isTerminated === true || isBotSession(session)) continue;
				const hostId = session.hostId ?? workspace.hostId;
				const key = sessionUiKey(session.id, hostId);
				if (seen.has(key)) continue;
				seen.add(key);
				entries.push({
					key,
					session,
					routeProjectId: routeOf(session),
					hostId,
					hostLabel: hostId ? (hostLabels.get(hostId) ?? hostId) : undefined,
					cloud: Boolean(session.cloud),
				});
			}
		};
		for (const workspace of workspaces) {
			// A Cloud standalone agent opens on its own project's route, a local one on the scratchpad's.
			add(workspace, scratchpads.has(workspace)
				? (session) => (session.cloud ? session.workspaceId : STANDALONE_WORKSPACE_ID)
				: () => workspace.id);
		}
		for (const workspace of remoteWorkspaces) add(workspace, () => workspace.id);
		return entries.sort(compareListEntries);
	}, [groupBy, remoteHosts, remoteWorkspaces, workspaces]);
	const folders = useSidebarViewStore((state) => state.folders);
	const collapsedFolderIds = useSidebarViewStore((state) => state.collapsedFolderIds);
	const folderView = useMemo((): { unfiled: SidebarListEntry[]; groups: { folder: SidebarFolder; entries: SidebarListEntry[] }[] } => {
		if (groupBy !== "folders") return { unfiled: listEntries, groups: [] };
		const folderOf = new Map<string, string>();
		for (const folder of folders) for (const key of folder.sessionKeys) folderOf.set(key, folder.id);
		const byFolder = new Map(folders.map((folder) => [folder.id, [] as SidebarListEntry[]]));
		const unfiled: SidebarListEntry[] = [];
		for (const entry of listEntries) {
			const folderId = folderOf.get(entry.key);
			const bucket = folderId ? byFolder.get(folderId) : undefined;
			if (bucket) bucket.push(entry);
			else unfiled.push(entry);
		}
		return { unfiled, groups: folders.map((folder) => ({ folder, entries: byFolder.get(folder.id) ?? [] })) };
	}, [folders, groupBy, listEntries]);
	// Publish the order shown so keyboard navigation walks the rows on screen.
	useEffect(() => {
		if (groupBy === "projects") return;
		const collapsed = new Set(collapsedFolderIds);
		const keys = [
			...folderView.unfiled,
			...folderView.groups.flatMap(({ folder, entries }) => (collapsed.has(folder.id) ? [] : entries)),
		].map((entry) => entry.key);
		useSidebarOrderStore.getState().setSessionOrder(FLAT_SESSION_ORDER_KEY, keys);
		return () => useSidebarOrderStore.getState().clearSessionOrder(FLAT_SESSION_ORDER_KEY);
	}, [collapsedFolderIds, folderView, groupBy]);
	const activeListKey = selection.activeRemoteHostId && selection.activeRemoteSessionId
		? sessionUiKey(selection.activeRemoteSessionId, selection.activeRemoteHostId)
		: selection.activeSessionId;
	const openListEntry = useLatestCallback((entry: SidebarListEntry) => {
		recordManualWorkerOpen(entry.key);
		if (entry.hostId) void remoteNavigate(sessionNavigateTarget(entry.routeProjectId, entry.session.id, entry.hostId));
		else selection.goSession(entry.routeProjectId, entry.session.id);
	});
	const handleListEntryKilled = useLatestCallback((killed: WorkspaceSession) => {
		const index = listEntries.findIndex((entry) => entry.session.id === killed.id && entry.session.hostId === killed.hostId);
		if (index === -1 || listEntries[index]!.key !== activeListKey) return;
		const next = listEntries[index + 1] ?? listEntries[index - 1];
		if (next) openListEntry(next);
		else selection.goHome();
	});
	const markAllRead = useLatestCallback(() => {
		const { markRead } = useSessionReadStore.getState();
		for (const workspace of [...workspaces, ...remoteWorkspaces]) {
			for (const session of workerSessions(workspace.sessions)) {
				const at = Date.parse(session.updatedAt);
				if (Number.isFinite(at)) markRead(sessionReadKey(session), at);
			}
		}
	});
	// Detailed rows name their project where the list does not group by it.
	const projectByKey = useMemo(() => {
		const map = new Map<string, SessionRowProject>();
		for (const workspace of projectWorkspaces) {
			map.set(workspace.id, { name: workspace.name, seed: workspace.path || workspace.id, avatarUrl: projectAvatars.get(projectAvatarKey(workspace)) });
		}
		for (const workspace of remoteWorkspaces) {
			map.set(sessionUiKey(workspace.id, workspace.hostId), { name: workspace.name, seed: workspace.path || workspace.id });
		}
		return map;
	}, [projectAvatars, projectWorkspaces, remoteWorkspaces]);
	// Grouped by project the rows never look their project up, so the map stays
	// out of the value there: a new map must not re-render every row on a switch.
	const projectLookup = groupBy === "projects" ? null : projectByKey;
	const rowDisplay = useMemo((): SessionRowDisplay => ({
		detailed: density === "detailed",
		folderDrag: groupBy === "folders",
		projectOf: projectLookup
			? (session) => projectLookup.get(sessionUiKey(session.workspaceId, session.hostId))
			: undefined,
	}), [density, groupBy, projectLookup]);
	const remoteProjects = useMemo(() => {
		const hostLabels = new Map(remoteHosts.map((host) => [host.hostId, host.label]));
		// A computer that went offline keeps its cached projects in the list.
		const connected = new Set(remoteHosts.filter((host) => host.status === "connected").map((host) => host.hostId));
		return remoteWorkspaces.map((workspace) => ({
			workspace,
			hostLabel: (workspace.hostId && hostLabels.get(workspace.hostId)) || workspace.hostId || "",
			connected: Boolean(workspace.hostId && connected.has(workspace.hostId)),
		}));
	}, [remoteHosts, remoteWorkspaces]);
	// A Cloud standalone agent shared with the person has no board: it opens its one session.
	const openProjectFromMenu = (projectId: string) => {
		const workspace = projectWorkspaces.find((candidate) => candidate.id === projectId);
		const agentSession = workspace?.standaloneAgent ? workerSessions(workspace.sessions)[0] : undefined;
		if (agentSession) selection.goSession(projectId, agentSession.id);
		else selection.goProject(projectId);
	};

	return (
		// Pinned sidebars start below shell chrome.
		<SessionRowMutationsContext.Provider value={sessionRowMutations}>
		<SessionRowDisplayContext.Provider value={rowDisplay}>
		<SidebarRoot
			role="complementary"
			aria-label={t("common.sidebar")}
			collapsible={collapsible}
			resizeScopeRef={resizeScopeRef}
			data-telemetry-surface="sidebar"
			data-expanded-chrome={expandedChromeVisible ? "visible" : "hidden"}
			data-topbar-offset={underTopbar ? topbarOffset : undefined}
			className={cn(
				"sidebar-focusless",
				// Keep the transparent 1px border on every route so navigation
				// cannot change the content width. Match it with the left gutter.
				"pl-px border-transparent",
				// Prefer top/bottom over h-svh/inset-y so titlebar offset (`top-(--sidebar-chrome-offset)`)
				// clears chrome without fighting a second height constraint.
				!underTopbar
					? "top-0 bottom-0"
					: "top-(--sidebar-chrome-offset) bottom-0 h-auto!",
			)}
		>
			<SidebarHeader className="gap-0 p-0 px-3 pt-2 group-data-[collapsible=icon]:px-1.5 group-data-[collapsible=icon]:pt-2">
				{/*
				 * Brand → home. Design contracts (do not regress):
				 * - Click navigates home; do NOT add hover/focus *fill* (styles.css
				 *   opts `[data-sidebar-brand]` out of `.sidebar-focusless` wash).
				 * - Keyboard focus uses the dedicated outline rule in styles.css —
				 *   never `focus-visible:outline-none` (global kill would leave it blind).
				 * - No separate "home" affordance on the mark — the whole brand is the control.
				 */}
				{/* The brand row: the mark and name on the left, Search on the right.
				    On macOS/Linux the titlebar above it holds only the sidebar toggle,
				    right-aligned over Search. */}
				{!isIconRail && !isCollapsedRail ? (
					<div className="flex w-full shrink-0 items-center gap-1 pb-2 pl-1.25 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:pl-0">
						<Pressable
							data-telemetry-id="sidebar.home"
							aria-label={t("shell.goHome")}
							className="group/brand flex min-w-0 flex-1 items-center gap-1.5 rounded-md text-left group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:gap-1 group-data-[collapsible=icon]:pb-2"
							data-sidebar-brand=""
							onClick={() => selection.goHome()}
							type="button"
						>
							<span className="sidebar-expanded-chrome inline-flex min-w-0 items-center gap-1.5 text-base font-semibold leading-tight tracking-tight-lg text-foreground">
								<BuildInfoTooltip>
									<span className="inline-flex min-w-0 items-center gap-1.5">
										{/* Optical alignment: the baton pushes the body below the SVG box centre,
										    and "Orchestrator" has no descenders so its line box sits slightly low. */}
										<AOMascot className="h-5.5 w-5.5 shrink-0 -translate-y-[1.5px]" />
										<span className="min-w-0 truncate -translate-y-px" data-brand-label="">Orchestrator</span>
									</span>
								</BuildInfoTooltip>
							</span>
						</Pressable>
						<Tooltip>
							<TooltipTrigger asChild>
								<Button
									aria-label={t("shell.search")}
									className="[&_svg]:size-icon-md"
									data-telemetry-id="sidebar.search"
									// Open after this click, not inside it: mounting the palette while the
									// tooltip layer tears down from the same pointer sequence dismissed it.
									onClick={() => queueMicrotask(() => setCommandPaletteOpen(true))}
									size="icon-sm"
									type="button"
									variant="quiet"
								>
									<Search aria-hidden="true" />
								</Button>
							</TooltipTrigger>
							<TooltipContent shortcut="command-palette" side="bottom">{t("shell.search")}</TooltipContent>
						</Tooltip>
					</div>
				) : null}
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							data-telemetry-id="sidebar.collapse"
							aria-label={isCollapsed ? t("shell.expandSidebar") : t("shell.collapseSidebar")}
							className="hidden size-control-board rounded-lg group-data-[collapsible=icon]:inline-flex [&_svg]:size-icon-md"
							onClick={toggleSidebar}
							size="none"
							type="button"
							variant="quiet"
						>
							<PanelLeft aria-hidden="true" />
						</Button>
					</TooltipTrigger>
					<TooltipContent shortcut="toggle-sidebar" side="right">
						{isCollapsed ? t("shell.expandSidebar") : t("shell.collapseSidebar")}
					</TooltipContent>
				</Tooltip>
			</SidebarHeader>

			{settingsPage ? (
				<SettingsSidebarNav layer={settingsPage} />
			) : (
			<>
			{/* Keep Search + section chrome fixed above the scrollable sidebar content. */}
			<div data-sidebar-topnav="" className="flex shrink-0 flex-col gap-0 px-2 group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:px-1.5">
				{isIconRail || isCollapsedRail ? (
				<>
				<SidebarGroup className="p-0 pb-1 group-data-[collapsible=icon]:pb-1">
					<SidebarGroupContent>
						<SidebarMenu className="gap-1 group-data-[collapsible=icon]:gap-1">
							<SidebarSearchButton onOpen={() => setCommandPaletteOpen(true)} />
						</SidebarMenu>
					</SidebarGroupContent>
				</SidebarGroup>
				<SidebarMenu className="mb-4 gap-1 group-data-[collapsible=icon]:gap-1">
					<SidebarMenuItem>
						<SidebarTopNavRow
							active={selection.isAutomations}
							icon={<CalendarClock aria-hidden="true" />}
							label={t("automations.title")}
							onClick={selection.goAutomations}
							tooltip={isCollapsed ? t("automations.title") : undefined}
						/>
					</SidebarMenuItem>
					<SidebarMenuItem>
						<SidebarTopNavRow
							active={selection.isArtifacts}
							icon={<Package aria-hidden="true" />}
							label={t("artifacts.title")}
							onClick={selection.goArtifacts}
							tooltip={isCollapsed ? t("artifacts.title") : undefined}
							trailing={artifactTotal > 0 ? String(artifactTotal) : undefined}
						/>
					</SidebarMenuItem>
					{/* The comment threads the person is in, once the control plane has the view. */}
					{threads.supported ? (
						<SidebarMenuItem>
							<SidebarTopNavRow
								active={selection.isThreads}
								icon={<MessagesSquare aria-hidden="true" />}
								label={t("threads.title")}
								onClick={selection.goThreads}
								tooltip={isCollapsed ? t("threads.title") : undefined}
								trailing={threads.count > 0 ? String(threads.count) : undefined}
								trailingLabel={threads.count > 0 ? t("threads.unreadCount", { count: threads.count }) : undefined}
								trailingTone="unread"
							/>
						</SidebarMenuItem>
					) : null}
					{!workspaceError ? (
						<SidebarMenuItem>
							<ProjectsNavMenu
								active={Boolean(selection.activeProjectId && !selection.activeSessionId)}
								avatars={projectAvatars}
								onOpenProject={openProjectFromMenu}
								onOpenRemoteProject={onOpenRemoteProject}
								projects={projectWorkspaces}
								remoteProjects={remoteProjects}
							/>
						</SidebarMenuItem>
					) : null}
				</SidebarMenu>
				</>
				) : null}
				{/* At the collapsed rail the bots list fades out with the sections, so
				    each bot stays reachable here as its face. */}
				{/* Bounded and scrolling, so many bots never push the rail past the window. */}
				{isCollapsedRail ? (
					<SidebarMenu className="scrollbar-none mb-3 max-h-[40vh] min-h-0 gap-0.5 overflow-y-auto" data-sidebar-bots-rail="">
						<BotsSidebarRail
							renderBot={({ bot, active, open }) => (
								<SidebarMenuItem key={bot.id}>
									{/* 18px: the face is wider than tall, so it draws as wide as the 16px icons. */}
									<SidebarTopNavRow active={active} icon={<BotMascot color={bot.color} size="xs" className="!size-[18px]" />} label={bot.name} onClick={open} tooltip={bot.name} />
								</SidebarMenuItem>
							)}
						/>
					</SidebarMenu>
				) : null}
			</div>

			<SidebarContent
				aria-hidden={isCollapsedRail || undefined}
				inert={isCollapsedRail}
				data-sidebar-sections=""
				className="scrollbar-none gap-0 px-2 group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:px-1.5"
			>
				<SidebarGroup className="min-h-0 flex-1 p-0">
					{/* Tree (project-sidebar__tree) */}
					<SidebarGroupContent
						className="sidebar-sections-container grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] auto-rows-[minmax(0,auto)] content-start group-data-[collapsible=icon]:flex group-data-[collapsible=icon]:flex-col"
					>
						{/* The create-project flow stays mounted out of sight so it keeps
						    owning ⌘N on every route; the strip's ⋯ menu opens it on request. */}
						<span className="hidden">
							<CreateProjectButton
								existingProjectPaths={existingProjectPaths}
								remoteHosts={remoteHosts}
								onCreateRemoteProject={onCreateRemoteProject}
								onInitializeRemoteProject={onInitializeRemoteProject}
								onCloneProject={onCloneProject}
								onCreateProject={onCreateProject}
								onInitializeProject={onInitializeProject}
								onOpenExistingProject={openExistingProject}
							/>
						</span>
						{/* Bots take the same small section label as Orchestrators and Sessions;
						    the label itself opens and shuts the list. */}
						<BotsSidebarSection
							renderHeader={({ label, open, onToggle, trailing }) => (
								<div className="flex h-9 shrink-0 items-center gap-0.5 pl-1.5 pr-1 text-sm font-medium text-foreground" data-bots-header="">
									<Pressable
										aria-expanded={open}
										aria-label={label}
										className={cn(NAV_ROW_HIGHLIGHT_HOST_CLASS, "-ml-1.5 flex h-7 min-w-0 flex-1 items-center rounded-lg pl-1.5 text-left outline-hidden focus-visible:ring-2 focus-visible:ring-sidebar-ring")}
										onClick={onToggle}
										type="button"
									>
										<NavRowHighlight />
										<span className="relative z-[1] min-w-0 truncate">{label}</span>
									</Pressable>
									<span className="inline-flex shrink-0 items-center [&_button]:text-muted-foreground [&_button:hover]:text-foreground">{trailing}</span>
								</div>
							)}
						/>
						{!workspaceError && !isIconRail ? (
							<OrchestratorsSection
								activeProjectId={selection.activeProjectId}
								activeSessionId={selection.activeSessionId}
								avatars={projectAvatars}
								projects={projectWorkspaces}
							/>
						) : null}
						{!isIconRail ? <SessionsSectionHeader onMarkAllRead={markAllRead} projects={projectWorkspaces} remoteProjects={remoteProjects} /> : null}
						{workspaceError ? (
							<div className="sidebar-expanded-chrome px-2.5 py-3 group-data-[collapsible=icon]:hidden">
								<p className="text-sm text-foreground">{orchestratorMode === "v2" ? t("shell.couldNotLoadOrchestrators") : t("shell.couldNotLoadProjects")}</p>
								<p className="mt-1 text-caption text-passive">{workspaceError}</p>
							</div>
						) : null}
						{groupBy !== "projects" && !workspaceError ? (
							<SectionBody open className="min-h-0 flex-initial">
								<SidebarSectionScroller
									className={`${SECTION_SCROLLER_CLASS} min-h-0 flex-1`}
									testId="sidebar-sessions-scroller"
									wrapperClassName="flex flex-col flex-1"
								>
									<SessionListView
										activeKey={activeListKey}
										groups={folderView.groups}
										onKilled={handleListEntryKilled}
										onOpenEntry={openListEntry}
										showFolders={groupBy === "folders"}
										unfiled={folderView.unfiled}
									/>
								</SidebarSectionScroller>
							</SectionBody>
						) : null}
						{groupBy === "projects" && !workspaceError ? (
							<ScratchpadSection
								workspace={standaloneWorkspace}
								selection={selection}
								isCollapsed={isIconRail}
							/>
						) : null}
						{groupBy === "projects" && (projectWorkspaces.length > 0 || remoteHosts.length > 0) ? (
							<SectionBody open={projectContentOpen} className="min-h-0 flex-initial group-data-[collapsible=icon]:flex-none">
								<SidebarSectionScroller
									className={`${SECTION_SCROLLER_CLASS} min-h-0 flex-1`}
									testId="sidebar-projects-scroller"
									wrapperClassName="flex flex-col flex-1"
								>
									<SidebarMenu className="relative gap-0.5 rounded-lg group-data-[collapsible=icon]:gap-1 group-data-[collapsible=icon]:rounded-none">
										{!workspaceError && visibleWorkspaces.map((workspace) => (
											<ProjectItem
												key={workspace.id}
												workspace={workspace}
												avatarUrl={projectAvatars.get(projectAvatarKey(workspace))}
												expanded={expandedIds.has(workspace.id) || (initialActiveSessionProjectId === workspace.id && !dismissedInitialActiveProjectIds.has(workspace.id))}
												selection={selection}
												isDragged={draggingProjectId === workspace.id}
												projectDragInProgress={draggingProjectId !== null}
												consumeDragClick={projectDragClickGuard.consumeClick}
												onToggle={toggleProjectDisclosure}
												onOrchestratorButtonOpen={noteOrchestratorButtonOpen}
												onRemoveProject={onRemoveProject}
												onProjectDragStart={handleProjectDragStart}
												onProjectDragEnd={handleProjectDragEnd}
												onProjectDragOver={handleProjectDragOver}
												onProjectDrop={handleProjectDrop}
											/>
										))}
										<RemoteHostsSection
											hosts={remoteHosts}
											workspaces={listedRemoteWorkspaces}
											failedHostIds={remoteFailedHostIds}
											renderProject={(host, workspace) => {
												const hostId = host.hostId;
												const projectKey = sessionUiKey(workspace.id, hostId);
												const scopedSelection: Selection = {
													...selection,
													activeProjectId: selection.activeRemoteHostId === hostId ? selection.activeRemoteProjectId : undefined,
													activeSessionId: selection.activeRemoteHostId === hostId ? selection.activeRemoteSessionId : undefined,
												goProject: (projectId) => { onOpenRemoteProject(hostId, projectId); return undefined; },
													goSession: (projectId, sessionId) => { void remoteNavigate(sessionNavigateTarget(projectId, sessionId, hostId)); },
													goSettings: (projectId) => onConfigureRemoteProject(hostId, projectId),
												};
												return <ProjectItem
													key={projectKey}
													workspace={workspace}
													hostLabel={host.label}
													expanded={!collapsedRemoteProjects.has(projectKey)}
													selection={scopedSelection}
													isDragged={false}
													projectDragInProgress={false}
													consumeDragClick={() => false}
													onToggle={() => setCollapsedRemoteProjects((previous) => {
														const next = new Set(previous);
														next.has(projectKey) ? next.delete(projectKey) : next.add(projectKey);
														return next;
													})}
													onRemoveProject={(projectId) => onRemoveRemoteProject(hostId, projectId)}
													onOpenOrchestrator={() => onOpenRemoteOrchestrator(hostId, workspace.id)}
													onProjectDragStart={() => undefined}
													onProjectDragEnd={() => undefined}
													onProjectDragOver={() => undefined}
													onProjectDrop={() => undefined}
												/>;
											}}
											onRetry={onRetryRemoteHosts}
										/>
										{isIconRail && <CreateProjectListItem />}
										<div
											aria-hidden="true"
											data-project-drop-line=""
											className="pointer-events-none absolute inset-x-0 z-[70] h-px rounded-full bg-foreground transition-opacity duration-fast"
											style={{ top: dropLine.top, opacity: dropLine.visible ? 1 : 0 }}
										/>
									</SidebarMenu>
								</SidebarSectionScroller>
								{!isIconRail && hiddenProjectCount > 0 ? (
									<ShowMoreRow
										expanded={showAllProjects}
										label={
											showAllProjects
												? t(orchestratorMode === "v2" ? "shell.showFewerOrchestrators" : "shell.showLessProjects")
												: t(orchestratorMode === "v2" ? "shell.showMoreOrchestrators" : "shell.showMoreProjects", { count: hiddenProjectCount })
										}
											onClick={toggleShowAllProjects}
									/>
								) : null}
							</SectionBody>
						) : null}
					</SidebarGroupContent>
				</SidebarGroup>
			</SidebarContent>
			</>
			)}

			{/* Footer: update rows on top, then the sidebar's one row of buttons:
			    the app menu (account, Settings, Usage), then Automations,
			    Artifacts, Threads, Mobile and Settings. No divider. Bottom spacing
			    stays inside the footer so there is no empty strip beneath it. */}
			<SidebarFooter
				className="relative mt-auto gap-0 overflow-hidden px-2 !pb-2 !pt-0 transition-[padding] duration-moderate ease-linear group-data-[collapsible=icon]:min-h-20 group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:overflow-visible group-data-[collapsible=icon]:px-1.5 group-data-[collapsible=icon]:!pb-2 group-data-[collapsible=icon]:!pt-1.5"
			>
				{/* Always-present daemon status mirror for the smoke suite: no visible
				    daemon-state copy is guaranteed to be mounted elsewhere. */}
				{daemonStatus && (
					<span aria-hidden="true" className="sr-only" data-testid="daemon-status" data-state={daemonStatus.state}>
						daemon {daemonStatus.state}
					</span>
				)}
				<div
					aria-hidden={isCollapsed || undefined}
					// Faded out while collapsed, so keyboard focus must not land in it either.
					inert={isCollapsed}
					// `hidden` (display: none) is for the real icon rail only. Hiding the footer
					// this way while an offcanvas sidebar slides away drops its content at once,
					// before the slide finishes. aria-hidden and tabIndex -1 already keep it
					// out of reach while collapsed.
					hidden={isIconRail}
					data-sidebar-footer-expanded=""
					className="sidebar-expanded-chrome relative flex w-full min-w-46.5 flex-col"
				>
					<div className={FOOTER_UPDATES_CLASS}>
						<CloudSuggestionSidebarBanner tabIndex={isCollapsed ? -1 : 0} />
						<SidebarUpdateRow
							onRequestInstall={openUpdateInstallPrompt}
							status={updateStatus}
							tabIndex={isCollapsed ? -1 : 0}
						/>
					</div>
					{settingsPage ? (
						<div className={FOOTER_BOTTOM_ROW_CLASS}>
							<Pressable
								className={FOOTER_NAV_BUTTON_CLASS}
								onClick={settingsPage.close}
								tabIndex={isCollapsed ? -1 : 0}
								type="button"
							>
								<NavRowHighlight />
								<span className="relative z-[1] flex min-w-0 flex-1 items-center gap-2 [&_svg]:size-icon-sm [&_svg]:shrink-0">
									<ArrowLeft aria-hidden="true" />
									<span className="tracking-tight">{t("settings.back")}</span>
								</span>
							</Pressable>
						</div>
					) : (
						<SidebarNavStrip
							artifactsActive={selection.isArtifacts}
							automationsActive={selection.isAutomations}
							onOpenArtifacts={selection.goArtifacts}
							onOpenAutomations={selection.goAutomations}
							onOpenThreads={threads.supported ? selection.goThreads : undefined}
							onOpenSettings={() => selection.goGlobalSettings()}
							threadsActive={selection.isThreads}
							threadsUnread={threads.count}
							devices={<FooterDevicesMenu onOpenDevicesPage={selection.goMobileDevices} tabIndex={isCollapsed ? -1 : 0} />}
							leading={
								<FooterAppMenu
									onOpenSettings={() => selection.goGlobalSettings()}
									onOpenUsage={selection.goUsage}
									tabIndex={isCollapsed ? -1 : 0}
									usageActive={selection.isUsage}
								/>
							}
						/>
					)}
				</div>
				{/* Keep the collapsed icon rail in its own slot instead of pairing it
				    with an opaque Settings footer row: reusing that DOM node on close
				    triggers transition-opacity from 1 to 0 and flashes the centered
				    Settings icon in the middle of the footer. */}
				{!settingsPage ? (
					<div
						aria-hidden={!isCollapsed || undefined}
						data-sidebar-rail-footer=""
						className="pointer-events-none absolute inset-x-1.5 bottom-0 top-auto flex min-h-row-md flex-col items-center justify-end gap-1 opacity-0 transition-opacity duration-normal ease-out group-data-[collapsible=icon]:pointer-events-auto group-data-[collapsible=icon]:!bottom-2 group-data-[collapsible=icon]:opacity-100"
					>
						<SidebarUpdateRail
							onRequestInstall={openUpdateInstallPrompt}
							status={updateStatus}
							tabIndex={isCollapsed ? 0 : -1}
						/>
						<CloudSignInRailButton tabIndex={isCollapsed ? 0 : -1} />
						<CloudAccountRailButton tabIndex={isCollapsed ? 0 : -1} />
						<Tooltip>
							<TooltipTrigger asChild>
								<Pressable
									data-telemetry-id="sidebar.usage"
									aria-current={selection.isUsage ? "page" : undefined}
									aria-label={t("usage.title")}
									className={FOOTER_RAIL_BUTTON_CLASS}
									onClick={selection.goUsage}
									tabIndex={isCollapsed ? 0 : -1}
									type="button"
								>
									<NavRowHighlight active={selection.isUsage} />
									<span className="relative z-[1] grid place-items-center [&_svg]:size-icon-md">
										<Gauge aria-hidden="true" />
									</span>
								</Pressable>
							</TooltipTrigger>
							<TooltipContent side="right">{t("usage.title")}</TooltipContent>
						</Tooltip>
						{/* The footer's Devices menu, opening beside the rail. */}
						<FooterDevicesMenu
							onOpenDevicesPage={selection.goMobileDevices}
							rail
							tabIndex={isCollapsed ? 0 : -1}
						/>
						<Tooltip>
							<TooltipTrigger asChild>
								<Pressable
									data-telemetry-id="sidebar.settings"
									aria-label={t("shell.settings")}
									className={FOOTER_RAIL_BUTTON_CLASS}
									onClick={() => selection.goGlobalSettings()}
									tabIndex={isCollapsed ? 0 : -1}
									type="button"
								>
									<NavRowHighlight />
									<span className="relative z-[1] grid place-items-center [&_svg]:size-icon-md">
										<Settings aria-hidden="true" />
									</span>
								</Pressable>
							</TooltipTrigger>
							<TooltipContent shortcut="open-settings" side="right">{t("shell.settings")}</TooltipContent>
						</Tooltip>
					</div>
				) : collapsible === "rail" ? (
					// Settings in the rail: the expanded Back row fades with the labels,
					// so the rail keeps a Back icon in the same bottom slot.
					<div
						aria-hidden={!isCollapsed || undefined}
						data-sidebar-rail-footer=""
						className="pointer-events-none absolute inset-x-1.5 bottom-0 top-auto flex flex-col items-center justify-end opacity-0 transition-opacity duration-normal ease-out"
					>
						<Tooltip>
							<TooltipTrigger asChild>
								<Pressable
									aria-label={t("settings.back")}
									className={FOOTER_RAIL_BUTTON_CLASS}
									onClick={settingsPage.close}
									tabIndex={isCollapsed ? 0 : -1}
									type="button"
								>
									<NavRowHighlight />
									<span className="relative z-[1] grid place-items-center [&_svg]:size-icon-md">
										<ArrowLeft aria-hidden="true" />
									</span>
								</Pressable>
							</TooltipTrigger>
							<TooltipContent side="right">{t("settings.back")}</TooltipContent>
						</Tooltip>
					</div>
				) : null}
			</SidebarFooter>

			{/* useResizable owns clamp. */}
			<ResizeHandle
				className="group-data-[state=collapsed]:hidden"
				edge={centerPanelEdge}
				onDoubleClick={onResizeDoubleClick}
				onPointerDown={onResizePointerDown}
				side="right"
				style={noDragStyle}
			/>
			<SidebarRail
				data-telemetry-id="sidebar.collapse"
				aria-label={t("shell.expandSidebar")}
				className="group-data-[state=expanded]:hidden hover:after:bg-transparent"
				onClick={() => setOpen(true)}
				onPointerDown={onCollapsedResizePointerDown}
			/>
		</SidebarRoot>
		</SessionRowDisplayContext.Provider>
		</SessionRowMutationsContext.Provider>
	);
});

type Selection = ReturnType<typeof useSelection>;

type ProjectItemProps = {
	workspace: WorkspaceSummary;
	/** The repository owner's avatar, shown in place of the folder icon. */
	avatarUrl?: string;
	hostLabel?: string;
	onOpenOrchestrator?: () => void;
	/** Called with the orchestrator chat the row's Orchestrator button is about to open. */
	onOrchestratorButtonOpen?: (sessionId: string) => void;
	expanded: boolean;
	selection: Selection;
	isDragged: boolean;
	projectDragInProgress: boolean;
	consumeDragClick: (id: string) => boolean;
	onToggle: (projectId: string) => void;
	onRemoveProject: (projectId: string, cloud: boolean) => void;
	onProjectDragStart: (event: ReactDragEvent<HTMLElement>, projectId: string) => void;
	onProjectDragEnd: () => void;
	onProjectDragOver: (event: ReactDragEvent<HTMLElement>, overId: string) => void;
	onProjectDrop: (event: ReactDragEvent<HTMLElement>) => void;
};

// The part of the route selection one project row renders from. A switch
// between two other projects' sessions leaves it unchanged. The active project
// keys on the raw session id: a just-opened session may not be listed yet.
function projectSelectionKey(workspace: WorkspaceSummary, selection: Selection): string {
	const sessionId = selection.activeSessionId ?? "";
	if (selection.activeProjectId === workspace.id) return `active\u0000${sessionId}`;
	return workspace.sessions.some((session) => session.id === sessionId) ? sessionId : "";
}

// Session switches replace the shared selection object. Re-render a project
// only when its own slice of the selection (or any other prop) changed, so a
// switch does not re-render every project's rows, menus, and dialogs.
function projectItemPropsEqual(previous: ProjectItemProps, next: ProjectItemProps): boolean {
	const keys = Object.keys(next) as (keyof ProjectItemProps)[];
	if (keys.length !== Object.keys(previous).length) return false;
	for (const key of keys) {
		if (key !== "selection" && !Object.is(previous[key], next[key])) return false;
	}
	const a = previous.selection;
	const b = next.selection;
	return a.goSession === b.goSession && a.goProject === b.goProject && a.goHome === b.goHome &&
		a.goSettings === b.goSettings && projectSelectionKey(previous.workspace, a) === projectSelectionKey(next.workspace, b);
}

/** Builds a menu's rows when the open menu mounts them. */
function LazyMenuEntries({ build }: { build: () => MenuEntry[] }) {
	return <MenuEntries entries={build()} />;
}

const ProjectItem = memo(function ProjectItem({
	workspace,
	avatarUrl,
	hostLabel,
	onOpenOrchestrator,
	onOrchestratorButtonOpen,
	expanded,
	selection,
	isDragged,
	projectDragInProgress,
	consumeDragClick,
	onToggle,
	onRemoveProject,
	onProjectDragStart,
	onProjectDragEnd,
	onProjectDragOver,
	onProjectDrop,
}: ProjectItemProps) {
	const { t } = useTranslation();
	// In Orchestrator V2 a local or self-hosted project shows as its
	// orchestrator: the bot's face and name, and the row opens its chat.
	const v2Bot = useProjectOrchestratorBot(workspace);
	const botViewActive = useProjectBotViewActive(workspace, Boolean(v2Bot));
	const openBotView = useOpenProjectBotView(workspace);
	const displayName = v2Bot?.name ?? workspace.name;
	const nameWithHost = hostLabel ? `${displayName} · ${hostLabel}` : displayName;
	const isStandalone = workspace.id === STANDALONE_WORKSPACE_ID;
	// A Cloud standalone agent (here, one shared with the person) is one
	// session: it has no board, orchestrator or project settings to offer.
	const isAgent = workspace.standaloneAgent === true;
	const activeProjectMatches = selection.activeProjectId === workspace.id;
	const projectHeaderRef = useRef<HTMLDivElement>(null);
	const projectSessionsRef = useRef<HTMLDivElement>(null);
	const dashboardActive = activeProjectMatches && !selection.activeSessionId;
	const orchestratorActive = botViewActive || (
		activeProjectMatches &&
		workspace.sessions.some(
			(session) => session.id === selection.activeSessionId && session.kind === "orchestrator",
		));

	const queryClient = useQueryClient();
	const [confirmOpen, setConfirmOpen] = useState(false);
	const [isSpawning, setIsSpawning] = useState(false);
	const projectKey = sessionUiKey(workspace.id, workspace.hostId);
	const isProjectProvisioning = useUiStore((state) => state.provisioningProjectIds.has(projectKey));
	const projectActive = dashboardActive || orchestratorActive || (activeProjectMatches && isProjectProvisioning);
	const isProjectRestarting = useUiStore((state) => state.restartingProjectIds.has(projectKey));
	// Grouped sessions sit flush under their project's label, drawn exactly like
	// the ungrouped list: no tree rail and no indent.
	const tree = false;
	const openOrchestratorOnProjectClick = useUiStore((state) => state.openOrchestratorOnProjectClick);
	const requestNewTask = useUiStore((state) => state.requestNewTask);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const projectIsDragging = isDragged;
	// Keep completed PR sessions reachable while their runtime still exists.
	// Only termination removes a worker from the sidebar; archived sessions stay
	// reachable through SessionsBoard.
	// A project shared from another organization lists every session shared
	// with this person, its orchestrator included: a guest has no orchestrator
	// of their own to reach it through.
	const visibleSessions = useMemo(
		() => (workspace.shared
			? [...workspace.sessions].sort((a, b) => Number(isOrchestratorSession(b)) - Number(isOrchestratorSession(a)))
			: sortedWorkerSessions(workspace.sessions)
		).filter((session) => session.isTerminated !== true),
		[workspace.sessions, workspace.shared],
	);
	const projectNeedsInput = useMemo(() => visibleSessions.some(sessionNeedsInput), [visibleSessions]);
	// What a collapsed project signals, strongest first: a session waiting on the
	// user (the question mark replaces the icon), then one whose agent is working, then a
	// finished turn the user has not opened (both a corner dot on the icon, like
	// the orchestrator button's).
	const markRead = useSessionReadStore((state) => state.markRead);
	const openSessionId = selection.activeSessionId;
	const viewedSession = visibleSessions.find((session) => session.id === openSessionId);
	// The open session's row marks it read, but a collapsed project has no rows,
	// so the project keeps it read too: nothing the user is looking at is unread.
	useEffect(() => {
		if (!viewedSession) return;
		const updated = Date.parse(viewedSession.updatedAt);
		if (Number.isFinite(updated)) markRead(sessionReadKey(viewedSession), updated);
	}, [markRead, viewedSession]);
	const sessionIndicators = useMemo(
		() => visibleSessions.map((session) => getSessionRowIndicator(session)),
		[visibleSessions],
	);
	const projectWorking = !projectNeedsInput && sessionIndicators.some(isSessionRowWorkingIndicator);
	const projectHasUnread = useSessionReadStore((state) => {
		if (projectNeedsInput || projectWorking) return false;
		return visibleSessions.some(
			(session, index) => session.id !== openSessionId && sessionIndicators[index] === null && isSessionUnread(session, state),
		);
	});
	const projectActivity = projectNeedsInput
		? ("input" as const)
		: projectWorking
			? ("working" as const)
			: projectHasUnread
				? ("unread" as const)
				: null;
	const { sessions, setSessionOrder, sessionLimit } = useSidebarGroup(visibleSessions, SIDEBAR_PROJECT_SESSION_LIMIT, "project");
	// Publish the order shown here so keyboard navigation follows it.
	useEffect(() => {
		const sessionIds = sessions.map((session) => session.id);
		useSidebarOrderStore.getState().setSessionOrder(projectKey, sessionIds);
		return () => useSidebarOrderStore.getState().clearSessionOrder(projectKey);
	}, [projectKey, sessions]);
	// Pins are never behind Show more: the cap lists at least all of them.
	const {
		listed: listedSessions,
		hiddenCount: hiddenSessionCount,
		showAll: showAllSessions,
		toggleShowAll: toggleShowAllSessions,
	} = useShowMoreCap(sessions, sessionLimit, selection.activeSessionId);
	useLayoutEffect(() => {
		const header = projectHeaderRef.current;
		const content = projectSessionsRef.current;
		const scroller = header?.closest<HTMLElement>("[data-sidebar-section-scroller]");
		if (!activeProjectMatches || !expanded || !header || !content || !scroller) return;
		// Keep the sticky header clear while preventing session rows from painting
		// through it. Scroll/resize only changes the clip, not the list's layout.
		const updateClip = () => {
			const covered = Math.max(0, header.getBoundingClientRect().bottom - content.getBoundingClientRect().top);
			content.style.clipPath = `inset(${covered}px 0 0 0)`;
		};
		updateClip();
		scroller.addEventListener("scroll", updateClip, { passive: true });
		const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(updateClip);
		observer?.observe(header);
		observer?.observe(content);
		return () => {
			scroller.removeEventListener("scroll", updateClip);
			observer?.disconnect();
			content.style.removeProperty("clip-path");
		};
	}, [activeProjectMatches, expanded, showAllSessions]);
	// Stable while the ids are: a rebuilt array would invalidate every sortable row.
	const listedSessionIds = useStableArray(useMemo(() => listedSessions.map((session) => session.id), [listedSessions]));
	const commitSessionOrder = useCallback(
		(next: string[] | null) => {
			if (!next) return;
			// Only the listed slice is draggable, so keep the still-hidden tail
			// behind it rather than letting applyOrder float it to the front.
			const listed = new Set(next);
			setSessionOrder(splitGroupOrder([...next, ...sessions.filter((session) => !listed.has(session.id)).map((session) => session.id)], sessions));
		},
		[sessions],
	);
	// Stable row handlers: selection changes on every session switch, and a new
	// handler would re-render every row (with its menus, tooltips, and dialogs).
	const openSession = useLatestCallback((sessionId: string) => {
		recordManualWorkerOpen(sessionId);
		selection.goSession(workspace.id, sessionId);
	});
	const handleSessionKilled = useLatestCallback((killedSession: WorkspaceSession) => {
		if (selection.activeSessionId !== killedSession.id) return;
		const nextRoute = resolveNextNavigationAfterSessionKill(workspace, killedSession.id, sessions);
		if (nextRoute.target === "session") {
			selection.goSession(workspace.id, nextRoute.sessionId);
		} else if (workspace.id === STANDALONE_WORKSPACE_ID || isAgent) {
			selection.goHome();
		} else {
			selection.goProject(workspace.id);
		}
	});
	// The project's live orchestrator (if any) backs the hover Orchestrator
	// button: navigate to it when present, otherwise spawn one first.
	const orchestrator = newestActiveOrchestrator(workspace.sessions);
	const canResumeOrchestrator = useCanResumeAgent(orchestrator, workspace.hostId);
	const orchestratorReply = useOrchestratorReplyState({
		projectId: workspace.id,
		hostId: workspace.hostId,
		orchestrator,
		viewing: orchestratorActive,
	});
	const toggleDisclosure = () => onToggle(workspace.id);

	// Mirrors the session topbar's launcher: attach to the running orchestrator, or
	// spawn one via the daemon and follow it once the workspace refetches.
	// Opening the orchestrator leaves the project's session list as it was:
	// only the row and folder toggle change disclosure.
	const goOrchestrator = (sessionId: string) => {
		onOrchestratorButtonOpen?.(sessionId);
		selection.goSession(workspace.id, sessionId);
	};
	const openOrchestrator = async () => {
		if (v2Bot) {
			openBotView();
			return;
		}
		if (isSpawning || isProjectProvisioning || isProjectRestarting) return;
		if (onOpenOrchestrator) {
			onOpenOrchestrator();
			return;
		}
		if (orchestrator) {
			// Mirrors useProjectOrchestratorAction; both launchers must stay in step.
			if (canResumeOrchestrator && workspace.kind !== "cloud") {
				setIsSpawning(true);
				try {
					// Start the resume, then open the chat while it runs; its
					// composer shows the startup shimmer in the meantime.
					const resume = resumeOrchestrator(orchestrator.id);
					goOrchestrator(orchestrator.id);
					await resume;
					await queryClient.invalidateQueries({ queryKey: workspaceQueryKey });
					return;
				} catch (err) {
					console.error("Failed to resume orchestrator:", err);
					showGlobalToast(
						t("inspector.resumeAgent"),
						err instanceof Error ? err.message : t("shell.couldNotSpawn"),
						"error",
					);
					return;
				} finally {
					setIsSpawning(false);
				}
			}
			goOrchestrator(orchestrator.id);
			return;
		}
		// A guest cannot start an orchestrator in someone else's project.
		if (workspace.shared) return;
		// A cloud project has no local orchestrator-agent config. Spawn the
		// orchestrator as a cloud session in its own sandbox instead.
		if (workspace.kind === "cloud") {
			setIsSpawning(true);
			try {
				const sessionId = await spawnCloudOrchestrator(queryClient, workspace.id);
				await queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
				goOrchestrator(sessionId);
			} catch (err) {
				console.error("Failed to spawn cloud orchestrator:", err);
				void captureRendererException(err, { source: "orchestrator-open", operation: "open_orchestrator", surface: "sidebar" });
			} finally {
				setIsSpawning(false);
			}
			return;
		}
		setIsSpawning(true);
		try {
			// A project that lost its orchestrator agent starts on the ranked
			// default: the daemon fills the empty role as it starts.
			const sessionId = await spawnOrchestrator(workspace.id, "sidebar");
			await queryClient.invalidateQueries({ queryKey: workspaceQueryKey });
			goOrchestrator(sessionId);
		} catch (err) {
			if (apiErrorCode(err) === "AGENT_REQUIRED") {
				useUiStore.getState().openProjectSettings(workspace.id, { section: "agents" });
				return;
			}
			console.error("Failed to spawn orchestrator:", err);
			void captureRendererException(err, { source: "orchestrator-open", operation: "open_orchestrator", surface: "sidebar" });
		} finally {
			setIsSpawning(false);
		}
	};

	const clickOpensOrchestrator = Boolean(v2Bot) ||
		(openOrchestratorOnProjectClick && !isStandalone && !isAgent && (!workspace.shared || Boolean(orchestrator)));
	const collapsedReply = !expanded && (projectActivity === "working" || projectActivity === "unread") ? projectActivity : null;
	const rowOrchestratorReply = clickOpensOrchestrator ? orchestratorReply : null;
	const folderReply = collapsedReply === "unread" || rowOrchestratorReply === "unread"
		? "unread"
		: collapsedReply ?? rowOrchestratorReply;

	// When "Open orchestrator on project click" is on: expanded + already on
	// the orchestrator → collapse; expanded + elsewhere → orchestrator;
	// collapsed → expand + orchestrator.
	// When off: expanded + already on the project board → collapse; expanded +
	// on a session (orchestrator or worker) → board; collapsed → expand + board.
	const onProjectClick = () => {
		if (consumeDragClick(workspace.id)) return;
		if (isStandalone) {
			toggleDisclosure();
			return;
		}
		// A Cloud standalone agent listed here (one shared with the person) has
		// no board: its row opens its one session.
		if (workspace.standaloneAgent) {
			if (!expanded) toggleDisclosure();
			const agentSession = workerSessions(workspace.sessions)[0];
			if (agentSession) selection.goSession(workspace.id, agentSession.id);
			return;
		}
		if (clickOpensOrchestrator) {
			if (!expanded) {
				toggleDisclosure();
				void openOrchestrator();
			} else if (orchestratorActive) {
				toggleDisclosure();
			} else {
				void openOrchestrator();
			}
			return;
		}
		if (!expanded) {
			toggleDisclosure();
			selection.goProject(workspace.id);
		} else if (dashboardActive) {
			toggleDisclosure();
		} else {
			selection.goProject(workspace.id);
		}
	};

	const removeProject = () => setConfirmOpen(true);
	const isCloudProject = !workspace.hostId && workspace.kind === CLOUD_PROJECT_KIND;
	// A project another organization shared as a whole can be left; sessions
	// shared on their own are left one at a time from their own menus.
	const leaveSupported = useLeaveShareSupported();
	const leaveOrgId = workspace.shared?.wholeProject && leaveSupported ? workspace.cloudOrgId : undefined;
	const copyToClipboard = useCopyToClipboard();
	// Pins are a local list preference; remote host rows and the Scratchpad
	// have their own sections and are not pinnable.
	const canPin = !isStandalone && !workspace.hostId;
	const isPinned = useSidebarOrderStore((state) => canPin && state.pinnedProjectIds.includes(workspace.id));
	const setProjectPinned = useSidebarOrderStore((state) => state.setProjectPinned);
	const openPullRequestCount = new Set(
		workspace.sessions.flatMap((session) => openPRs(session).map((pr) => pr.url)),
	).size;
	// The shell's archive modal opens over the current page, scoped to this
	// project; nothing navigates. A store action, so the row takes no new prop.
	// Closing it returns focus to the ⋮ trigger or the right-clicked row.
	const openArchive = () => useUiStore.getState().openArchive({
		projectId: workspace.id,
		hostId: workspace.hostId,
		returnFocus: menuFocusReturnTarget(),
	});
	// The ⋮ button and right-click show these same rows. Built only while a menu
	// is open, so the archive count costs a closed row nothing.
	const buildMenuEntries = (): MenuEntry[] => {
		// The project's archived sessions: every project row has the entry, the
		// Scratchpad's is its own section's row. A noun, not "Archive", so it never
		// reads as archiving the project. Hidden while empty, as the board's button
		// and the Cmd+K command are.
		const archivedCount = isStandalone ? 0 : workerSessions(workspace.sessions).filter(isArchivedSession).length;
		return [
			// A new task in someone else's agent is a dead end: it takes no session but its own.
			...(!isAgent && !workspace.shared
				? [{
					kind: "item" as const,
					id: "new-task",
					icon: <Plus aria-hidden="true" />,
					label: t("shell.newTask"),
					disabled: isProjectRestarting,
					onSelect: () => requestNewTask(workspace.id, workspace.hostId),
					accelerator: "n",
				}]
				: []),
			...(!isStandalone && !isAgent && (!workspace.shared || orchestrator)
				? [{
					kind: "item" as const,
					id: "orchestrator",
					icon: <OrchestratorIcon aria-hidden="true" />,
					label: orchestrator ? t("shell.openOrchestrator") : t("shell.spawnOrchestratorLower"),
					disabled: isSpawning || isProjectProvisioning || isProjectRestarting,
					onSelect: () => void openOrchestrator(),
					accelerator: "o",
				}]
				: []),
			...(!isStandalone && !isAgent
				? [{
					kind: "item" as const,
					id: "board",
					icon: <LayoutGrid aria-hidden="true" />,
					label: t("shell.openDashboard"),
					onSelect: () => selection.goProject(workspace.id),
					accelerator: "d",
				}]
				: []),
			...(archivedCount > 0
				? [{
					kind: "item" as const,
					id: "archive",
					icon: <Archive aria-hidden="true" />,
					label: t("shell.archivedSessions"),
					count: archivedCount,
					ariaLabel: t("shell.archivedSessionsAria", { count: archivedCount }),
					onSelect: openArchive,
				}]
				: []),
			{ kind: "separator", id: "path-sep" },
			// A remote host's path names a folder on that machine, not this one.
			...(workspace.path && !workspace.hostId
				? [{
					kind: "item" as const,
					id: "copy-path",
					icon: <Copy aria-hidden="true" />,
					label: t("editor.copyPath"),
					onSelect: () => copyToClipboard(workspace.path),
					accelerator: "c",
				}]
				: []),
			{ kind: "separator", id: "project-sep" },
			...(canPin
				? [{
					kind: "item" as const,
					id: "pin",
					icon: isPinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />,
					label: isPinned ? t("shell.unpinProject") : t("shell.pinProject"),
					onSelect: () => setProjectPinned(workspace.id, !isPinned),
					accelerator: "p",
				}]
				: []),
			...(!isStandalone && !isAgent
				? [
					{
						kind: "item" as const,
						id: "settings",
						icon: <Settings aria-hidden="true" />,
						label: v2Bot ? t("shell.orchestratorSettings") : t("shell.projectSettings"),
						onSelect: () => selection.goSettings(workspace.id, workspace.cloudOrgId),
						accelerator: "s",
					},
					// A project shared from another organization is its organization's to delete.
					...(workspace.shared ? [] : [{
						kind: "item" as const,
						id: "remove",
						icon: <Trash2 aria-hidden="true" />,
						// A Cloud project is deleted for good; a local one only leaves the sidebar.
						label: isCloudProject ? t("shell.deleteCloudProjectTitle") : v2Bot ? t("shell.removeOrchestratorTitle") : t("shell.removeProjectTitle"),
						destructive: true,
						onSelect: removeProject,
					}]),
				]
				: []),
			// Like removing a project, leaving one takes no menu letter.
			...(leaveOrgId
				? [{
					kind: "item" as const,
					id: "leave",
					icon: <LogOut aria-hidden="true" />,
					label: t("share.leaveProject"),
					destructive: true,
					onSelect: () => useUiStore.getState().openLeaveShare({
						kind: "project", orgId: leaveOrgId, projectId: workspace.id, name: workspace.name,
					}),
				}]
				: []),
		];
	};

	// Removal is optimistic: the row, its sessions and its pin leave at once,
	// and the shell reports the outcome with a toast.
	const handleConfirmRemove = () => {
		setConfirmOpen(false);
		onRemoveProject(workspace.id, workspace.kind === CLOUD_PROJECT_KIND);
	};

	const showPinAction = isPinned;
	const showNewAgentAction = isStandalone;
	// A guest may open a shared orchestrator but never start one, and the
	// project's own actions belong to its organization.
	const showOrchestratorAction = !isStandalone && !isAgent && (!workspace.shared || Boolean(orchestrator));
	// A shared project shows its ⋯ menu (the same rows as its right-click
	// menu) only when it can be left.
	const showMenuAction = (!workspace.shared || Boolean(leaveOrgId)) && !isStandalone;
	// The Detailed Sessions density keeps a project's orchestrator and ⋯ menu
	// shown at rest; Compact keeps them for hover.
	const detailedDensity = useSidebarViewStore((state) => state.density === "detailed");
	const projectActionsVisible = detailedDensity && (showOrchestratorAction || showMenuAction);


	return (
		<ContextMenu>
			<ContextMenuTrigger asChild>
				<li
					className={cn(
						"group/menu-item relative group-data-[collapsible=icon]:mb-0",
						// An open group ends with room below it, so the next project's
						// label reads as the start of a new group, not one more row.
						expanded && sessions.length > 0 && "pb-2 group-data-[collapsible=icon]:pb-0",
						projectIsDragging && "opacity-50",
					)}
					data-dragging={projectIsDragging ? "true" : undefined}
					data-project-drop-target=""
					data-project-id={workspace.id}
					data-remote-project-row={workspace.hostId ? "" : undefined}
					data-host-id={workspace.hostId}
					data-sidebar="menu-item"
					data-slot="sidebar-menu-item"
					onDragOver={(event) => onProjectDragOver(event, workspace.id)}
					onDrop={onProjectDrop}
				>
					<div
						ref={projectHeaderRef}
						className={cn(
							"group/project-row relative",
							activeProjectMatches && "sticky top-0 z-20 bg-sidebar group-data-[collapsible=icon]:static",
						)}
						data-project-drag-row=""
						data-project-id={workspace.id}
						draggable={!workspace.hostId}
						onDragStart={(event) => onProjectDragStart(event, workspace.id)}
						onDragEnd={onProjectDragEnd}
					>
						<div className={cn("relative", projectIsDragging && "cursor-grabbing")}>
								<SidebarMenuButton
									data-telemetry-id="sidebar.project_row"
									aria-label={isStandalone
										? hostLabel ? t("shell.toggleProject", { name: nameWithHost }) : undefined
										: clickOpensOrchestrator
											? orchestratorReplyLabel(
												orchestrator
													? t("shell.openProjectOrchestrator", { name: nameWithHost })
													: t("shell.spawnProjectOrchestrator", { name: nameWithHost }),
												orchestratorReply,
												t,
											)
											: hostLabel ? t("shell.openProjectDashboard", { name: nameWithHost }) : undefined}
									aria-current={(clickOpensOrchestrator ? orchestratorActive : dashboardActive) ? "page" : undefined}
									aria-expanded={expanded}
									isActive={projectActive}
									tooltip={nameWithHost}
									onClick={onProjectClick}
									data-project-rail-button=""
									className={cn(
										NAV_ROW_HIGHLIGHT_HOST_CLASS,
										// A small group label over its sessions, not a row of its own: no
										// hover fill, just the text brightening. (! because the menu
										// button's own text-sm and hover colour outrank these.)
										// Sized to its name, so the count and chevron follow the name.
										// The collapsed icon rail's project button; expanded, the
										// shared group header below is the row.
										"hidden! group-data-[collapsible=icon]:flex!",
										"transition-none",
										projectIsDragging && "!cursor-grabbing",
										projectDragInProgress && "hover:text-sidebar-foreground active:text-sidebar-foreground",
										"group-data-[collapsible=icon]:size-control-board! group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:rounded-lg group-data-[collapsible=icon]:p-0! group-data-[collapsible=icon]:font-semibold",
									)}
								>
									{/* The pill only in the icon rail; expanded, the label has no fill. */}
									<span className="hidden group-data-[collapsible=icon]:contents">
										<NavRowHighlight active={projectActive} disabled={projectIsDragging} />
									</span>
									{/* Expanded sidebar: visual folder/chevron icon (decorative — toggle button is a sibling).
		    size-icon-sm matches the Projects section row; an 18px centered box was
		    optically indenting these icons relative to the header. */}
									<span
										aria-hidden="true"
										className="relative z-[1] hidden size-icon-sm shrink-0 translate-y-px items-center justify-center"
										data-expanded={expanded ? "" : undefined}
										data-project-folder-visual=""
									>
										{/* 1.2 — contextual icon swap on hover, instant (scale and opacity snap).
										    Hover paint lives in styles.css (fine pointer only). */}
										<span
											className="relative inline-flex size-icon-sm items-center justify-center"
											data-project-folder-icon=""
										>
											{!expanded && projectActivity === "input" ? (
												<SessionMarkerIcon data-project-marker="input" marker="input" />
											) : v2Bot
												? <BotMascot color={v2Bot.color} baton={false} size="xs" className="size-icon-sm" />
												: <ProjectIcon avatarUrl={avatarUrl} expanded={expanded} name={workspace.name} seed={workspace.path || workspace.id} />}
											{!(!expanded && projectActivity === "input") && folderReply ? (
												<ReplyBadge
													data-project-marker={collapsedReply ?? undefined}
													data-orchestrator-reply={rowOrchestratorReply ?? undefined}
													reply={folderReply}
													surface="sidebar"
												/>
											) : null}
										</span>
										<span
											className={cn(
												"absolute inline-flex size-icon-sm scale-[0.8] items-center justify-center opacity-0",
												// It turns with the list, which opens and closes at once: no transition.
												expanded && "rotate-90",
											)}
											data-project-chevron-icon=""
										>
											<ChevronRight />
										</span>
									</span>
									{/* Collapsed icon rail: the project icon, with an amber badge when a
									    session waits on the user. The session list is hidden here, so the badge
									    shows whether or not the project is expanded. */}
									<span
										aria-hidden="true"
										className="relative z-[1] hidden size-8 items-center justify-center group-data-[collapsible=icon]:inline-flex"
									>
										{v2Bot
											? <BotMascot color={v2Bot.color} baton={false} size="sm" />
											: <ProjectIcon avatarUrl={avatarUrl} className="size-5" expanded={expanded} name={workspace.name} seed={workspace.path || workspace.id} />}
										{projectNeedsInput ? (
											<span
												className="absolute right-0.5 top-0.5 size-2 rounded-full bg-status-in-review ring-2 ring-sidebar"
												data-project-marker="input"
											/>
										) : null}
									</span>
									<span
										className="sidebar-expanded-chrome relative z-[1] min-w-0 truncate group-data-[collapsible=icon]:hidden"
										data-project-label=""
									>
										{displayName}
									</span>
									{workspace.shared ? <SharedProjectMark share={workspace.shared} /> : null}
									{/* The host badge shrinks and truncates in narrow sidebars so it never
									    runs under the row actions; half the row stays for the name. */}
									{hostLabel && (
										<Badge
											variant="outline"
											className="sidebar-expanded-chrome relative z-[1] h-4 min-w-0 max-w-1/2 shrink justify-start px-1.5 text-caption group-data-[collapsible=icon]:hidden"
										>
											<span className="truncate">{hostLabel}</span>
										</Badge>
									)}
									{workspace.kind === "cloud" && (
										<CloudMark className="sidebar-expanded-chrome relative z-[1] translate-y-px group-data-[collapsible=icon]:hidden" />
									)}
								</SidebarMenuButton>
								<SidebarGroupHeader
									// Detailed keeps the actions shown, so the name always stops short of them;
									// otherwise the room is reserved only while they show.
									/* oxlint-disable shadcn/no-restyle -- Pressable is unstyled (ui/pressable is in ignoreImports), but @shadcn/lint's className forwarding still treats it as a styled primitive */
									actionsReserveClassName={projectActionsVisible
										? isPinned ? "pr-sidebar-project-header-actions-pinned" : "pr-sidebar-project-header-actions"
										: isPinned
										? "group-hover/group-header:pr-sidebar-project-header-actions-pinned group-focus-within/group-header:pr-sidebar-project-header-actions-pinned [[data-group-row]:has([data-state=open])>&]:pr-sidebar-project-header-actions-pinned"
										: "group-hover/group-header:pr-sidebar-project-header-actions group-focus-within/group-header:pr-sidebar-project-header-actions [[data-group-row]:has([data-state=open])>&]:pr-sidebar-project-header-actions"}
									/* oxlint-enable shadcn/no-restyle */
									active={projectActive}
									actionsDisabled={projectDragInProgress}
									actionsVisible={projectActionsVisible}
									buttonClassName={projectIsDragging ? "!cursor-grabbing" : undefined}
									className="sidebar-expanded-chrome group-data-[collapsible=icon]:hidden"
									count={sessions.length}
									data-project-label-row=""
									expanded={expanded}
									// The group names the project once, so its rows show only their branch.
									icon={v2Bot
										? <BotMascot color={v2Bot.color} baton={false} size="xs" className="shrink-0" />
										: <ProjectIcon avatarUrl={avatarUrl} className="size-4 shrink-0" expanded={false} name={workspace.name} seed={workspace.path || workspace.id} />}
									label={displayName}
									marks={
										<>
											{workspace.shared ? <SharedProjectMark share={workspace.shared} /> : null}
											{/* The host badge shrinks and truncates in narrow sidebars. */}
											{hostLabel && (
												<Badge variant="outline" className="h-4 min-w-0 max-w-1/2 shrink justify-start px-1.5 text-caption">
													<span className="truncate">{hostLabel}</span>
												</Badge>
											)}
											{workspace.kind === "cloud" && <CloudMark className="translate-y-px" />}
										</>
									}
									onToggle={workspace.standaloneAgent ? onProjectClick : () => {
										if (consumeDragClick(workspace.id)) return;
										toggleDisclosure();
									}}
									telemetryId="sidebar.project_row"
									toggleLabel={t("shell.toggleProject", { name: nameWithHost })}
								>
							{/* Per-project actions: orchestrator and kebab menu. Outside the row's
		navigation surface so their own presses stay independent. */}
{showPinAction ? (
									<Tooltip>
										<TooltipTrigger asChild>
											<Button
												size="icon-xs"
												variant="quiet"
												data-telemetry-id="sidebar.project_unpin"
												aria-label={t("shell.unpinProject")}
												className={HOVER_ACTION_CLASS}
												data-project-pinned=""
												onClick={() => setProjectPinned(workspace.id, false)}
												type="button"
											>
												<Pin aria-hidden="true" />
											</Button>
										</TooltipTrigger>
										<TooltipContent>{t("shell.unpinProject")}</TooltipContent>
									</Tooltip>
								) : null}
								{showNewAgentAction ? (
									<Tooltip>
										<TooltipTrigger asChild>
											<span className="inline-flex">
												<Button
													size="icon-xs"
													variant="quiet"
													data-telemetry-id="sidebar.project_new_session"
													aria-label={t("shell.openNewAgent")}
													className={ROW_ACTION_BUTTON_CLASS}
													disabled={isProjectRestarting}
													onClick={() => requestNewTask(workspace.id, workspace.hostId)}
													type="button"
												>
													<Plus aria-hidden="true" />
												</Button>
											</span>
										</TooltipTrigger>
										<TooltipContent>{t("shell.openNewAgent")}</TooltipContent>
									</Tooltip>
								) : null}
								{/* A guest may open a shared orchestrator but never start one, and the
								    project's own actions belong to its organization. */}
								{showOrchestratorAction ? (
									<>
										<Tooltip>
											<TooltipTrigger asChild>
												<span className="inline-flex">
													<Button
														size="icon-xs"
														variant="quiet"
														data-telemetry-id="sidebar.project_orchestrator"
														aria-current={orchestratorActive ? "page" : undefined}
														aria-label={orchestratorReplyLabel(
															orchestrator
																? t("shell.openProjectOrchestrator", {
																name: nameWithHost,
																	})
																: t("shell.spawnProjectOrchestrator", {
																name: nameWithHost,
																	}),
															orchestratorReply,
															t,
														)}
															className={cn(HOVER_ACTION_CLASS, orchestratorActive && "text-foreground")}
															disabled={isSpawning || isProjectProvisioning || isProjectRestarting}
														onClick={() => void openOrchestrator()}
														type="button"
													>
														<OrchestratorReplyIcon
															reply={orchestratorReply}
															strokeWidth={orchestratorActive ? 2.5 : 2}
															surface="sidebar"
														/>
													</Button>
												</span>
											</TooltipTrigger>
												<TooltipContent>
													{isProjectProvisioning || isProjectRestarting
														? t("shell.restarting")
														: isSpawning
														? t("shell.spawning")
														: orchestrator
															? orchestratorReplyLabel(t("shell.orchestrator"), orchestratorReply, t)
															: t("shell.spawnOrchestratorLower")}
											</TooltipContent>
										</Tooltip>
									</>
								) : null}
								{showMenuAction ? (
									<>
										<DropdownMenu>
											<DropdownMenuTrigger asChild>
												<Button
													size="icon-xs"
													variant="quiet"
													data-telemetry-id="sidebar.project_menu"
													aria-label={t(v2Bot ? "shell.orchestratorActions" : "shell.projectActions", {
																name: nameWithHost,
													})}
													className={HOVER_ACTION_CLASS}
													type="button"
												>
													<MoreVertical aria-hidden="true" />
												</Button>
											</DropdownMenuTrigger>
											<DropdownMenuContent side="right" align="start" className="min-w-44">
												<MenuKitContext.Provider value={dropdownMenuKit}>
													<LazyMenuEntries build={buildMenuEntries} />
												</MenuKitContext.Provider>
											</DropdownMenuContent>
										</DropdownMenu>
									</>
								) : null}
								</SidebarGroupHeader>
						</div>
						{/* end outer relative */}
					</div>
					{/* project-sidebar__sessions: indented under the project parent. Under
					    Interface v2 it is a tree: a muted spine drops from the project icon
					    and branches into each row (see .sidebar-tree in styles.css). The
					    list opens, closes and gains its first session at full height in one
					    frame, so the projects below never slide. */}
					{expanded && sessions.length > 0 && (
						<div
							ref={projectSessionsRef}
							className={cn(tree && "sidebar-tree", "sidebar-expanded-chrome overflow-hidden")}
							data-tree-more={tree && hiddenSessionCount > 0 ? "" : undefined}
						>
							<SessionReorderList
								dndId={sessionDndId(projectKey)}
								testId={`session-list-${projectKey}`}
								className={cn(
									"mx-0 translate-x-0 gap-px border-l-0 px-0 pt-1",
									"ml-0",
									hiddenSessionCount > 0 ? "pb-px" : "pb-1",
								)}
								sessions={listedSessions}
								sessionIds={listedSessionIds}
								activeSessionId={selection.activeSessionId}
								indented={false}
								plain={projectDragInProgress}
								tree={tree}
								onReorder={commitSessionOrder}
								onKilled={handleSessionKilled}
								onOpen={openSession}
							/>
							{hiddenSessionCount > 0 ? (
								// Its label starts on the status-dot column; in the tree it is the
								// last leaf, so the rail's elbow ends on it.
								<div className={tree ? "sidebar-tree-item" : undefined} data-tree-more={tree ? "" : undefined}>
									<ShowMoreRow
										// oxlint-disable-next-line shadcn/no-restyle -- Pressable is unstyled (ui/pressable is in ignoreImports), but @shadcn/lint's className forwarding still treats it as a styled primitive
										className={tree ? cn("px-2", TREE_ROW_HIT_CLASS) : undefined}
										expanded={showAllSessions}
										label={
											showAllSessions
												? t("shell.showLessAgents")
												: t("shell.showMoreAgents", { count: hiddenSessionCount })
										}
										onClick={toggleShowAllSessions}
									/>
								</div>
							) : null}
						</div>
					)}
					<ConfirmDialog
						open={confirmOpen}
						onOpenChange={setConfirmOpen}
						title={isCloudProject ? t("shell.deleteCloudProjectTitle") : v2Bot ? t("shell.removeOrchestratorTitle") : t("shell.removeProjectTitle")}
						description={
							<>
								<p className="text-sm font-medium text-foreground">
									{isCloudProject
										? t("shell.deleteCloudProjectLead", { name: workspace.name })
										: t("shell.removeProjectLead", { name: workspace.name })}
								</p>
								{/* The lead already says a Cloud project is deleted for good. */}
								{isCloudProject ? null : <p className="mt-1 text-xs text-muted-foreground">{t("shell.removeProjectBody")}</p>}
								{openPullRequestCount > 0 ? (
									<p className="mt-2 text-xs font-medium text-error">
										{t(v2Bot ? "shell.removeOrchestratorOpenPrWarning" : "shell.removeProjectOpenPrWarning", { count: openPullRequestCount })}
									</p>
								) : null}
							</>
						}
						confirmLabel={isCloudProject ? t("shell.deleteCloudProjectConfirm") : t("shell.remove")}
						destructive
						onConfirm={handleConfirmRemove}
					/>
				</li>
			</ContextMenuTrigger>
			<ContextMenuContent className="w-48">
				<LazyMenuEntries build={buildMenuEntries} />
			</ContextMenuContent>
		</ContextMenu>
	);
}, projectItemPropsEqual);

/** Whether the Scratchpad section lists the session: a worker that is not archived. */
function scratchpadListsSession(session: WorkspaceSession): boolean {
	return !isOrchestratorSession(session) && !isBotSession(session) && session.isTerminated !== true;
}

/** Whether the session is in the Scratchpad's archive (the /sessions page). */
function scratchpadArchivesSession(session: WorkspaceSession): boolean {
	return !isOrchestratorSession(session) && !isBotSession(session) && isArchivedSession(session);
}

/** The Scratchpad section's own fields, for when it holds Cloud standalone agents alone. */
function scratchpadSummary(name: string): Pick<WorkspaceSummary, "id" | "name" | "kind" | "path"> {
	return { id: STANDALONE_WORKSPACE_ID, name, kind: STANDALONE_PROJECT_KIND, path: "" };
}

/**
 * The Orchestrators list's only row while it is empty: a plain row with a plus
 * where an orchestrator's avatar sits, so its label lines up with the names
 * that follow. The project it starts for is in the tooltip and the
 * accessible name, and on the second line when Detailed.
 */
function OrchestratorStarterRow({
	project,
	detailed,
	onCreate,
}: {
	project: WorkspaceSummary;
	detailed: boolean;
	onCreate: () => void;
}) {
	const { t } = useTranslation();
	const label = t("shell.newOrchestratorFor", { name: project.name });
	return (
		<div className={cn("group/orch-starter relative flex items-center", detailed ? "h-12" : "h-8")} data-orchestrator-starter={project.id}>
			<Tooltip>
				<TooltipTrigger asChild>
					<Pressable
						aria-label={label}
						className={cn(
							NAV_ROW_HIGHLIGHT_HOST_CLASS,
							"flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-lg pr-2 text-left text-sm text-muted-foreground outline-hidden hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring",
							// Detailed: the 28px avatar sits 10px in on every side of its 48px row.
							detailed ? "pl-2.5" : "pl-1.5",
						)}
						data-telemetry-id="sidebar.orchestrator_starter"
						onClick={onCreate}
						type="button"
					>
						<NavRowHighlight active={false} />
						{/* A plain plus in the avatar's slot. */}
						<span aria-hidden="true" className={cn("relative z-[1] grid shrink-0 place-items-center", detailed ? "size-7" : "size-5.5")}>
							<Plus className="size-icon-md" />
						</span>
						<span className="relative z-[1] flex min-w-0 flex-1 flex-col">
							<span className="truncate">{t("shell.newOrchestrator")}</span>
							{detailed ? <span className="truncate text-caption text-passive">{project.name}</span> : null}
						</span>
					</Pressable>
				</TooltipTrigger>
				<TooltipContent side="right">{label}</TooltipContent>
			</Tooltip>
		</div>
	);
}

/**
 * The Orchestrators list at the top of the sidebar: the project orchestrators
 * the person is working with, so a few of many projects stay one click away.
 * It starts with the recently used ones; "+" picks a project, which opens its
 * orchestrator (starting one when it has none) and adds it here. Removing a row
 * only takes it off the list. The list is kept in this app only.
 */
function OrchestratorsSection({
	projects,
	avatars,
	activeProjectId,
	activeSessionId,
}: {
	projects: readonly WorkspaceSummary[];
	avatars: ReadonlyMap<string, string>;
	/** The project in the route, the one the shell is about to record as the last project. */
	activeProjectId?: string;
	activeSessionId?: string;
}) {
	const { t } = useTranslation();
	const savedProjectIds = useSidebarViewStore((state) => state.orchestratorProjectIds);
	const projectIds = useMemo(() => savedProjectIds ?? recentOrchestratorProjectIds(projects), [savedProjectIds, projects]);
	const addOrchestrator = useSidebarViewStore((state) => state.addOrchestrator);
	const removeOrchestrator = useSidebarViewStore((state) => state.removeOrchestrator);
	const density = useSidebarViewStore((state) => state.orchestratorDensity);
	const sort = useSidebarViewStore((state) => state.orchestratorSort);
	const setDensity = useSidebarViewStore((state) => state.setOrchestratorDensity);
	const setSort = useSidebarViewStore((state) => state.setOrchestratorSort);
	const [openOnMount, setOpenOnMount] = useState<string | null>(null);
	// In Orchestrator V2 every project is its orchestrator, so the list is all
	// of them from the start; nothing needs adding before it shows.
	const v2 = useOrchestratorMode() === "v2";
	const byId = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects]);
	const listed = useMemo(() => {
		const added = v2
			? projects.filter(isProjectBotWorkspace)
			: projectIds.flatMap((id) => {
				const project = byId.get(id);
				return project ? [project] : [];
			});
		if (sort === "name") return [...added].sort((a, b) => a.name.localeCompare(b.name));
		// Newest message first; one that was never started keeps its place at the end.
		const lastMessage = (project: WorkspaceSummary) => {
			const orchestrator = newestActiveOrchestrator(project.sessions);
			return parsedTime(orchestrator?.lastInteractionAt ?? orchestrator?.lastUserMessageAt);
		};
		return [...added].sort((a, b) => lastMessage(b) - lastMessage(a));
	}, [byId, projectIds, projects, sort, v2]);
	const densityLabel: Record<SidebarDensity, string> = {
		compact: t("shell.densityCompact"),
		detailed: t("shell.densityDetailed"),
	};
	const sortLabel: Record<SidebarOrchestratorSort, string> = {
		recent: t("shell.sortRecent"),
		name: t("shell.sortName"),
	};
	// A shared project's orchestrator belongs to someone else.
	const requestCreateProject = useUiStore((state) => state.requestCreateProject);
	const addable = projects.filter((project) => !projectIds.includes(project.id) && !project.shared);
	// With no orchestrators listed, offer one for the project in front of the
	// person: the open session's, else the one whose page is open (read from the
	// route, not storage, which the shell writes only after this render), else
	// the last one they were in, else the first.
	const starter =
		v2 || listed.length > 0
			? undefined
			: (addable.find((project) => activeSessionId && project.sessions.some((session) => session.id === activeSessionId)) ??
				addable.find((project) => project.id === activeProjectId) ??
				addable.find((project) => project.id === lastProjectId(addable)) ??
				addable[0]);

	return (
		<div className="mb-2 flex shrink-0 flex-col" data-orchestrators-section="">
			<SidebarSectionHeader label={t("shell.orchestrators")}>
				{/* V2: the + makes a new orchestrator (the sidebar's New orchestrator
				    flow answers the request); there is no project to pick or make. */}
				{v2 ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<Button aria-label={t("projectBots.create.title")} className={SECTION_HEADER_BUTTON_CLASS} data-ao-target="add-project" onClick={() => requestCreateProject()} size="none" type="button" variant="quiet">
								<Plus aria-hidden="true" />
							</Button>
						</TooltipTrigger>
						<TooltipContent>{t("projectBots.create.title")}</TooltipContent>
					</Tooltip>
				) : (
				/* New project leads; projects without a listed orchestrator follow.
				   Its + is the onboarding highlight's add-project target. */
				<DropdownMenu>
					<Tooltip>
						<TooltipTrigger asChild>
							<DropdownMenuTrigger asChild>
								<Button aria-label={t("shell.addOrchestrator")} className={SECTION_HEADER_BUTTON_CLASS} data-ao-target="add-project" size="none" type="button" variant="quiet">
									<Plus aria-hidden="true" />
								</Button>
							</DropdownMenuTrigger>
						</TooltipTrigger>
						<TooltipContent>{t("shell.addOrchestrator")}</TooltipContent>
					</Tooltip>
					{/* Keeps its icons: the avatars name each project, and New project's
					    folder lines up with them. */}
					<DropdownMenuContent align="end" className="menu-keeps-icons max-h-96 min-w-56 overflow-y-auto" data-add-orchestrator-menu="">
						<DropdownMenuItem data-testid="add-orchestrator-new-project" onSelect={() => requestCreateProject()}>
							<FolderPlus aria-hidden="true" className="size-icon-md" />
							<span className="min-w-0 flex-1 truncate">{t("shell.newProject")}</span>
						</DropdownMenuItem>
						{addable.length > 0 ? <DropdownMenuSeparator /> : null}
						{addable.map((project) => (
							<DropdownMenuItem
								key={project.id}
								onSelect={() => {
									addOrchestrator(project.id, projectIds);
									setOpenOnMount(project.id);
								}}
							>
								<ProjectIcon
									avatarUrl={avatars.get(projectAvatarKey(project))}
									className="size-icon-md"
									expanded={false}
									name={project.name}
									seed={project.path || project.id}
								/>
								<span className="min-w-0 flex-1 truncate">{project.name}</span>
							</DropdownMenuItem>
						))}
					</DropdownMenuContent>
				</DropdownMenu>
				)}
				{/* How the orchestrator rows look and the order they sit in. */}
				<DropdownMenu>
					<Tooltip>
						<TooltipTrigger asChild>
							<DropdownMenuTrigger asChild>
								<Button aria-label={t("shell.orchestratorsOptions")} className={SECTION_HEADER_BUTTON_CLASS} size="none" type="button" variant="quiet">
									<MoreHorizontal aria-hidden="true" />
								</Button>
							</DropdownMenuTrigger>
						</TooltipTrigger>
						<TooltipContent>{t("shell.orchestratorsOptions")}</TooltipContent>
					</Tooltip>
					<DropdownMenuContent align="start" side="right" className="min-w-56" data-orchestrators-menu="">
						<DropdownMenuSegmentedRow data-orchestrators-density="" label={t("shell.density")} onValueChange={(value) => setDensity(value as SidebarDensity)} value={density}>
							{(["compact", "detailed"] as const).map((value) => (
								<DropdownMenuSegment key={value} onSelect={keepMenuOpen} value={value}>
									{densityLabel[value]}
								</DropdownMenuSegment>
							))}
						</DropdownMenuSegmentedRow>
						<DropdownMenuSegmentedRow data-orchestrators-sort="" label={t("shell.sortBy")} onValueChange={(value) => setSort(value as SidebarOrchestratorSort)} value={sort}>
							{(["recent", "name"] as const).map((value) => (
								<DropdownMenuSegment key={value} onSelect={keepMenuOpen} value={value}>
									{sortLabel[value]}
								</DropdownMenuSegment>
							))}
						</DropdownMenuSegmentedRow>
					</DropdownMenuContent>
				</DropdownMenu>
			</SidebarSectionHeader>
			{/* The same space between rows as the session lists: 2px compact, 6px detailed. */}
			<div className={cn("flex flex-col", density === "detailed" ? "gap-1.5" : "gap-0.5")}>
				{starter ? (
					<OrchestratorStarterRow
						detailed={density === "detailed"}
						onCreate={() => {
							addOrchestrator(starter.id, projectIds);
							setOpenOnMount(starter.id);
						}}
						project={starter}
					/>
				) : null}
				{listed.map((project) => (
					<OrchestratorListRow
						activeSessionId={activeSessionId}
						avatarUrl={avatars.get(projectAvatarKey(project))}
						detailed={density === "detailed"}
						key={project.id}
						onOpened={() => setOpenOnMount((current) => (current === project.id ? null : current))}
						onRemove={() => removeOrchestrator(project.id, projectIds)}
						openOnMount={openOnMount === project.id}
						project={project}
					/>
				))}
			</div>
		</div>
	);
}

/**
 * A group's label row in the Sessions list (a project, or Projectless): the
 * whole row is one button that opens or shuts the group, the name in muted
 * type with its session count and a chevron after it on hover, and the
 * group's own actions at the right end, also on hover.
 */
function SidebarGroupHeader({
	label,
	count,
	expanded,
	onToggle,
	toggleLabel,
	telemetryId,
	active = false,
	icon,
	marks,
	children,
	actionsReserveClassName = "pr-1",
	actionsDisabled = false,
	actionsVisible = false,
	buttonClassName,
	className,
	...rest
}: {
	label: string;
	count: number;
	expanded: boolean;
	onToggle: () => void;
	toggleLabel?: string;
	telemetryId: string;
	active?: boolean;
	/** What the group is, before its name: a project's avatar. */
	icon?: ReactNode;
	/** Small marks after the name (shared, host, cloud). */
	marks?: ReactNode;
	/** The group's actions, at the row's right end. */
	children?: ReactNode;
	/** Room the name stops short of while the actions show (hover, focus, open menu). */
	actionsReserveClassName?: string;
	actionsDisabled?: boolean;
	/** Keep the actions shown at rest, not only on hover, focus or an open menu. */
	actionsVisible?: boolean;
	buttonClassName?: string;
	className?: string;
} & Omit<React.HTMLAttributes<HTMLDivElement>, "children">) {
	return (
		<div className={cn("group/group-header relative flex w-full min-w-0 items-center", className)} data-group-row="" {...rest}>
			<Pressable
				aria-expanded={expanded}
				aria-label={toggleLabel}
				className={cn(
					"flex h-7 w-full min-w-0 items-center gap-2 rounded-lg pl-1.5 text-left text-control outline-hidden focus-visible:ring-2 focus-visible:ring-sidebar-ring",
					active ? "text-foreground" : "text-muted-foreground group-hover/group-header:text-foreground",
					"pr-1",
					children ? actionsReserveClassName : undefined,
					buttonClassName,
				)}
				data-group-header=""
				data-telemetry-id={telemetryId}
				onClick={onToggle}
				type="button"
			>
				{icon}
				<span className="min-w-0 truncate" data-group-label="">{label}</span>
				{marks}
				<span className="flex shrink-0 items-center gap-0.5 text-passive opacity-0 group-hover/group-header:opacity-100 group-focus-visible/group-header:opacity-100" data-group-count="">
					{count > 0 ? <span className="tabular-nums">{count}</span> : null}
					<ChevronDown aria-hidden="true" className={cn("size-icon-sm", !expanded && "-rotate-90")} />
				</span>
			</Pressable>
			{children ? (
				<div
					className={cn(
						"z-chrome",
						ROW_ACTIONS_CLASS,
						// Label-sized buttons: 20px, 14px icons.
						"[&_button]:size-5! [&_svg]:size-icon-sm!",
						// Unless kept visible, shown only while the row is hovered, focused or has its menu open.
						!actionsVisible && "opacity-0 group-hover/group-header:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100",
						actionsDisabled && "pointer-events-none",
					)}
					data-project-actions=""
					data-project-actions-visible={actionsVisible ? "" : undefined}
					draggable={false}
					onClick={(event) => event.stopPropagation()}
					onPointerDown={stopOwnPointerDown}
				>
					{children}
				</div>
			) : null}
		</div>
	);
}

/** A section's header: its name at the rows' text inset, with its buttons at the row's right end. */
const SECTION_HEADER_BUTTON_CLASS = `size-6! text-muted-foreground hover:text-foreground ${ROW_ACTION_BUTTON_CLASS}`;

function SidebarSectionHeader({ label, children, ...props }: { label: string; children?: ReactNode } & React.HTMLAttributes<HTMLDivElement>) {
	return (
		<div className="flex h-9 shrink-0 items-center gap-0.5 pl-1.5 pr-1 text-sm font-medium text-foreground" {...props}>
			<span className="min-w-0 flex-1 truncate">{label}</span>
			{children}
		</div>
	);
}

/** The Sessions header: a new session, and the ⋯ menu of folders, grouping, density and the archive. */
function SessionsSectionHeader({
	projects,
	remoteProjects,
	onMarkAllRead,
}: {
	projects: readonly WorkspaceSummary[];
	remoteProjects: readonly { workspace: WorkspaceSummary; hostLabel: string; connected: boolean }[];
	onMarkAllRead: () => void;
}) {
	const { t } = useTranslation();
	const requestNewTask = useUiStore((state) => state.requestNewTask);
	// The list holds every project's sessions, so its archive is the shell's
	// archive modal with no project chosen: every project and the projectless ones.
	const onOpenArchive = (hostId?: string) => useUiStore.getState().openArchive({ hostId, returnFocus: menuFocusReturnTarget() });
	// The list also holds connected computers' sessions; each keeps its own archive.
	const archiveHosts = useMemo(() => {
		const hosts = new Map<string, string>();
		for (const { workspace, hostLabel, connected } of remoteProjects) {
			if (connected && workspace.hostId && !hosts.has(workspace.hostId)) hosts.set(workspace.hostId, hostLabel);
		}
		return [...hosts].map(([hostId, label]) => ({ hostId, label }));
	}, [remoteProjects]);
	// A project shared with this person belongs to its organization, and a Cloud
	// standalone agent is one session, so neither takes a new one.
	const takesNewSession = (project: WorkspaceSummary) => !project.shared && !project.standaloneAgent;
	const requestCreateProject = useUiStore((state) => state.requestCreateProject);
	const createFolder = useSidebarViewStore((state) => state.createFolder);
	return (
		<SidebarSectionHeader data-sessions-header="" label={t("shell.sessions")}>
			{/* A new chat in the project last worked in (Projectless when there is
			    none); the chat page's picker changes it before the first message. */}
			<Tooltip>
				<TooltipTrigger asChild>
					<Button
						aria-label={t("shell.newSession")}
						className={SECTION_HEADER_BUTTON_CLASS}
						data-ao-target="new-session"
						data-telemetry-id="sidebar.new_session"
						onClick={() => requestNewTask(lastProjectId(projects.filter(takesNewSession)) ?? STANDALONE_WORKSPACE_ID)}
						size="none"
						type="button"
						variant="quiet"
					>
						<Plus aria-hidden="true" />
					</Button>
				</TooltipTrigger>
				<TooltipContent>{t("shell.newSession")}</TooltipContent>
			</Tooltip>
			<SessionsViewMenu
				archiveHosts={archiveHosts}
				onMarkAllRead={onMarkAllRead}
				onNewFolder={() => createFolder(t("shell.untitledFolder"))}
				onNewProject={requestCreateProject}
				onOpenArchive={onOpenArchive}
			/>
		</SidebarSectionHeader>
	);
}

/** The blue dot after a row's time while the session has a reply that hasn't been opened. */
function UnreadDot({ session }: { session: WorkspaceSession }) {
	return useSessionUnread(session) ? <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-status-working" data-unread-dot="" /> : null;
}

/** One Orchestrators row: the project's icon and name, opening its orchestrator. */
function OrchestratorListRow({
	project,
	avatarUrl,
	detailed,
	activeSessionId,
	openOnMount,
	onOpened,
	onRemove,
}: {
	project: WorkspaceSummary;
	avatarUrl?: string;
	/** Two lines: what the orchestrator is doing under the project's name. */
	detailed: boolean;
	activeSessionId?: string;
	openOnMount: boolean;
	onOpened: () => void;
	onRemove: () => void;
}) {
	const { t } = useTranslation();
	const orchestrator = newestActiveOrchestrator(project.sessions);
	const action = useProjectOrchestratorAction({
		projectId: project.id,
		project,
		orchestrator,
		source: "sidebar",
		hostId: project.hostId,
	});
	const v2Bot = useProjectOrchestratorBot(project);
	const botViewActive = useProjectBotViewActive(project, Boolean(v2Bot));
	const openBotView = useOpenProjectBotView(project);
	const open = () => v2Bot ? openBotView() : action.openOrchestrator();
	const sessionOpen = Boolean(orchestrator && orchestrator.id === activeSessionId);
	const active = botViewActive || sessionOpen;
	const markRead = useSessionReadStore((state) => state.markRead);
	useEffect(() => {
		if (!sessionOpen || !orchestrator) return;
		const updated = Date.parse(orchestrator.updatedAt);
		if (Number.isFinite(updated)) markRead(sessionReadKey(orchestrator), updated);
	}, [markRead, orchestrator, sessionOpen]);
	const indicator = orchestrator ? getSessionRowIndicator(orchestrator) : null;
	const busy = action.isSpawning || action.isProvisioning || action.isProjectRestarting;
	// Added from "+": open (or start) it once, right away.
	const openRef = useRef(open);
	openRef.current = open;
	useEffect(() => {
		if (!openOnMount) return;
		onOpened();
		openRef.current();
	}, [openOnMount, onOpened]);
	const activity = busy
		? t("shell.activityWorking")
		: !orchestrator
			? t("shell.orchestratorNotStarted")
			: indicator
				? t(indicator === "attention" ? attentionLabelKey(orchestrator.displayStatus) : ACTIVITY_LABEL_KEYS[indicator])
				: t("activity.idle");
	// Hovering previews the orchestrator and its workers, as a session row
	// previews its session; never with the row menu open.
	const [menuOpen, setMenuOpen] = useState(false);
	const preview = useSessionPreviewHover(menuOpen);

	return (
		<HoverCard closeDelay={0} onOpenChange={(open) => !open && preview.hide()} open={preview.open} openDelay={0}>
			<HoverCardTrigger asChild>
				{/* The whole row is the highlight's host, so the pointer on its menu
				    button keeps the row lit like the pointer on the row itself. */}
				<div
					className={cn(
						NAV_ROW_HIGHLIGHT_HOST_CLASS,
						"group/orch-row flex items-center rounded-lg",
						detailed ? "h-12" : "h-8",
						active ? "text-foreground" : "text-muted-foreground",
					)}
					data-orchestrator-density={detailed ? "detailed" : "compact"}
					data-orchestrator-row={project.id}
					data-preview-open={preview.open ? "" : undefined}
					ref={preview.rowRef}
					{...preview.triggerProps}
				>
					<NavRowHighlight active={active} />
					<Pressable
						aria-current={active ? "page" : undefined}
						aria-label={`${orchestrator ? t("shell.openOrchestrator") : t("shell.spawnOrchestratorLower")} · ${v2Bot?.name ?? project.name}`}
						// Detailed: the 28px avatar sits 10px in on every side of its 48px row.
						className={cn(
							"relative z-[1] flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-lg pr-10 text-left text-sm outline-hidden focus-visible:ring-2 focus-visible:ring-sidebar-ring",
							detailed ? "pl-2.5" : "pl-1.5",
						)}
						data-orchestrator-open=""
						data-telemetry-id="sidebar.orchestrator_row"
						onClick={() => {
							preview.hide();
							open();
						}}
						type="button"
					>
						{v2Bot ? (
							<BotMascot color={v2Bot.color} baton={false} size={detailed ? "md" : "sm"} className="relative z-[1]" />
						) : (
							<ProjectIcon
								avatarUrl={avatarUrl}
								className={cn("relative z-[1] shrink-0", detailed ? "size-7" : "size-5.5")}
								expanded={false}
								name={project.name}
								seed={project.path || project.id}
							/>
						)}
						<span className="relative z-[1] flex min-w-0 flex-1 flex-col">
							<span className="truncate">{v2Bot?.name ?? project.name}</span>
							{detailed ? (
								<span className="truncate text-caption text-passive" data-orchestrator-detail="">
									{activity}
								</span>
							) : null}
						</span>
					</Pressable>
					{/* The top right, on the name's line: a spinner while it works, its
					    mark when it needs something, otherwise the time of its last
					    message. Hovered, the row menu takes this place. */}
					<span
						className="pointer-events-none absolute right-2 top-1 z-[1] flex h-6 items-center gap-1 group-hover/orch-row:opacity-0 group-focus-within/orch-row:opacity-0 [[data-orchestrator-row]:has([data-state=open])>&]:opacity-0"
						data-orchestrator-meta=""
					>
						{busy ? (
							<LoaderCircle aria-hidden="true" className="size-icon-sm shrink-0 animate-spin text-status-working" />
						) : orchestrator && indicator ? (
							<SessionStatusDot indicator={indicator} session={orchestrator} />
						) : orchestrator ? (
							<>
								<SessionMessageAge inline session={orchestrator} />
								<UnreadDot session={orchestrator} />
							</>
						) : null}
					</span>
					{/* V2 lists every orchestrator, so there is no list to take one off. */}
					{v2Bot ? null : (
					<DropdownMenu
						onOpenChange={(open) => {
							setMenuOpen(open);
							if (open) preview.hide();
						}}
					>
						<DropdownMenuTrigger asChild>
							<Button
								aria-label={t(v2Bot ? "shell.orchestratorActions" : "shell.projectActions", { name: project.name })}
								className={cn("absolute right-1 top-1 z-[1] size-6 opacity-0 group-hover/orch-row:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100", ROW_ACTION_BUTTON_CLASS)}
								data-orchestrator-menu=""
								size="none"
								type="button"
								variant="quiet"
							>
								<MoreHorizontal aria-hidden="true" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="min-w-40">
							<DropdownMenuItem onSelect={onRemove}>{t("shell.removeFromList")}</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
					)}
				</div>
			</HoverCardTrigger>
			{preview.open ? (
				<HoverCardContent
					align="start"
					animation={preview.animation}
					className="w-72 p-0"
					collisionPadding={8}
					side="right"
					sideOffset={12}
					{...preview.contentProps}
				>
					<OrchestratorPreviewCard activity={activity} avatarUrl={avatarUrl} orchestrator={orchestrator} project={project} />
				</HoverCardContent>
			) : null}
		</HoverCard>
	);
}

/** Workers listed in an orchestrator's hover card before "N more". */
const ORCHESTRATOR_PREVIEW_WORKERS = 3;

/**
 * An orchestrator row's hover card: the project, the orchestrator's title,
 * what it is doing, where it runs and which agent runs it, then the project's
 * running workers, newest first. Read from the sidebar's own workspace data,
 * so it opens on its final contents.
 */
function OrchestratorPreviewCard({
	project,
	avatarUrl,
	orchestrator,
	activity,
}: {
	project: WorkspaceSummary;
	avatarUrl?: string;
	orchestrator?: WorkspaceSession;
	activity: string;
}) {
	const { t } = useTranslation();
	const workers = sortedWorkerSessions(project.sessions).filter(sessionIsActive);
	const shown = workers.slice(0, ORCHESTRATOR_PREVIEW_WORKERS);
	const cloud = Boolean(orchestrator?.cloud) || project.kind === CLOUD_PROJECT_KIND;
	return (
		<div className="flex flex-col gap-3 p-3" data-orchestrator-preview="">
			<div className="flex min-w-0 flex-col gap-1">
				<span className="flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground">
					<ProjectIcon avatarUrl={avatarUrl} className="size-icon-sm shrink-0" expanded={false} name={project.name} seed={project.path || project.id} />
					<span className="truncate">{project.name}</span>
				</span>
				<span className="truncate text-sm text-foreground">{orchestrator?.title || t("shell.orchestrator")}</span>
				<span className="flex min-w-0 items-center gap-3 text-caption text-muted-foreground">
					<span className="truncate" data-orchestrator-preview-activity="">{activity}</span>
					<span className="inline-flex shrink-0 items-center gap-1" data-orchestrator-preview-where={cloud ? "cloud" : "local"}>
						{cloud ? <CloudMark /> : <Laptop aria-hidden="true" className="size-icon-xs" />}
						{cloud ? t("shell.cloudProjectBadge") : t("shell.orchestratorPreview.thisComputer")}
					</span>
					{orchestrator ? (
						<span className="inline-flex min-w-0 items-center gap-1" data-orchestrator-preview-agent={orchestrator.provider}>
							<AgentAvatar className="size-icon-xs! shrink-0" decorative provider={orchestrator.provider} />
							<span className="truncate">{agentLabel(orchestrator.provider)}</span>
						</span>
					) : null}
				</span>
			</div>
			<div className="flex min-w-0 flex-col">
				<span className="pb-1 text-caption text-passive">{t("inspector.workers")}</span>
				{shown.length === 0 ? (
					<span className="text-caption text-muted-foreground">{t("inspector.workersEmpty")}</span>
				) : (
					shown.map((worker) => {
						const indicator = getSessionRowIndicator(worker);
						// The dot is decorative (aria-hidden), so screen readers get its status as words.
						const statusKey = indicator ? (indicator === "attention" ? attentionLabelKey(worker.displayStatus) : ACTIVITY_LABEL_KEYS[indicator]) : null;
						return (
							<span className="flex h-7 min-w-0 items-center text-sm text-foreground" data-orchestrator-preview-worker={worker.id} key={worker.id}>
								<SessionStatusDot indicator={indicator} session={worker} />
								<span className="truncate">{worker.title}</span>
								{statusKey ? <span className="sr-only" data-orchestrator-preview-worker-status="">{`, ${t(statusKey)}`}</span> : null}
							</span>
						);
					})
				)}
				{workers.length > shown.length ? (
					<span className="pt-1 text-caption text-passive">{t("shell.orchestratorPreview.more", { count: workers.length - shown.length })}</span>
				) : null}
			</div>
		</div>
	);
}

/** Projectless ("ad hoc") agents, listed loose above the projects when the
 *  Sessions list groups by project: own capped scroller, own Show more. The
 *  Sessions header above both holds New session and the view menu. */
const NO_PROJECT_COLLAPSED_KEY = "ao.sidebar.noProjectCollapsed";

function ScratchpadSection({
	workspace,
	selection,
	isCollapsed,
}: {
	workspace: WorkspaceSummary;
	selection: Selection;
	isCollapsed: boolean;
}) {
	const { t } = useTranslation();
	// Shut, like a project's group; remembered across launches.
	const [collapsed, setCollapsed] = useState(() => localStorage.getItem(NO_PROJECT_COLLAPSED_KEY) === "1");
	const toggleCollapsed = () => {
		setCollapsed((current) => {
			const next = !current;
			try {
				localStorage.setItem(NO_PROJECT_COLLAPSED_KEY, next ? "1" : "0");
			} catch {
				// Storage full or blocked: the choice lasts this launch only.
			}
			return next;
		});
	};
	const visibleSessions = useMemo(
		() => sortedWorkerSessions(workspace.sessions).filter(scratchpadListsSession),
		[workspace.sessions],
	);
	// A shortcut can open a session in here while the group is shut. Open it
	// for that session; only a change of session does this, so shutting the
	// group while staying on one of its sessions holds.
	const activeSessionId = selection.activeSessionId;
	useEffect(() => {
		if (activeSessionId && visibleSessions.some((session) => session.id === activeSessionId)) setCollapsed(false);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [activeSessionId]);
	const { sessions, setSessionOrder, sessionLimit } = useSidebarGroup(visibleSessions, SIDEBAR_SESSIONS_LIMIT, "projectless");
	// Publish the order shown here so keyboard navigation follows it.
	const scratchpadKey = sessionUiKey(workspace.id, workspace.hostId);
	useEffect(() => {
		const sessionIds = sessions.map((session) => session.id);
		useSidebarOrderStore.getState().setSessionOrder(scratchpadKey, sessionIds);
		return () => useSidebarOrderStore.getState().clearSessionOrder(scratchpadKey);
	}, [scratchpadKey, sessions]);
	// Pins are never behind Show more: the cap lists at least all of them.
	const {
		listed: listedSessions,
		hiddenCount: hiddenSessionCount,
		showAll,
		toggleShowAll,
	} = useShowMoreCap(sessions, sessionLimit, selection.activeSessionId, isCollapsed);
	// Stable while the ids are: a rebuilt array would invalidate every sortable row.
	const listedSessionIds = useStableArray(useMemo(() => listedSessions.map((session) => session.id), [listedSessions]));
	// With every session archived, the section keeps one row: the way to them,
	// rather than a header with nothing under it.
	const archivedCount = useMemo(() => workspace.sessions.filter(scratchpadArchivesSession).length, [workspace.sessions]);
	const showArchivedRow = listedSessions.length === 0 && archivedCount > 0;
	const commitSessionOrder = useCallback(
		(next: string[] | null) => {
			if (!next) return;
			// Only the listed slice is draggable, so keep the still-hidden tail
			// behind it rather than letting applyOrder float it to the front.
			const listed = new Set(next);
			setSessionOrder(splitGroupOrder([...next, ...sessions.filter((session) => !listed.has(session.id)).map((session) => session.id)], sessions));
		},
		[sessions],
	);
	// A Cloud standalone agent opens on its own project's route, a local one on
	// the scratchpad's.
	const scratchpadRouteOf = (sessionId: string) => {
		const session = workspace.sessions.find((candidate) => candidate.id === sessionId);
		return session?.cloud ? session.workspaceId : STANDALONE_WORKSPACE_ID;
	};
	const openSession = useLatestCallback((sessionId: string) => {
		recordManualWorkerOpen(sessionId);
		selection.goSession(scratchpadRouteOf(sessionId), sessionId);
	});
	const handleSessionKilled = useLatestCallback((killedSession: WorkspaceSession) => {
		if (selection.activeSessionId !== killedSession.id) return;
		const nextRoute = resolveNextNavigationAfterSessionKill(workspace, killedSession.id, sessions);
		// An ad hoc agent has no project board to fall back to.
		if (nextRoute.target === "session") {
			selection.goSession(scratchpadRouteOf(nextRoute.sessionId), nextRoute.sessionId);
		} else {
			selection.goHome();
		}
	});

	return (
		<div
			className={cn(
				"sidebar-expanded-chrome flex min-h-0 flex-col overflow-hidden group-data-[collapsible=icon]:hidden",
				// Open, it ends with the same room as an open project group.
				!collapsed && listedSessions.length > 0 ? "mb-2.5" : "mb-1",
			)}
			data-scratchpad-section=""
		>
			<SectionBody open={listedSessions.length > 0 || showArchivedRow} className="min-h-0 flex-1">
				{/* Labelled like the project groups below, so these rows read as one group too. */}
				{/* Its group label is a project's: the same header, opening and shutting the list. */}
				<SidebarGroupHeader
					count={sessions.length}
					data-scratchpad-label=""
					expanded={!collapsed}
					icon={<ProjectlessMark className="size-4" />}
					label={t("shell.noProject")}
					onToggle={toggleCollapsed}
					telemetryId="sidebar.no_project"
				/>
				{collapsed ? null : (<>
				<SidebarSectionScroller
					className={`${SECTION_SCROLLER_CLASS} min-h-0 flex-1`}
					testId="sidebar-scratchpad-scroller"
					wrapperClassName="flex flex-col flex-1"
				>
					<SessionReorderList
						dndId={sessionDndId(STANDALONE_WORKSPACE_ID)}
						testId={`session-list-${STANDALONE_WORKSPACE_ID}`}
						className="mx-0 ml-0 translate-x-0 gap-0.5 border-l-0 px-0 py-0.5"
						sessions={listedSessions}
						sessionIds={listedSessionIds}
						activeSessionId={selection.activeSessionId}
						indented={false}
						cloudBadge
						onReorder={commitSessionOrder}
						onKilled={handleSessionKilled}
						onOpen={openSession}
					/>
				</SidebarSectionScroller>
				{!isCollapsed && hiddenSessionCount > 0 ? (
					<ShowMoreRow
						expanded={showAll}
						label={showAll ? t("shell.showLessAgents") : t("shell.showMoreAgents", { count: hiddenSessionCount })}
						onClick={toggleShowAll}
					/>
				) : null}
				{showArchivedRow ? (
					<Pressable
						type="button"
						data-telemetry-id="sidebar.archived_sessions"
						aria-label={t("shell.archivedSessionsAria", { count: archivedCount })}
						className={cn(SECTION_ROW_CLASS, NAV_ROW_HIGHLIGHT_HOST_CLASS, "mb-1 shrink-0 rounded-lg pl-1.5 text-left text-muted-foreground")}
						data-scratchpad-archived-row=""
						onClick={selection.goStandaloneBoard}
					>
						<NavRowHighlight />
						<Archive aria-hidden="true" className="relative z-[1] size-icon-sm shrink-0" />
						<span className="relative z-[1] min-w-0 flex-1 truncate">{t("shell.archivedSessions")}</span>
						<span className="relative z-[1] tabular-nums">{archivedCount}</span>
					</Pressable>
				) : null}
				</>)}
			</SectionBody>
		</div>
	);
}

/** One row of the flat and folder views: a listed worker and where opening it goes. */
type SidebarListEntry = {
	/** The session's `sessionUiKey`: folder membership and keyboard order use it. */
	key: string;
	session: WorkspaceSession;
	/** The project route that opens it; a Cloud standalone agent opens on its own project's. */
	routeProjectId: string;
	hostId?: string;
	hostLabel?: string;
	cloud: boolean;
};

function parsedTime(at: string | undefined): number {
	const time = at ? Date.parse(at) : Number.NaN;
	return Number.isFinite(time) ? time : 0;
}

/** Pins lead, newest pin first; then the most recently active session first. */
function compareListEntries(a: SidebarListEntry, b: SidebarListEntry): number {
	const pinnedA = isPinnedWorker(a.session);
	const pinnedB = isPinnedWorker(b.session);
	if (pinnedA !== pinnedB) return pinnedA ? -1 : 1;
	if (pinnedA) return parsedTime(b.session.pinnedAt) - parsedTime(a.session.pinnedAt);
	return sessionLastMessageTimestamp(b.session) - sessionLastMessageTimestamp(a.session);
}

/** The project a Detailed row names on its second line. */
type SessionRowProject = { name: string; seed: string; avatarUrl?: string };

/** How the Sessions list draws its rows, set from the ⋯ menu. */
type SessionRowDisplay = {
	detailed: boolean;
	/** Rows can be dragged onto a folder (the folder view). */
	folderDrag: boolean;
	/** The row's project, where the list does not already group by it. */
	projectOf?: (session: WorkspaceSession) => SessionRowProject | undefined;
};
const SessionRowDisplayContext = createContext<SessionRowDisplay>({ detailed: false, folderDrag: false });

/** A menu that just made a folder leaves focus alone as it closes: returning
 *  it to the trigger would blur the new folder's name field and end the edit. */
function keepFocusWhileNamingFolder(event: Event) {
	if (useSidebarViewStore.getState().editingFolderId) event.preventDefault();
}

/** Drag payload type: a session's `sessionUiKey`, dropped onto a folder. */
const SESSION_DRAG_TYPE = "application/x-ao-sidebar-session";

/** A folder (or the unfiled list, `folderId` null) that takes a dragged session. */
function useSessionDropTarget(folderId: string | null, enabled: boolean) {
	const moveSessionToFolder = useSidebarViewStore((state) => state.moveSessionToFolder);
	const [over, setOver] = useState(false);
	// dragenter/dragleave fire for every child crossed, so count the depth.
	const depth = useRef(0);
	const carriesSession = (event: ReactDragEvent<HTMLElement>) => event.dataTransfer.types.includes(SESSION_DRAG_TYPE);
	if (!enabled) return { over: false, dropProps: {} };
	return {
		over,
		dropProps: {
			onDragEnter: (event: ReactDragEvent<HTMLElement>) => {
				if (!carriesSession(event)) return;
				depth.current += 1;
				setOver(true);
			},
			onDragOver: (event: ReactDragEvent<HTMLElement>) => {
				if (!carriesSession(event)) return;
				event.preventDefault();
				event.dataTransfer.dropEffect = "move";
			},
			onDragLeave: (event: ReactDragEvent<HTMLElement>) => {
				if (!carriesSession(event)) return;
				depth.current = Math.max(0, depth.current - 1);
				if (depth.current === 0) setOver(false);
			},
			onDrop: (event: ReactDragEvent<HTMLElement>) => {
				depth.current = 0;
				setOver(false);
				const key = event.dataTransfer.getData(SESSION_DRAG_TYPE);
				if (!key) return;
				event.preventDefault();
				moveSessionToFolder(key, folderId);
			},
		},
	};
}

/** One strip of icons for the sidebar's destinations, ending in the Sessions ⋯ menu. */
function SidebarStripButton({
	label,
	active = false,
	shortcut,
	badge = false,
	children,
	...props
}: Omit<React.ComponentProps<typeof Button>, "children"> & {
	label: string;
	active?: boolean;
	shortcut?: AppShortcutId;
	/** A small dot for unread things behind the button. */
	badge?: boolean;
	children: ReactNode;
}) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button
					{...props}
					aria-current={active ? "page" : undefined}
					aria-label={label}
					className="relative [&_svg]:size-icon-md"
					data-active={active ? "true" : undefined}
					size="icon-sm"
					type="button"
					variant="quiet"
				>
					{children}
					{badge ? <span aria-hidden="true" className="absolute right-1 top-1 size-1.5 rounded-full bg-status-working" /> : null}
				</Button>
			</TooltipTrigger>
			<TooltipContent shortcut={shortcut} side="top">{label}</TooltipContent>
		</Tooltip>
	);
}

function SidebarNavStrip({
	automationsActive,
	onOpenAutomations,
	artifactsActive,
	onOpenArtifacts,
	threadsActive,
	threadsUnread,
	onOpenThreads,
	onOpenSettings,
	devices,
	leading,
}: {
	automationsActive: boolean;
	onOpenAutomations: () => void;
	artifactsActive: boolean;
	onOpenArtifacts: () => void;
	threadsActive: boolean;
	threadsUnread: number;
	/** Absent until the control plane has the threads view. */
	onOpenThreads?: () => void;
	onOpenSettings: () => void;
	/** The Devices menu (paired phones, pairing, Stay Awake), just before Settings. */
	devices?: ReactNode;
	/** The app menu (account, Settings, Usage) at the row's start. */
	leading?: ReactNode;
}) {
	const { t } = useTranslation();
	return (
		<div className={FOOTER_BOTTOM_ROW_CLASS} data-sidebar-nav-strip="">
			{leading}
			<span className="flex-1" />
			<SidebarStripButton active={automationsActive} label={t("automations.title")} onClick={onOpenAutomations}>
				<CalendarClock aria-hidden="true" />
			</SidebarStripButton>
			<SidebarStripButton active={artifactsActive} label={t("artifacts.title")} onClick={onOpenArtifacts}>
				<Package aria-hidden="true" />
			</SidebarStripButton>
			{onOpenThreads ? (
				<SidebarStripButton
					active={threadsActive}
					badge={threadsUnread > 0}
					label={threadsUnread > 0 ? `${t("threads.title")}, ${t("threads.unreadCount", { count: threadsUnread })}` : t("threads.title")}
					onClick={onOpenThreads}
				>
					<MessagesSquare aria-hidden="true" />
				</SidebarStripButton>
			) : null}
			{devices}
			<SidebarStripButton data-telemetry-id="sidebar.settings" label={t("shell.settings")} onClick={onOpenSettings} shortcut="open-settings">
				<Settings aria-hidden="true" />
			</SidebarStripButton>
		</div>
	);
}

/** The Sessions ⋯ menu: folders, Group by and Density, search, and the archive. */
/** Radix closes a menu on select; view choices keep it open. */
function keepMenuOpen(event: Event) {
	event.preventDefault();
}

function SessionsViewMenu({
	archiveHosts,
	onNewFolder,
	onNewProject,
	onMarkAllRead,
	onOpenArchive,
}: {
	/** Connected computers, each with its own archive beside this computer's. */
	archiveHosts: readonly { hostId: string; label: string }[];
	onNewFolder: () => void;
	onNewProject: () => void;
	onMarkAllRead: () => void;
	onOpenArchive: (hostId?: string) => void;
}) {
	const { t } = useTranslation();
	const groupBy = useSidebarViewStore((state) => state.groupBy);
	const density = useSidebarViewStore((state) => state.density);
	const setGroupBy = useSidebarViewStore((state) => state.setGroupBy);
	const setDensity = useSidebarViewStore((state) => state.setDensity);
	const groupByLabel: Record<SidebarGroupBy, string> = {
		none: t("shell.groupByNone"),
		projects: t("shell.groupByProjects"),
		folders: t("shell.groupByFolders"),
	};
	const densityLabel: Record<SidebarDensity, string> = {
		compact: t("shell.densityCompact"),
		detailed: t("shell.densityDetailed"),
	};
	return (
		<DropdownMenu>
			<Tooltip>
				<TooltipTrigger asChild>
					<DropdownMenuTrigger asChild>
						<Button
							size="none"
							variant="quiet"
							data-telemetry-id="sidebar.sessions_menu"
							aria-label={t("shell.sessionsOptions")}
							className={SECTION_HEADER_BUTTON_CLASS}
							type="button"
						>
							<MoreHorizontal aria-hidden="true" />
						</Button>
					</DropdownMenuTrigger>
				</TooltipTrigger>
				<TooltipContent>{t("shell.sessionsOptions")}</TooltipContent>
			</Tooltip>
			<DropdownMenuContent align="start" side="right" className="min-w-56" data-sessions-view-menu="" onCloseAutoFocus={keepFocusWhileNamingFolder}>
				<DropdownMenuItem onSelect={onNewFolder}>{t("shell.newFolder")}</DropdownMenuItem>
				<DropdownMenuItem onSelect={onNewProject}>{t("shell.newProject")}</DropdownMenuItem>
				<DropdownMenuSeparator />
				{/* Each view choice is a label over a segmented track, and choosing keeps
				    the menu open, so the list can be tried both ways without reopening it. */}
				<DropdownMenuSegmentedRow data-sessions-density="" label={t("shell.density")} onValueChange={(value) => setDensity(value as SidebarDensity)} value={density}>
					{(["compact", "detailed"] as const).map((value) => (
						<DropdownMenuSegment key={value} onSelect={keepMenuOpen} value={value}>
							{densityLabel[value]}
						</DropdownMenuSegment>
					))}
				</DropdownMenuSegmentedRow>
				<DropdownMenuSegmentedRow data-sessions-group-by="" label={t("shell.groupBy")} onValueChange={(value) => setGroupBy(value as SidebarGroupBy)} value={groupBy}>
					{(["none", "projects", "folders"] as const).map((value) => (
						<DropdownMenuSegment key={value} onSelect={keepMenuOpen} value={value}>
							{groupByLabel[value]}
						</DropdownMenuSegment>
					))}
				</DropdownMenuSegmentedRow>
				<DropdownMenuSeparator />
				<DropdownMenuItem onSelect={onMarkAllRead}>{t("shell.markAllRead")}</DropdownMenuItem>
				{archiveHosts.length > 0 ? (
					<DropdownMenuSub>
						<DropdownMenuSubTrigger>{t("shell.archivedSessions")}</DropdownMenuSubTrigger>
						<DropdownMenuSubContent data-sessions-archive-hosts="">
							<DropdownMenuItem onSelect={() => onOpenArchive()}>{t("remote.thisComputer")}</DropdownMenuItem>
							{archiveHosts.map((host) => (
								<DropdownMenuItem key={host.hostId} onSelect={() => onOpenArchive(host.hostId)}>{host.label}</DropdownMenuItem>
							))}
						</DropdownMenuSubContent>
					</DropdownMenuSub>
				) : (
					<DropdownMenuItem onSelect={() => onOpenArchive()}>{t("shell.archivedSessions")}</DropdownMenuItem>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** Projects, reachable from the top nav while the list is not grouped by them. */
function ProjectsNavMenu({
	projects,
	remoteProjects,
	avatars,
	active,
	onOpenProject,
	onOpenRemoteProject,
}: {
	projects: readonly WorkspaceSummary[];
	remoteProjects: readonly { workspace: WorkspaceSummary; hostLabel: string; connected: boolean }[];
	avatars: ReadonlyMap<string, string>;
	active: boolean;
	onOpenProject: (projectId: string) => void;
	onOpenRemoteProject: (hostId: string, projectId: string) => void;
}) {
	const { t } = useTranslation();
	const requestCreateProject = useUiStore((state) => state.requestCreateProject);
	const sectionLabel = useOrchestratorMode() === "v2" ? t("shell.orchestrators") : t("shell.projects");
	const count = projects.length + remoteProjects.length;
	const [opening, setOpening] = useState<{ workspace: WorkspaceSummary; nonce: number } | null>(null);
	const openOrchestrator = (workspace: WorkspaceSummary) =>
		setOpening((current) => ({ workspace, nonce: (current?.nonce ?? 0) + 1 }));
	return (
		<>
		{opening ? <ProjectOrchestratorOpener key={opening.nonce} workspace={opening.workspace} /> : null}
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<SidebarTopNavRow
					active={active}
					icon={<LayoutGrid aria-hidden="true" />}
					label={sectionLabel}
					trailing={count > 0 ? String(count) : undefined}
				/>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" side="right" className="max-h-96 min-w-56 overflow-y-auto" data-projects-nav-menu="">
				{projects.map((workspace) => (
					<ProjectsNavMenuItem
						key={workspace.id}
						avatarUrl={avatars.get(projectAvatarKey(workspace))}
						onOpen={() => onOpenProject(workspace.id)}
						onOpenOrchestrator={openOrchestrator}
						workspace={workspace}
					/>
				))}
				{remoteProjects.map(({ workspace, hostLabel, connected }) => (
					<ProjectsNavMenuItem
						key={sessionUiKey(workspace.id, workspace.hostId)}
						connected={connected}
						hostLabel={hostLabel}
						onOpen={() => workspace.hostId && onOpenRemoteProject(workspace.hostId, workspace.id)}
						onOpenOrchestrator={openOrchestrator}
						workspace={workspace}
					/>
				))}
				{count > 0 ? <DropdownMenuSeparator /> : null}
				<DropdownMenuItem onSelect={requestCreateProject}>
					<Plus aria-hidden="true" />
					{t("shell.newProject")}
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
		</>
	);
}

/**
 * One project in the Projects menu. Choosing it follows "Open orchestrator on
 * project click" as a project row does: the orchestrator where the project can
 * open or start one, otherwise `onOpen` (its board, or a shared agent's session).
 */
function ProjectsNavMenuItem({
	workspace,
	avatarUrl,
	hostLabel,
	connected = true,
	onOpen,
	onOpenOrchestrator,
}: {
	workspace: WorkspaceSummary;
	avatarUrl?: string;
	hostLabel?: string;
	connected?: boolean;
	onOpen: () => void;
	onOpenOrchestrator: (workspace: WorkspaceSummary) => void;
}) {
	const openOrchestratorOnProjectClick = useUiStore((state) => state.openOrchestratorOnProjectClick);
	const projectKey = sessionUiKey(workspace.id, workspace.hostId);
	const busy = useUiStore((state) => state.restartingProjectIds.has(projectKey) || state.provisioningProjectIds.has(projectKey));
	// A guest may open a shared orchestrator but never start one.
	const opensOrchestrator = openOrchestratorOnProjectClick
		&& connected
		&& !busy
		&& workspace.id !== STANDALONE_WORKSPACE_ID
		&& !workspace.standaloneAgent
		&& (!workspace.shared || Boolean(newestActiveOrchestrator(workspace.sessions)));
	return (
		<DropdownMenuItem onSelect={() => (opensOrchestrator ? onOpenOrchestrator(workspace) : onOpen())}>
			<ProjectIcon avatarUrl={avatarUrl} className="size-icon-md" expanded={false} name={workspace.name} seed={workspace.path || workspace.id} />
			<span className="min-w-0 flex-1 truncate">{workspace.name}</span>
			{hostLabel ? <DropdownMenuShortcut className="max-w-1/3 truncate tracking-normal">{hostLabel}</DropdownMenuShortcut> : null}
		</DropdownMenuItem>
	);
}

/**
 * Opens (or starts) a project's orchestrator once, on mount. It lives beside the
 * Projects menu, not in it: a start outlasts the menu, and the action only
 * follows its session while its owner is still mounted.
 */
function ProjectOrchestratorOpener({ workspace }: { workspace: WorkspaceSummary }) {
	const action = useProjectOrchestratorAction({
		projectId: workspace.id,
		project: workspace,
		orchestrator: newestActiveOrchestrator(workspace.sessions),
		source: "sidebar",
		hostId: workspace.hostId,
	});
	const openRef = useRef(action.openOrchestrator);
	openRef.current = action.openOrchestrator;
	useEffect(() => {
		openRef.current();
	}, []);
	return null;
}

const FLAT_LIST_CLASS = "mx-0 ml-0 translate-x-0 gap-0.5 border-l-0 px-0 py-0.5";

/** Group by None and Folders: every listed worker by recency, unfiled first, then folders. */
function SessionListView({
	unfiled,
	groups,
	showFolders,
	activeKey,
	onOpenEntry,
	onKilled,
}: {
	unfiled: readonly SidebarListEntry[];
	groups: readonly { folder: SidebarFolder; entries: readonly SidebarListEntry[] }[];
	showFolders: boolean;
	activeKey?: string;
	onOpenEntry: (entry: SidebarListEntry) => void;
	onKilled: (session: WorkspaceSession) => void;
}) {
	const { t } = useTranslation();
	const collapsedFolderIds = useSidebarViewStore((state) => state.collapsedFolderIds);
	const unfiledDrop = useSessionDropTarget(null, showFolders);
	const hasFolders = showFolders && groups.length > 0;
	return (
		<div className="flex flex-col pb-1" data-sidebar-session-list="">
			{unfiled.length === 0 && !hasFolders ? (
				<p className="px-2.5 py-1.5 text-sm text-passive" data-sidebar-sessions-empty="">{t("shell.noSessions")}</p>
			) : null}
			<div
				className={cn("rounded-lg", hasFolders && "min-h-2", unfiledDrop.over && "bg-interactive-hover")}
				data-sidebar-unfiled=""
				{...unfiledDrop.dropProps}
			>
				{unfiled.length > 0 ? (
					<SidebarMenuSub className={FLAT_LIST_CLASS} data-testid="session-list-flat">
						{unfiled.map((entry) => (
							<ListSessionRow active={entry.key === activeKey} entry={entry} key={entry.key} onKilled={onKilled} onOpenEntry={onOpenEntry} />
						))}
					</SidebarMenuSub>
				) : null}
			</div>
			{showFolders
				? groups.map(({ folder, entries }) => (
					<FolderGroup
						activeKey={activeKey}
						collapsed={collapsedFolderIds.includes(folder.id)}
						entries={entries}
						folder={folder}
						key={folder.id}
						onKilled={onKilled}
						onOpenEntry={onOpenEntry}
					/>
				))
				: null}
		</div>
	);
}

const ListSessionRow = memo(function ListSessionRow({
	entry,
	active,
	indented = false,
	onOpenEntry,
	onKilled,
}: {
	entry: SidebarListEntry;
	active: boolean;
	indented?: boolean;
	onOpenEntry: (entry: SidebarListEntry) => void;
	onKilled: (session: WorkspaceSession) => void;
}) {
	const open = useCallback(() => onOpenEntry(entry), [entry, onOpenEntry]);
	return (
		<SessionRow
			active={active}
			cloud={entry.cloud}
			hostLabel={entry.hostLabel}
			indented={indented}
			onKilled={onKilled}
			onOpen={open}
			session={entry.session}
		/>
	);
});

function FolderGroup({
	folder,
	entries,
	collapsed,
	activeKey,
	onOpenEntry,
	onKilled,
}: {
	folder: SidebarFolder;
	entries: readonly SidebarListEntry[];
	collapsed: boolean;
	activeKey?: string;
	onOpenEntry: (entry: SidebarListEntry) => void;
	onKilled: (session: WorkspaceSession) => void;
}) {
	const drop = useSessionDropTarget(folder.id, true);
	return (
		<div
			className={cn("flex flex-col rounded-lg", drop.over && "bg-interactive-hover")}
			data-drop-over={drop.over ? "" : undefined}
			data-sidebar-folder={folder.id}
			{...drop.dropProps}
		>
			<FolderHeader collapsed={collapsed} count={entries.length} folder={folder} />
			{!collapsed && entries.length > 0 ? (
				<SidebarMenuSub className="mx-0 ml-3.5 translate-x-0 gap-px border-l-0 px-0 pb-1 pt-px" data-testid={`session-list-folder-${folder.id}`}>
					{entries.map((entry) => (
						<ListSessionRow active={entry.key === activeKey} entry={entry} indented key={entry.key} onKilled={onKilled} onOpenEntry={onOpenEntry} />
					))}
				</SidebarMenuSub>
			) : null}
		</div>
	);
}

/** A folder's row: click to open or close it, double-click or Rename to edit its name. */
function FolderHeader({ folder, collapsed, count }: { folder: SidebarFolder; collapsed: boolean; count: number }) {
	const { t } = useTranslation();
	const editing = useSidebarViewStore((state) => state.editingFolderId === folder.id);
	const setEditingFolderId = useSidebarViewStore((state) => state.setEditingFolderId);
	const renameFolder = useSidebarViewStore((state) => state.renameFolder);
	const deleteFolder = useSidebarViewStore((state) => state.deleteFolder);
	const setFolderCollapsed = useSidebarViewStore((state) => state.setFolderCollapsed);
	const [draft, setDraft] = useState(folder.name);
	useEffect(() => {
		if (editing) setDraft(folder.name);
	}, [editing, folder.name]);
	const entries: MenuEntry[] = [
		{ kind: "item", id: "folder-rename", icon: <Pencil aria-hidden="true" />, label: t("shell.renameFolder"), onSelect: () => setEditingFolderId(folder.id) },
		{ kind: "separator", id: "folder-delete-sep" },
		{ kind: "item", id: "folder-delete", icon: <Trash2 aria-hidden="true" />, label: t("shell.deleteFolder"), destructive: true, onSelect: () => deleteFolder(folder.id) },
	];

	if (editing) {
		return (
			<div className={cn(SECTION_ROW_CLASS, "rounded-lg text-foreground")} data-folder-header="">
				<FolderOpen aria-hidden="true" />
				<input
					aria-label={t("shell.folderName")}
					autoFocus
					className="h-full min-w-0 flex-1 appearance-none border-0 bg-transparent! p-0 text-sm font-medium text-foreground outline-none ring-0 focus:outline-none focus:ring-0"
					data-folder-name-input=""
					maxLength={64}
					onBlur={() => {
						renameFolder(folder.id, draft);
						setEditingFolderId(null);
					}}
					onChange={(event) => setDraft(event.target.value)}
					onFocus={(event) => event.currentTarget.select()}
					onKeyDown={(event) => {
						if (event.key === "Enter") {
							event.preventDefault();
							event.currentTarget.blur();
						} else if (event.key === "Escape") {
							event.preventDefault();
							setDraft(folder.name);
							setEditingFolderId(null);
						}
					}}
					value={draft}
				/>
			</div>
		);
	}

	const Icon = collapsed ? Folder : FolderOpen;
	return (
		<ContextMenu>
			<ContextMenuTrigger asChild>
				<div
					className={cn(SECTION_ROW_CLASS, NAV_ROW_HIGHLIGHT_HOST_CLASS, "group/folder relative gap-0 rounded-lg pl-0 pr-1")}
					data-folder-header=""
				>
					<NavRowHighlight />
					<Pressable
						aria-expanded={!collapsed}
						aria-label={folder.name}
						className="relative z-[1] flex min-w-0 flex-1 items-center gap-2 self-stretch pl-2.5 pr-2 text-left"
						data-telemetry-id="sidebar.folder_toggle"
						onClick={(event) => {
							if (event.detail > 1) return;
							setFolderCollapsed(folder.id, !collapsed);
						}}
						onDoubleClick={(event) => {
							event.preventDefault();
							setEditingFolderId(folder.id);
						}}
						onKeyDown={(event) => {
							if (event.key !== "F2") return;
							event.preventDefault();
							setEditingFolderId(folder.id);
						}}
						type="button"
					>
						<Icon aria-hidden="true" />
						<span className="min-w-0 flex-1 truncate">{folder.name}</span>
						{collapsed && count > 0 ? <span className="shrink-0 text-caption tabular-nums text-passive group-hover/folder:hidden">{count}</span> : null}
					</Pressable>
					<span className="relative z-[1] inline-flex shrink-0 opacity-0 group-hover/folder:opacity-100 has-[:focus-visible]:opacity-100 has-[[data-state=open]]:opacity-100">
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									size="icon-xs"
									variant="quiet"
									data-telemetry-id="sidebar.folder_menu"
									aria-label={t("shell.folderActions", { name: folder.name })}
									className={HOVER_ACTION_CLASS}
									type="button"
								>
									<MoreHorizontal aria-hidden="true" />
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="start" side="right" className="min-w-40">
								<MenuKitContext.Provider value={dropdownMenuKit}>
									<MenuEntries entries={entries} />
								</MenuKitContext.Provider>
							</DropdownMenuContent>
						</DropdownMenu>
					</span>
				</div>
			</ContextMenuTrigger>
			<ContextMenuContent className="min-w-40">
				<MenuEntries entries={entries} />
			</ContextMenuContent>
		</ContextMenu>
	);
}

/** A session row's folder entries: Move to folder (with New folder) and Remove from folder. */
function useSessionFolderEntries(session: WorkspaceSession): MenuEntry[] {
	const { t } = useTranslation();
	const folders = useSidebarViewStore((state) => state.folders);
	const createFolder = useSidebarViewStore((state) => state.createFolder);
	const moveSessionToFolder = useSidebarViewStore((state) => state.moveSessionToFolder);
	const key = sessionUiKey(session.id, session.hostId);
	const current = folders.find((folder) => folder.sessionKeys.includes(key));
	const entries: MenuEntry[] = [
		{ kind: "separator", id: "session-folder-sep" },
		{
			kind: "submenu",
			id: "session-move-to-folder",
			icon: <Folder aria-hidden="true" />,
			label: t("shell.moveToFolder"),
			items: [
				...folders.map((folder): MenuEntry => ({
					kind: "item",
					id: `session-folder-${folder.id}`,
					icon: <Folder aria-hidden="true" />,
					label: folder.name,
					disabled: folder.id === current?.id,
					onSelect: () => moveSessionToFolder(key, folder.id),
				})),
				...(folders.length > 0 ? [{ kind: "separator", id: "session-folder-new-sep" } as const] : []),
				{
					kind: "item",
					id: "session-folder-new",
					icon: <FolderPlus aria-hidden="true" />,
					label: t("shell.newFolder"),
					onSelect: () => createFolder(t("shell.untitledFolder"), [key]),
				},
			],
		},
	];
	if (current) {
		entries.push({
			kind: "item",
			id: "session-remove-from-folder",
			icon: <FolderOpen aria-hidden="true" />,
			label: t("shell.removeFromFolder"),
			onSelect: () => moveSessionToFolder(key, null),
		});
	}
	return entries;
}

/** The sidebar row's menu: the session's own entries, with its folder rows above Archive. */
function SessionRowMenuItems({ session, onArchive, onRename }: { session: WorkspaceSession; onArchive?: () => void; onRename: () => void }) {
	return <SessionContextMenuItems beforeArchive={useSessionFolderEntries(session)} onArchive={onArchive} onRename={onRename} session={session} />;
}

/** The dashed tile that stands in for a project's icon on a session without one. */
function ProjectlessMark({ className }: { className?: string }) {
	return <span aria-hidden="true" className={cn("inline-flex shrink-0 rounded-xs border border-dashed border-passive/70", className)} data-projectless-mark="" />;
}

/**
 * A Detailed row's second line: the session's PRs (else the project, or the branch), then where the
 * session runs when that is not this computer (the cloud, or a remote machine
 * by name), and the agent's logo at the right end.
 */
function SessionRowDetail({ session, project, cloud, grouped, hostLabel }: {
	session: WorkspaceSession;
	project?: SessionRowProject;
	cloud: boolean;
	/** Listed under its project's (or No project's) label, which already says where it belongs. */
	grouped: boolean;
	hostLabel?: string;
}) {
	const { t } = useTranslation();
	const prLine = sessionPRLine(session.prs ?? []);
	let label: string;
	if (prLine?.key === "shell.prLine.allMerged") label = t(prLine.key, { total: prLine.total });
	else if (prLine) {
		const line = t(prLine.key, { number: prLine.number });
		label = prLine.total > 1 ? t("shell.prLine.withCount", { line, total: prLine.total }) : line;
	} else label = project?.name ?? session.branch ?? session.latestMessage ?? (grouped ? "" : t("shell.noProject"));
	// Only the bare "No project" fallback takes the dashed mark; a transcript line reads on its own.
	const projectless = !project && !prLine && !session.branch && !session.latestMessage && !grouped;
	return (
		<span className="flex h-4 min-w-0 items-center gap-1.5 text-caption text-muted-foreground" data-session-detail="">
			{project ? (
				<ProjectIcon avatarUrl={project.avatarUrl} className="size-icon-sm shrink-0" expanded={false} name={project.name} seed={project.seed} />
			) : projectless ? (
				<ProjectlessMark className="size-icon-sm" />
			) : null}
			<span className="min-w-0 shrink truncate" data-session-detail-text="" title={label === session.latestMessage ? label : undefined}>
				{label}
			</span>
			{cloud ? (
				<span className="inline-flex shrink-0" data-session-where="cloud" title={t("shell.runsInCloud")}>
					<CloudMark className="opacity-70" />
				</span>
			) : hostLabel ? (
				<span className="inline-flex min-w-0 max-w-1/2 shrink items-center gap-1 text-passive" data-session-where="host" title={t("shell.runsOnHost", { host: hostLabel })}>
					<Monitor aria-hidden="true" className="size-icon-xs shrink-0" />
					<span className="truncate">{hostLabel}</span>
				</span>
			) : null}
			<span className="min-w-1 flex-1" />
			<span className="inline-flex shrink-0" data-session-agent={session.provider}>
				<AgentAvatar className="size-icon-sm! shrink-0 opacity-70" decorative provider={session.provider} />
			</span>
		</span>
	);
}

/** A detailed row's activity, in words, where the time otherwise sits. */
const ACTIVITY_LABEL_KEYS = {
	working: "shell.activityWorking",
	fixing_ci: "shell.activityFixingCi",
	input: "shell.activityInput",
	review: "shell.activityReview",
	ready: "shell.activityReady",
	merged: "shell.activityMerged",
} as const;

// The words take their mark's colour, so a glance down the right edge sorts
// the list: blue is working, pink is fixing CI, amber is a question, red is
// something to fix, green is ready. A review is yours to do but nothing is wrong, so it stays quiet.
const ACTIVITY_LABEL_TONE = {
	working: "text-status-working",
	fixing_ci: "text-status-validating",
	input: "text-status-in-review",
	attention: "text-destructive",
	ready: "text-status-ready",
	review: "text-muted-foreground",
	merged: "text-passive",
} as const;

function attentionLabelKey(displayStatus: string | undefined) {
	switch (displayStatus) {
		case "CI failing":
			return "shell.activityCiFailing" as const;
		case "Merge conflicts":
			return "shell.activityConflicts" as const;
		case "Changes requested":
			return "shell.activityChangesRequested" as const;
		default:
			return "shell.activityAttention" as const;
	}
}

/**
 * In the title's own line, after it: the title is cut where this starts,
 * however wide it is. Hovered or focused it leaves the line, and the row's
 * archive and menu buttons take the room instead.
 */
const ACTIVITY_LABEL_FLOW_CLASS =
	"flex shrink-0 items-center group-hover/session-row:hidden focus-visible-in-session-row:hidden";

/**
 * The right end of a detailed row's top line: what the session is doing or
 * needs, in words beside its mark, while there is something; otherwise the
 * time of the last message, with the unread dot after it.
 */
const SessionActivityLabel = memo(function SessionActivityLabel({ session, pinned = false }: { session: WorkspaceSession; pinned?: boolean }) {
	const { t } = useTranslation();
	const indicator = getSessionRowIndicator(session);
	const unread = useSessionUnread(session);
	if (!indicator) {
		return (
			<span className={cn(ACTIVITY_LABEL_FLOW_CLASS, "gap-1")} data-session-activity="">
				<SessionMessageAge inline session={session} />
				{unread ? <SessionStatusDot indicator={null} session={session} /> : null}
			</span>
		);
	}
	const key = indicator === "attention" ? attentionLabelKey(session.displayStatus) : ACTIVITY_LABEL_KEYS[indicator];
	return (
		<span
			className={cn(
				// Bounded, so a long translation truncates instead of squeezing the title out.
				ACTIVITY_LABEL_FLOW_CLASS,
				"max-w-[calc(var(--size-sidebar-session-activity)-var(--space-2))] whitespace-nowrap text-caption font-medium",
				ACTIVITY_LABEL_TONE[indicator],
			)}
			data-session-activity={indicator}
		>
			<SessionStatusDot indicator={indicator} session={session} />
			<span className="min-w-0 truncate">{t(key)}</span>
			{/* A pinned row that has something to say keeps its pin after the words. */}
			{pinned ? <Pin aria-hidden="true" className="ml-1.5 size-icon-xs shrink-0 text-muted-foreground" data-session-pin-inline="" /> : null}
		</span>
	);
});

// A session row inside its group's drag context.
const SortableSessionRow = memo(function SortableSessionRow({
	session,
	active,
	consumeDragClick,
	indented = true,
	tree = false,
	listIsDragging,
	dropTransitionDisabled,
	cloud,
	onKilled,
	onOpen,
}: {
	session: WorkspaceSession;
	active: boolean;
	consumeDragClick: (id: string) => boolean;
	cloud?: boolean;
	indented?: boolean;
	tree?: boolean;
	listIsDragging: boolean;
	dropTransitionDisabled: boolean;
	onKilled?: (session: WorkspaceSession) => void;
	onOpen: (sessionId: string) => void;
}) {
	const { isDragging, listeners, setActivatorNodeRef, setNodeRef, transform, transition } = useSortable({
		id: session.id,
	});
	// dnd-kit's context changes on unrelated list renders and re-renders this
	// wrapper. Keep the row's props stable so the heavy SessionRow skips it.
	const open = useCallback(() => {
		if (!consumeDragClick(session.id)) onOpen(session.id);
	}, [consumeDragClick, onOpen, session.id]);
	const reorder = useMemo(
		() => ({ isDragging, listeners, setActivatorNodeRef, setNodeRef, transform, transition, dropTransitionDisabled }),
		[isDragging, listeners, setActivatorNodeRef, setNodeRef, transform, transition, dropTransitionDisabled],
	);
	return (
		<SessionRow
			session={session}
			active={active}
			cloud={cloud}
			indented={indented}
			tree={tree}
			onKilled={onKilled}
			onOpen={open}
			listIsDragging={listIsDragging}
			reorder={reorder}
		/>
	);
});

/** The reorderable session list shared by a project's tree and the Scratchpad
 *  section. It owns the drag context; the committed order stays with the caller
 *  so each list keeps its own persistence and slicing rules. */
function SessionReorderList({
	dndId,
	testId,
	className,
	sessions,
	sessionIds,
	activeSessionId,
	indented = true,
	tree = false,
	plain = false,
	cloudBadge = false,
	onReorder,
	onKilled,
	onOpen,
}: {
	dndId: string;
	testId: string;
	className: string;
	sessions: WorkspaceSession[];
	sessionIds: string[];
	activeSessionId?: string;
	indented?: boolean;
	/** Draw the project tree rail into each row (a project's own session list). */
	tree?: boolean;
	/** Badge Cloud sessions, in a list (the Scratchpad) that mixes them with local ones. */
	cloudBadge?: boolean;
	/** While a project is being dragged, leave the session lists as plain rows:
	 *  otherwise every expanded project's DnD context measures its sortable
	 *  descendants on drop. */
	plain?: boolean;
	onReorder: (next: string[] | null) => void;
	onKilled?: (session: WorkspaceSession) => void;
	onOpen: (sessionId: string) => void;
}) {
	const sensors = useReorderSensors();
	const dragClickGuard = usePostDragClickGuard();
	const [listDragging, setListDragging] = useState(false);
	const [dropTransitionDisabledId, setDropTransitionDisabledId] = useState<string | null>(null);

	const onDragEnd = useCallback(({ active, over }: DragEndEvent) => {
		const sessionId = String(active.id);
		dragClickGuard.markDragEnded(sessionId);
		const pinnedById = (id: string) => {
			const session = sessions.find((candidate) => candidate.id === id);
			return session ? isPinnedWorker(session) : false;
		};
		// Pins lead their group, so a drop across the pin boundary would land and
		// then jump back. Treat it as a cancel and let the row glide home.
		if (!over || pinnedById(sessionId) !== pinnedById(String(over.id))) {
			setListDragging(false);
			setDropTransitionDisabledId(null);
			return;
		}
		// reorderById rejects any id that is not in THIS list, so a stray
		// cross-list drop leaves both lists' orders untouched.
		const next = reorderById(sessionIds, sessionId, String(over.id));
		// Commit the destination DOM order before dnd-kit removes its live transform.
		// Otherwise the row briefly snaps back to its derived (usually top) position
		// for a frame before the persisted order moves it to the destination.
		flushSync(() => {
			onReorder(next);
			setListDragging(false);
			setDropTransitionDisabledId(sessionId);
		});
		requestAnimationFrame(() => setDropTransitionDisabledId(null));
	}, [dragClickGuard, onReorder, sessionIds, sessions]);

	const onDragCancel = useCallback(() => {
		setListDragging(false);
		setDropTransitionDisabledId(null);
	}, []);

	if (plain) {
		return (
			<SidebarMenuSub className={className} data-testid={testId}>
				{sessions.map((session) => (
					<SessionRow
						key={session.id}
						session={session}
						active={activeSessionId === session.id}
						cloud={cloudBadge && Boolean(session.cloud)}
						indented={indented}
						tree={tree}
						onKilled={onKilled}
						onOpen={() => onOpen(session.id)}
					/>
				))}
			</SidebarMenuSub>
		);
	}

	return (
		<DndContext
			collisionDetection={closestCenter}
			modifiers={[restrictToListBounds]}
			id={dndId}
			onDragStart={() => setListDragging(true)}
			onDragCancel={onDragCancel}
			onDragEnd={onDragEnd}
			sensors={sensors}
		>
			<SortableContext items={sessionIds} strategy={verticalListSortingStrategy}>
				<SidebarMenuSub className={className} data-testid={testId}>
					{sessions.map((session) => (
						<SortableSessionRow
							key={session.id}
							session={session}
							active={activeSessionId === session.id}
							consumeDragClick={dragClickGuard.consumeClick}
							cloud={cloudBadge && Boolean(session.cloud)}
							indented={indented}
							tree={tree}
							listIsDragging={listDragging}
							dropTransitionDisabled={dropTransitionDisabledId === session.id}
							onKilled={onKilled}
							onOpen={onOpen}
						/>
					))}
				</SidebarMenuSub>
			</SortableContext>
		</DndContext>
	);
}

type SessionReorder = Pick<SortableRow, "isDragging" | "listeners" | "setActivatorNodeRef" | "setNodeRef" | "transform" | "transition"> & {
	dropTransitionDisabled: boolean;
};

// One worker-session row. Reads as a link by default; double-click/double-tap
// on the name or F2 flips the label into an inline input (Enter/blur saves,
// Escape cancels) that persists through the daemon rename endpoint.
const SessionRow = memo(function SessionRow({
	session,
	active,
	hostLabel,
	cloud = false,
	indented = true,
	tree = false,
	listIsDragging = false,
	onKilled,
	onOpen,
	reorder,
}: {
	session: WorkspaceSession;
	active: boolean;
	hostLabel?: string;
	/** Mark the row as a Cloud session, in a list (the Scratchpad) that mixes them with local ones. */
	cloud?: boolean;
	indented?: boolean;
	/** A project tree row: the rail sits in its indent and the pill starts after the arm. */
	tree?: boolean;
	listIsDragging?: boolean;
	/** Project drags pause nested session projection work. */
	onKilled?: (session: WorkspaceSession) => void;
	onOpen: () => void;
	/** Present only for rows inside a reorderable project list. */
	reorder?: SessionReorder;
}) {
	const { t } = useTranslation();
	useGrabbingCursor(Boolean(reorder?.isDragging));
	const display = useContext(SessionRowDisplayContext);
	const detailed = display.detailed;
	const project = display.projectOf?.(session);
	// The open row keeps a full-contrast title, so it gets the spinner without
	// the shimmer.
	const indicator = getSessionRowIndicator(session);
	const working = isSessionRowWorkingIndicator(indicator);
	// Having the session open reads it, including anything that lands while it is open.
	const markRead = useSessionReadStore((state) => state.markRead);
	useEffect(() => {
		if (!active) return;
		const updated = Date.parse(session.updatedAt);
		if (Number.isFinite(updated)) markRead(sessionReadKey(session), updated);
	}, [active, markRead, session]);
	const shimmer = working && !active;
	const marker = isSessionRowWorkingIndicator(indicator) ? null : indicator;
	const queryClient = useQueryClient();
	const refreshWorkspaces = useCallback(
		() => queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(session.hostId) }),
		[queryClient, session.hostId],
	);
	const rename = useSessionRename(session, refreshWorkspaces);
	const [contextMenuOpen, setContextMenuOpen] = useState(false);
	// No preview while renaming, dragging, or with the context menu open.
	const preview = useSessionPreviewHover(
		Boolean(reorder?.isDragging || listIsDragging || rename.isEditing || contextMenuOpen),
	);
	const setSortableNode = reorder?.setNodeRef;
	const setPreviewRow = preview.rowRef;
	const rowNodeRef = useCallback(
		(node: HTMLElement | null) => {
			setSortableNode?.(node);
			setPreviewRow(node);
		},
		[setPreviewRow, setSortableNode],
	);
	const lastTouchAtRef = useRef(0);
	const { boxRef: titleRef, textRef: titleTrackRef } = useTitleMarquee();
	const suppressTouchOpenRef = useRef(false);
	// The optimistic mark a click left on this row ends once it is really active.
	const pendingRowRef = useRef<HTMLElement | null>(null);
	useEffect(() => {
		if (active) settleNavRowPending(pendingRowRef.current);
	}, [active]);
	const hoverTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
	const marqueeTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
	// A remote chat prefetches its page too; only a local agent can be woken from here.
	const canPreload = !session.cloud && !active && !listIsDragging && !reorder?.isDragging;
	const canPrefetchChat = session.mode === "chat" && canPreload;
	const canPrefetch = canPrefetchChat && !session.hostId;
	useEffect(() => () => clearTimeout(hoverTimerRef.current), [canPrefetch]);
	const resumeTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(resumeTimerRef.current), [canPrefetch]);
	// The row's menus (right-click and ⋮) open on their final rows: their data is
	// read once the pointer rests on the row, or at once on a press or focus.
	const menuPrefetchTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => {
		clearTimeout(menuPrefetchTimerRef.current);
		clearTimeout(marqueeTimerRef.current);
	}, []);
	const prefetchMenu = () => {
		clearTimeout(menuPrefetchTimerRef.current);
		prefetchEditorHandoffState(queryClient, session);
		if (!active) warmSessionArtifactPreviews(session, queryClient, session.hostId, { speculative: true });
	};
	const prefetchConversation = () => {
		if (!canPreload || (!session.hostId && !hasTrustedApiBaseUrl())) return;
		prefetchSessionCard(queryClient, session);
		if (!canPrefetchChat) return;
		const cached = queryClient.getQueryState(conversationQueryKey(session.id, session.hostId));
		if (cached?.data !== undefined) {
			if (session.hostId) refreshRemoteConversationOnce(queryClient, session.id, session.hostId);
			else if (cached.isInvalidated) refreshLocalConversationOnce(queryClient, session.id);
			return;
		}
		void queryClient.prefetchInfiniteQuery(conversationQueryOptions(session.id, session.hostId));
	};
	// Reads the chat and its Quick Details once the pointer rests on the row, not as it
	// passes over: every move restarts the wait, so a slow sweep down the list reads nothing.
	const prefetchWhenResting = () => {
		clearTimeout(hoverTimerRef.current);
		hoverTimerRef.current = setTimeout(prefetchConversation, CHAT_PREFETCH_REST_MS);
	};
	// A stopped agent takes seconds to come back. Start it while the pointer rests
	// on the row so the chat is ready when it opens; opening joins this request.
	const warmUpAgent = () => {
		if (!canPrefetch || session.needsResume || !hasTrustedApiBaseUrl() || !canResumeAgent(session)) return;
		void resumeAgentOnOpen(session.id)
			.catch(() => {})
			.finally(() => {
				void refreshWorkspaces();
				void queryClient.invalidateQueries({ queryKey: conversationQueryKey(session.id) });
			});
	};
	// A session shared from another organization is the sharer's to name.
	const renamable = !session.cloud?.shared;
	const beginRename = useCallback(() => {
		if (!renamable) return;
		// The editor replaces the row, unmounting a context menu that is still
		// open. Radix reports that close from an effect the unmount skips, so
		// contextMenuOpen would stay true and keep the preview off for good.
		setContextMenuOpen(false);
		rename.begin();
	}, [rename.begin, renamable]);
	// Owned here so both the hover Archive button and the context menu open the same confirm.
	const [archiveOpen, setArchiveOpen] = useState(false);
	const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
	const titleLine = (
		<>
			<span
				className={cn(
					// One line that fades at its cut edge instead of an ellipsis and
					// scrolls to its end while the row is hovered (see .session-title).
					"session-title min-w-0 flex-1",
					// Only a session that needs you reads at full brightness; the
					// rest sit back, so the list has a clear lead.
					active || isUrgentMarker(marker)
						? "text-foreground"
						: "text-muted-foreground group-hover/session-row:text-foreground",
					shimmer && "relative",
				)}
				data-session-name=""
				ref={titleRef}
				onPointerUp={(event) => {
					if (event.pointerType !== "touch") return;
					const now = Date.now();
					if (now - lastTouchAtRef.current <= 500) {
						suppressTouchOpenRef.current = true;
					beginRename();
					}
					lastTouchAtRef.current = now;
				}}
			>
				<span className="session-title-track" ref={titleTrackRef}>{session.title}</span>
				{shimmer ? <span aria-hidden="true" className={cn("sidebar-working-shimmer", indicator === "fixing_ci" && "sidebar-working-shimmer--validating")}><span><span><span className="session-title-track">{session.title}</span></span></span></span> : null}
			</span>
			{hostLabel && !detailed ? <Badge variant="outline" className="h-4 min-w-0 max-w-1/2 shrink justify-start px-1.5 text-caption"><span className="truncate">{hostLabel}</span></Badge> : null}
			{cloud && !detailed ? <CloudMark /> : null}
			</>
	);

	if (rename.isEditing) {
		return (
			<SidebarMenuSubItem className={cn(tree ? "sidebar-tree-item" : indented && "pl-0.5", detailed && "my-0.5")}>
				<div
					className={cn(
						"group/nav-row relative flex w-full items-center gap-1.5 rounded-lg py-0 pr-1",
						detailed ? "h-12" : "h-8",
						tree ? "pl-0.5" : detailed ? "pl-1.5" : "pl-1",
						active && "text-foreground",
					)}
					data-session-row=""
				>
					<NavRowHighlight active={active} />
					<SessionStatusDot indicator={indicator} session={session} />
					<input
						aria-label={t("shell.renameSession", { title: session.title })}
						autoFocus
						className={cn(
							"relative z-[1] h-full min-w-0 flex-1 appearance-none border-0 bg-transparent! p-0 text-sm text-foreground outline-none ring-0 focus:outline-none focus:ring-0",
							(session.lastInteractionAt ?? session.lastUserMessageAt) && "pr-[36px]",
						)}
						data-session-inline-editor=""
						maxLength={MAX_SESSION_DISPLAY_NAME_LEN}
						onBlur={() => void rename.commit()}
						onChange={(e) => rename.setDraft(e.target.value)}
						onFocus={(e) => e.currentTarget.select()}
						onKeyDown={(e) => {
							if (e.key === "Enter") {
								e.preventDefault();
								e.currentTarget.blur();
							} else if (e.key === "Escape") {
								e.preventDefault();
								rename.cancel();
							}
						}}
						value={rename.draft}
					/>
					<SessionMessageAge session={session} />
				</div>
			</SidebarMenuSubItem>
		);
	}

	return (
		<ContextMenu onOpenChange={setContextMenuOpen}>
			{/* Controlled by the hover hook; Radix still reports Escape and outside
			    presses, which close it. */}
			<HoverCard closeDelay={0} onOpenChange={(open) => !open && preview.hide()} open={preview.open} openDelay={0}>
			<ContextMenuTrigger asChild>
				<HoverCardTrigger asChild>
				<SidebarMenuSubItem
					className={cn(tree ? "sidebar-tree-item" : indented && "pl-0.5", detailed && "my-0.5", reorder?.isDragging && "z-chrome cursor-grabbing opacity-60")}
					data-dragging={reorder?.isDragging ? "true" : undefined}
					ref={rowNodeRef}
					style={reorder ? sortableRowStyle(reorder) : undefined}
					// The folder view files a session by dragging its row onto a folder.
					draggable={display.folderDrag || undefined}
					onDragStart={display.folderDrag ? (event) => {
						event.dataTransfer.setData(SESSION_DRAG_TYPE, sessionUiKey(session.id, session.hostId));
						event.dataTransfer.effectAllowed = "move";
						preview.hide();
					} : undefined}
					{...preview.triggerProps}
				>
				{/* No layout animation: a new or resorted session takes its final slot in
				    the same frame. Only an active drag displaces rows (dnd-kit). */}
				<div
					className={cn(
						"group/session-row group/nav-row relative flex w-full items-center rounded-lg",
						detailed ? cn("h-12", DETAILED_ROW_REACH_CLASS) : "h-8",
						"hover:text-foreground",
						active && "text-foreground",
					)}
					data-session-row=""
					data-dragging={reorder?.isDragging ? "true" : undefined}
					data-preview-open={preview.open ? "" : undefined}
					onFocusCapture={prefetchMenu}
					onPointerDownCapture={prefetchMenu}
					onPointerEnter={(event) => {
						const rowEl = event.currentTarget;
						clearTimeout(menuPrefetchTimerRef.current);
						menuPrefetchTimerRef.current = setTimeout(prefetchMenu, CHAT_PREFETCH_REST_MS);
						clearTimeout(marqueeTimerRef.current);
						marqueeTimerRef.current = setTimeout(() => {
							rowEl.dataset.marqueeReady = "";
						}, CHAT_PREFETCH_REST_MS);
					}}
					onPointerLeave={(event) => {
						clearTimeout(menuPrefetchTimerRef.current);
						clearTimeout(marqueeTimerRef.current);
						delete event.currentTarget.dataset.marqueeReady;
					}}
				>
					<NavRowHighlight active={active} disabled={Boolean(reorder?.isDragging)} />
					<div className={cn("relative z-[1] flex min-w-0 flex-1", reorder?.isDragging && "cursor-grabbing")}>
						<Pressable
							aria-current={active ? "page" : undefined}
							data-testid={session.hostId ? "remote-session-row" : undefined}
							aria-keyshortcuts="F2"
							data-session-open=""
							data-telemetry-id="sidebar.session_row"
							aria-label={t("shell.openSession", { title: [session.title, hostLabel, cloud ? t("shell.cloudProjectBadge") : undefined].filter(Boolean).join(" · ") })}
							className={cn(
								"flex min-w-0 flex-1 gap-1.5 rounded-lg text-left text-sm outline-hidden focus-visible:ring-2 focus-visible:ring-sidebar-ring",
								// Detailed rows stack the title over a second line, centred: the
								// second line's box fits its smaller type, so both lines get even room.
								detailed ? "h-12 items-center py-0" : "h-8 items-center py-0",
								SESSION_BUTTON_REACH_CLASS,
								// In the tree the pill starts after the arm, so the dot keeps the
								// reference's 8px inset from the pill's edge.
								// The compact mark's own box pads it 6px; 4px more keeps it off the
								// highlight's edge, about as far as the row's buttons sit from the other.
								tree ? cn("pl-0.5", TREE_ROW_HIT_CLASS) : detailed ? "pl-1.5" : "pl-1",
								detailed ? "pr-2" : (session.isPinned || (session.lastInteractionAt ?? session.lastUserMessageAt)) ? "pr-[36px]" : "pr-2.5",
								// Hovered, the title box narrows to end before the archive and
								// pin/unpin buttons, so they never sit on the text. A shared row
								// shows neither and keeps its padding.
								!detailed &&
									!reorder?.isDragging &&
									!session.cloud?.shared &&
									"group-hover/session-row:pr-sidebar-project-actions focus-visible-in-session-row:pr-sidebar-project-actions",
								reorder?.isDragging && "!cursor-grabbing",
							)}
							{...(reorder?.listeners ?? {})}
							data-pane-drag-chip
							onPointerDown={(event) => {
								reorder?.listeners?.onPointerDown?.(event);
								// A press comes before the click, so even a quick one opens on a card already read.
								prefetchConversation();
								// Pulled out of the sidebar's side, a local session lifts: with split
								// panes into the center, the tab strip or a composer (the folder
								// view's own drag files it instead), else onto a chat as its chip.
								// Up and down stays the reorder.
								if (!session.hostId && !session.cloud) {
									if (!splitPanesEnabled(useUiStore.getState())) liftSidebarSession(event, session);
									else if (!display.folderDrag) liftSessionRow(event, session);
								}
							}}
							onMouseEnter={() => {
								if (!canPreload) return;
								prefetchWhenResting();
								if (canPrefetch) resumeTimerRef.current = setTimeout(warmUpAgent, AGENT_WARM_UP_HOVER_MS);
							}}
							onMouseMove={canPreload ? prefetchWhenResting : undefined}
							onMouseLeave={() => {
								clearTimeout(hoverTimerRef.current);
								clearTimeout(resumeTimerRef.current);
							}}
							onFocus={prefetchConversation}
							onClick={(event) => {
								if (event.detail > 1) return;
								if (suppressTouchOpenRef.current) {
									suppressTouchOpenRef.current = false;
									return;
								}
								// A plain click opens the session, or focuses its pane when it is
								// already in the split on screen.
								const splitTarget = !session.hostId && !session.cloud ? sessionPaneTargetFor(session.id) : null;
								const paneTarget = splitTarget?.showing(session.id) ? splitTarget : null;
								if (paneTarget) {
									paneTarget.open(session.id, "right");
									return;
								}
								if (!active) markNavRowPending((pendingRowRef.current = event.currentTarget.closest<HTMLElement>("[data-session-row]")));
								onOpen();
							}}
							onKeyDown={(event) => {
								reorder?.listeners?.onKeyDown?.(event);
								if (event.key !== "F2") return;
								event.preventDefault();
								beginRename();
							}}
							onDoubleClick={(event) => {
								event.preventDefault();
								event.stopPropagation();
								beginRename();
							}}
							ref={reorder?.setActivatorNodeRef}
							type="button"
						>
							{detailed ? (
								// Detailed is a card: the title, whose right end has the time
								// (or the activity in words), over the project with the agent's
								// logo at its right end. Hovered, archive and the menu take the
								// time's place, so the title ends before them.
								<span className="flex min-w-0 flex-1 flex-col gap-0.5">
									<span
										className={cn(
											"flex h-5 min-w-0 items-center gap-1.5",
											// The row menu keeps the buttons up after the pointer has left
											// the row for it, so the title keeps their room until it closes.
											// Otherwise a pinned row's pin sits over this end of the line.
											actionsMenuOpen ? "pr-sidebar-project-actions" : session.isPinned && !indicator && "pr-6",
											!reorder?.isDragging && "group-hover/session-row:pr-sidebar-project-actions focus-visible-in-session-row:pr-sidebar-project-actions",
										)}
									>
										{titleLine}
										{actionsMenuOpen || (session.isPinned && !indicator) ? null : <SessionActivityLabel pinned={session.isPinned === true} session={session} />}
									</span>
									<SessionRowDetail cloud={cloud} grouped={!display.projectOf} hostLabel={hostLabel} project={project} session={session} />
								</span>
							) : (
								<>
									<SessionStatusDot indicator={indicator} session={session} />
									<span className="flex min-w-0 flex-1 items-center gap-1.5">
										{titleLine}
									</span>
								</>
							)}
						</Pressable>
					</div>
					{/* The timestamp is stable at the right edge. Pin and kill use label
					    space while idle, then reveal without changing the row footprint. */}

					<SessionActions
						active={active}
						archiveOpen={archiveOpen}
						isDragging={Boolean(reorder?.isDragging)}
						menuOpen={actionsMenuOpen}
						onArchiveOpenChange={setArchiveOpen}
						onMenuOpenChange={setActionsMenuOpen}
						onKilled={onKilled}
							onRename={beginRename}
							session={session}
						/>
						</div>
						</SidebarMenuSubItem>
				</HoverCardTrigger>
			</ContextMenuTrigger>
			{/* The board card, still: hovering a row previews the session without opening
			    it, and the pointer can move onto the card to use its PR links. */}
			{preview.open ? (
				<HoverCardContent
					align="center"
					animation={preview.animation}
					className="w-[17rem] border-0 bg-transparent p-0"
					collisionPadding={8}
					side="right"
					sideOffset={12}
					{...preview.contentProps}
				>
					<SessionPreviewCardAdapter
						// A local session's PRs open in the app, as in its quick details; a cloud
						// session's on the web.
						onOpenPR={session.cloud ? undefined : (url, section) => {
							openPR(sessionUiKey(session.id, session.hostId), url, section);
							preview.hide();
							onOpen();
						}}
						session={session}
					/>
				</HoverCardContent>
			) : null}
			</HoverCard>
			{contextMenuOpen ? (
				<ContextMenuContent className="w-48" onCloseAutoFocus={keepFocusWhileNamingFolder}>
					{/* Archiving is the owner workspace's; a guest's archive would always be refused. */}
					<SessionRowMenuItems onArchive={session.cloud?.shared ? undefined : () => setArchiveOpen(true)} onRename={beginRename} session={session} />
				</ContextMenuContent>
			) : null}
		</ContextMenu>
	);
});

const SessionMessageAge = memo(function SessionMessageAge({ session, inline = false }: { session: WorkspaceSession; inline?: boolean }) {
	const { t } = useTranslation();
	const at = session.lastInteractionAt ?? session.lastUserMessageAt;
	if (!at) return null;

	return (
		<time
			className={cn(
				"flex min-w-0 shrink-0 items-center whitespace-nowrap font-sans text-caption tabular-nums text-muted-foreground",
				!inline && "absolute inset-y-0 right-2 z-[1] opacity-100 focus-visible-in-session-row:opacity-0",
			)}
			data-session-message-age=""
			dateTime={at}
			title={t("shell.lastMessageAt", { time: formatTimeCompact(at) })}
		>
			{formatTimeTerse(at)}
		</time>
	);
});

const SessionActions = memo(function SessionActions({
	session,
	active = false,
	isDragging,
	archiveOpen,
	onArchiveOpenChange,
	menuOpen,
	onMenuOpenChange: setMenuOpen,
	onKilled,
	onRename,
}: {
	session: WorkspaceSession;
	onRename?: () => void;
	/** The row menu is open. The row owns it: its buttons stay up while the pointer is in the menu, so the title keeps their room. */
	menuOpen: boolean;
	onMenuOpenChange: (open: boolean) => void;
	/** The row's session is the one on screen, which the archive shortcut acts on. */
	active?: boolean;
	isDragging: boolean;
	archiveOpen: boolean;
	onArchiveOpenChange: (open: boolean) => void;
	onKilled?: (session: WorkspaceSession) => void;
}) {
	const { t } = useTranslation();
	const mutations = useContext(SessionRowMutationsContext);
	const { detailed } = useContext(SessionRowDisplayContext);
	const isKilling = mutations?.killingSessionId === session.id;

	// The row used to archive on the bare click while the session page asked
	// first; both surfaces now open the same confirm before anything moves.
	const handleArchive = (event: React.MouseEvent) => {
		event.stopPropagation();
		onArchiveOpenChange(true);
	};

	const confirmArchive = ({ deleteArtifacts }: SessionArchiveChoice) => {
		onArchiveOpenChange(false);
		mutations?.terminateSession({ ...session, deleteArtifacts }, onKilled);
	};

	const pinned = session.isPinned === true;
	const pinButton = session.cloud?.shared ? null : (
		<Button
			size="icon-xs"
			variant="quiet"
			data-telemetry-id="sidebar.session_pin"
			aria-label={pinned ? t("shell.unpinSession") : t("shell.pinSession")}
			className={SESSION_ACTION_CLASS}
			onClick={(event) => {
				event.stopPropagation();
				pinned ? mutations?.unpinSession(session) : mutations?.pinSession(session);
			}}
			type="button"
		>
			{/* The same pin as a pinned project's unpin button. */}
			<Pin aria-hidden="true" />
		</Button>
	);

	return (
		<div
			// Detailed rows keep the time and the hover buttons on the title line.
			className={cn("pointer-events-none absolute right-0 top-0 z-chrome", detailed ? "top-1.25 h-5" : "bottom-0")}
			data-session-actions=""
			onPointerDown={stopOwnPointerDown}
		>
			<div
				className={cn(
					/* 1.3 — pin/kill appear on hover at once: opacity snaps without allocating a transform layer */
					ROW_ACTIONS_CLASS,
					menuOpen ? "pointer-events-auto opacity-100" : "opacity-0",
					!isDragging &&
						"focus-visible-in-session-row:pointer-events-auto focus-visible-in-session-row:opacity-100",
				)}
				data-session-action-buttons=""
			>
				{pinned || detailed ? null : pinButton}
				{/* Archiving is the owner workspace's; a guest's archive would always be refused. */}
				{session.cloud?.shared ? null : (
					<SessionArchiveDialog
						onConfirm={confirmArchive}
						onOpenChange={onArchiveOpenChange}
						open={archiveOpen}
						session={session}
						trigger={
							<Tooltip>
								<TooltipTrigger asChild>
									<span className="inline-flex">
										<Button
											size="icon-xs"
											variant="quiet"
											data-telemetry-id="sidebar.session_archive"
											aria-label={t("shell.archiveSession")}
											className={SESSION_ACTION_CLASS}
											disabled={isKilling}
											onClick={handleArchive}
											type="button"
										>
											<Archive aria-hidden="true" />
										</Button>
									</span>
								</TooltipTrigger>
								<TooltipContent side="top" shortcut={active ? "archive-session" : undefined}>{t("shell.archiveSession")}</TooltipContent>
							</Tooltip>
						}
					/>
				)}
				{/* A detailed row's last slot is the row menu (pin, rename, folders
				    and the rest), the same entries as right-clicking it. */}
				{detailed && onRename ? (
					<DropdownMenu modal={false} onOpenChange={setMenuOpen} open={menuOpen}>
						<DropdownMenuTrigger asChild>
							<Button
								size="icon-xs"
								variant="quiet"
								data-telemetry-id="sidebar.session_more"
								aria-label={t("shell.sessionActions")}
								className={SESSION_ACTION_CLASS}
								onClick={(event) => event.stopPropagation()}
								type="button"
							>
								<MoreHorizontal aria-hidden="true" />
							</Button>
						</DropdownMenuTrigger>
						{menuOpen ? (
							<DropdownMenuContent align="end" className="w-48" onClick={(event) => event.stopPropagation()}>
								<MenuKitContext.Provider value={dropdownMenuKit}>
									<SessionRowMenuItems onArchive={session.cloud?.shared ? undefined : () => onArchiveOpenChange(true)} onRename={onRename} session={session} />
								</MenuKitContext.Provider>
							</DropdownMenuContent>
						) : null}
					</DropdownMenu>
				) : null}
				{/* A pinned row keeps its pin in the last slot, where its resting
				    mark sits, so hovering adds archive beside it without moving it. */}
				{pinned && !detailed ? pinButton : null}
			</div>
			{/* A detailed row has no status mark, so what a pinned session needs outranks its resting pin. */}
			{pinned && !(detailed && getSessionRowIndicator(session)) ? <SessionPinMark /> : detailed ? null : <SessionMessageAge session={session} />}
		</div>
	);
});

/** A pinned row's resting mark, in the time's place: the same pin, at the same
 *  spot, as the hover bar's unpin button that replaces it. */
function SessionPinMark() {
	return (
		<span
			aria-hidden="true"
			className={cn(ROW_ACTIONS_CLASS, "z-[1] text-muted-foreground opacity-100 focus-visible-in-session-row:opacity-0")}
			data-session-pin-mark=""
		>
			<span className={cn(SESSION_ACTION_CLASS, "inline-flex size-control-sm items-center justify-center")}>
				<Pin />
			</span>
		</span>
	);
}

// Icon-rail variant for the collapsed sidebar.
function CloudSignInRailButton({ tabIndex }: { tabIndex: number }) {
	const { t } = useTranslation();
	const { configured, status, signIn } = useCloudSession();
	// Dev + loopback CP: open the local email/password dialog instead of WorkOS.
	const { available: localAuthAvailable } = useCloudLocalAuth();
	const openLocalSignIn = useLocalSignInDialogStore((s) => s.openDialog);
	const onSignIn = () => (localAuthAvailable ? openLocalSignIn() : signIn());
	if (!configured || status !== "unauthenticated") return null;

	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Pressable
					aria-label={t("shell.signIn")}
					data-ao-target="cloud-sign-in"
					className={FOOTER_RAIL_BUTTON_CLASS}
					onClick={onSignIn}
					tabIndex={tabIndex}
					type="button"
				>
					<NavRowHighlight />
					<span className="relative z-[1] grid place-items-center [&_svg]:size-icon-md">
						<LogIn aria-hidden="true" />
					</span>
				</Pressable>
			</TooltipTrigger>
			<TooltipContent side="right">{t("shell.signIn")}</TooltipContent>
		</Tooltip>
	);
}

/**
 * The bottom row's last button, holding everything about the app rather than
 * the sessions: the account, Settings, Usage, and the Mobile items (Connect
 * mobile, plus Stay Awake on macOS, since keeping the Mac awake is what lets the
 * phone reach it). Signed in to Orchestrator Cloud, the button is the avatar;
 * otherwise a person icon. A paused or failed Stay Awake badges the button so
 * the warning is not hidden inside the menu.
 */
function FooterAppMenu({
	onOpenSettings,
	onOpenUsage,
	tabIndex,
	usageActive,
}: {
	onOpenSettings: () => void;
	onOpenUsage: () => void;
	tabIndex: number;
	usageActive: boolean;
}) {
	const { t } = useTranslation();
	const { configured, session, status, signIn } = useCloudSession();
	// Dev + loopback CP: open the local email/password dialog instead of WorkOS.
	const { available: localAuthAvailable } = useCloudLocalAuth();
	const openLocalSignIn = useLocalSignInDialogStore((s) => s.openDialog);
	const { requestSignOut, signOutDialog } = useConfirmedCloudSignOut();
	const signedIn = configured && status === "authenticated";
	const canSignIn = configured && status === "unauthenticated";
	const label = signedIn ? t("shell.signedInAs", { email: session?.user.email ?? "Orchestrator Cloud" }) : t("shell.settings");

	return (
		// Sign in lives in this menu, so `ao app highlight cloud-sign-in` outlines it.
		<span className="inline-flex" data-ao-target="cloud-sign-in">
		<DropdownMenu>
			<Tooltip>
				<TooltipTrigger asChild>
					<DropdownMenuTrigger asChild>
						<Button
							aria-label={label}
							className="relative [&_svg]:size-icon-md"
							data-active={usageActive ? "true" : undefined}
							data-testid="footer-app-menu"
							size="icon-sm"
							tabIndex={tabIndex}
							type="button"
							variant="quiet"
						>
							{signedIn ? <AccountAvatar size="sm" user={session?.user} /> : <User aria-hidden="true" />}
						</Button>
					</DropdownMenuTrigger>
				</TooltipTrigger>
				<TooltipContent side="top">{signedIn ? accountName(session?.user) : t("shell.settings")}</TooltipContent>
			</Tooltip>
			<DropdownMenuContent side="top" align="end" sideOffset={8} collisionPadding={8} className="w-56" data-footer-app-menu="">
				{signedIn ? (
					<>
						<CloudAccountMenuHeader />
						<DropdownMenuSeparator />
					</>
				) : null}
				<DropdownMenuItem data-telemetry-id="sidebar.settings" onSelect={onOpenSettings}>
					<Settings aria-hidden="true" />
					{t("shell.settings")}
				</DropdownMenuItem>
				<DropdownMenuItem data-telemetry-id="sidebar.usage" onSelect={onOpenUsage}>
					<Gauge aria-hidden="true" />
					{t("usage.title")}
				</DropdownMenuItem>
				{signedIn || canSignIn ? <DropdownMenuSeparator /> : null}
				{signedIn ? (
					<DropdownMenuItem onSelect={requestSignOut} variant="destructive">
						<LogOut aria-hidden="true" />
						{t("shell.signOut")}
					</DropdownMenuItem>
				) : canSignIn ? (
					<DropdownMenuItem onSelect={() => (localAuthAvailable ? openLocalSignIn() : signIn())}>
						<LogIn aria-hidden="true" />
						{t("shell.signIn")}
					</DropdownMenuItem>
				) : null}
			</DropdownMenuContent>
			{signOutDialog}
		</DropdownMenu>
		</span>
	);
}

/** The account menu's header: avatar, name, plan and email. */
function CloudAccountMenuHeader() {
	const { session } = useCloudSession();
	// The plan badge is self-serve billing only; a contract org has no plan to show.
	const billing = useCloudBilling();
	const plan = billing.offering.selfServeBilling ? paidPlanBadge(billing.data) : null;
	const name = accountName(session?.user);
	const email = session?.user.email;
	return (
		<div className="flex items-center gap-2.5 px-2 py-1.5">
			<AccountAvatar size="lg" user={session?.user} />
			<div className="flex min-w-0 flex-1 flex-col leading-tight">
				<span className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-foreground">
					<span className="break-words">{name}</span>
					{plan ? (
						<span className="shrink-0 rounded-full bg-[var(--color-status-working)] px-1.5 text-caption font-medium leading-4 text-white">
							{plan}
						</span>
					) : null}
				</span>
				{email && email !== name ? (
					<span className="break-all text-caption text-muted-foreground">{email}</span>
				) : null}
			</div>
		</div>
	);
}

/**
 * The signed-in account's menu in the collapsed icon rail. The expanded
 * sidebar shows the same header in its bottom row's app menu.
 */
function CloudAccountMenuContent({ side, onSignOut }: { side: "top" | "right"; onSignOut: () => void }) {
	const { t } = useTranslation();
	return (
		<DropdownMenuContent side={side} align={side === "top" ? "start" : "end"} sideOffset={8} collisionPadding={8} className="w-56">
			<CloudAccountMenuHeader />
			<DropdownMenuSeparator />
			<DropdownMenuItem onSelect={onSignOut} variant="destructive">
				<LogOut aria-hidden="true" />
				{t("shell.signOut")}
			</DropdownMenuItem>
		</DropdownMenuContent>
	);
}

/**
 * Sign out of Orchestrator Cloud after a confirmation, as logging out of an
 * agent asks first. The dialog sits in the account menu's root, not its
 * content: the content unmounts as soon as the menu closes.
 */
function useConfirmedCloudSignOut() {
	const { t } = useTranslation();
	const { signOut } = useCloudSession();
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const confirm = () => {
		setBusy(true);
		setError(null);
		void signOut()
			.then(() => setOpen(false), (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
			.finally(() => setBusy(false));
	};
	const dialog = (
		<ConfirmDialog
			open={open}
			title={t("shell.signOutConfirmTitle")}
			description={t("shell.signOutConfirmDescription")}
			confirmLabel={t("shell.signOut")}
			destructive
			busy={busy}
			error={error}
			onConfirm={confirm}
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) setError(null);
			}}
		/>
	);
	return { requestSignOut: () => setOpen(true), signOutDialog: dialog };
}

/** The signed-in person's name, falling back to their email. */
function accountName(user: { displayName?: string; email?: string } | undefined): string {
	const display = user?.displayName?.trim();
	if (display && display !== user?.email) return display;
	return user?.email ?? "Orchestrator Cloud";
}

// Every account avatar shows the same picture, so one that loads tells the
// others to retry a load that failed: the footer's avatar lives as long as the
// window, and opening the account menu draws the picture again.
const accountAvatarLoads = new EventTarget();

/**
 * The profile picture from the sign-in provider, over the person's initials,
 * which stay while the picture loads and when it cannot. A failed load is
 * retried when the network comes back or another copy of the picture loads.
 */
function AccountAvatar({
	size = "md",
	user,
}: {
	size?: "md" | "sm" | "lg";
	user: { displayName?: string; email?: string; avatarUrl?: string } | undefined;
}) {
	const url = user?.avatarUrl;
	const [loadedUrl, setLoadedUrl] = useState<string>();
	const [failedUrl, setFailedUrl] = useState<string>();
	useEffect(() => {
		if (!failedUrl) return;
		const retry = () => setFailedUrl(undefined);
		window.addEventListener("online", retry);
		accountAvatarLoads.addEventListener(failedUrl, retry);
		return () => {
			window.removeEventListener("online", retry);
			accountAvatarLoads.removeEventListener(failedUrl, retry);
		};
	}, [failedUrl]);
	const sizeClass = size === "lg" ? "size-6" : size === "sm" ? "size-5" : "size-icon-sm";
	const showImage = Boolean(url) && failedUrl !== url;
	const loaded = showImage && loadedUrl === url;
	const markLoaded = (loadedSrc: string) => {
		setLoadedUrl(loadedSrc);
		accountAvatarLoads.dispatchEvent(new Event(loadedSrc));
	};
	const image = showImage && url ? (
		<img
			key={url}
			src={url}
			alt=""
			aria-hidden="true"
			referrerPolicy="no-referrer"
			className={cn(sizeClass, "shrink-0 rounded-full object-cover", !loaded && "invisible absolute inset-0")}
			onLoad={() => markLoaded(url)}
			onError={() => {
				setLoadedUrl(undefined);
				setFailedUrl(url);
			}}
			// A cached picture can finish before React attaches onLoad.
			ref={(node) => {
				if (node?.complete && node.naturalWidth > 0 && loadedUrl !== url) markLoaded(url);
			}}
		/>
	) : null;
	return (
		<span className="relative inline-grid shrink-0 place-items-center">
			{loaded ? null : <AccountInitials sizeClass={sizeClass} size={size} user={user} />}
			{image}
		</span>
	);
}

function AccountInitials({ size, sizeClass, user }: { size: "md" | "sm" | "lg"; sizeClass: string; user: { displayName?: string; email?: string } | undefined }) {
	const source = accountName(user);
	const initials = source.includes("@")
		? source.charAt(0).toUpperCase()
		: source.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part.charAt(0).toUpperCase()).join("");
	if (!initials) {
		return size === "lg" ? (
			<span aria-hidden="true" className="grid size-6 shrink-0 place-items-center rounded-full bg-[var(--color-bg-tertiary)] text-settings-label [&_svg]:size-icon-sm">
				<User />
			</span>
		) : <User aria-hidden="true" />;
	}
	return (
		<span aria-hidden="true" className={cn(sizeClass, "grid shrink-0 place-items-center rounded-full bg-[var(--color-bg-tertiary)] text-caption font-medium leading-none text-settings-label")}>
			{initials}
		</span>
	);
}

// Icon-rail variant for collapsed sidebar.
function CloudAccountRailButton({ tabIndex }: { tabIndex: number }) {
	const { t } = useTranslation();
	const { configured, session, status } = useCloudSession();
	const { requestSignOut, signOutDialog } = useConfirmedCloudSignOut();
	if (!configured || status !== "authenticated") return null;
	const label = t("shell.signedInAs", {
		email: session?.user.email ?? "Orchestrator Cloud",
	});

	return (
		<DropdownMenu>
			<Tooltip>
				<TooltipTrigger asChild>
					<DropdownMenuTrigger asChild>
						<Pressable
							aria-label={label}
							className={FOOTER_RAIL_BUTTON_CLASS}
							tabIndex={tabIndex}
							type="button"
						>
							<NavRowHighlight />
							<span className="relative z-[1] grid place-items-center [&_svg]:size-icon-md">
								<AccountAvatar user={session?.user} />
							</span>
						</Pressable>
					</DropdownMenuTrigger>
				</TooltipTrigger>
				<TooltipContent side="right">{label}</TooltipContent>
			</Tooltip>
			<CloudAccountMenuContent side="right" onSignOut={requestSignOut} />
			{signOutDialog}
		</DropdownMenu>
	);
}

/** Releases a section's initial cap. Sits below its section's scroller so the
 *  cap can never hide the control that lifts it. */
function ShowMoreRow({
	label,
	expanded,
	onClick,
	className,
}: {
	label: string;
	expanded: boolean;
	onClick: () => void;
	className?: string;
}) {
	const { t } = useTranslation();
	// One button that relabels in place: the label flips in the same frame as
	// the rows it reveals or hides, and keyboard focus stays on it.
	return (
		<Pressable
			aria-label={label}
			className={cn(
				SECTION_ROW_CLASS,
				NAV_ROW_HIGHLIGHT_HOST_CLASS,
				"mb-1 shrink-0 rounded-lg pl-1.5 text-left text-muted-foreground",
				className,
			)}
			onClick={onClick}
			type="button"
		>
			<NavRowHighlight />
			<span className="relative z-[1] truncate">{t(expanded ? "shell.showLess" : "shell.showMore")}</span>
		</Pressable>
	);
}

/** Search + Automations share this one row so their hover/focus/active treatment
 * (NavRowHighlight pill, foreground text, instant) cannot drift apart. */
function SidebarTopNavRow({
	active = false,
	disabled,
	icon,
	label,
	onClick,
	tooltip,
	trailing,
	trailingLabel,
	trailingTone,
	...triggerProps
}: Omit<React.ComponentProps<"button">, "children" | "onClick"> & {
	active?: boolean;
	disabled?: boolean;
	icon: ReactNode;
	label: string;
	/** Absent when the row is a menu trigger, which opens on its own. */
	onClick?: () => void;
	tooltip?: string;
	trailing?: string;
	/** Says what the trailing number counts, for assistive tech. */
	trailingLabel?: string;
	/** "unread": a count of things the person hasn't read, in the working blue. */
	trailingTone?: "unread" | "shortcut";
}) {
	return (
		<SidebarMenuButton
			{...triggerProps}
			aria-label={trailingLabel ? `${label}, ${trailingLabel}` : label}
			className={cn(
				NAV_ROW_CLASS,
				SIDEBAR_ROW_CLASS,
				NAV_ROW_HIGHLIGHT_HOST_CLASS,
				"transition-none",
				"group-data-[collapsible=icon]:size-control-board! group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:rounded-lg group-data-[collapsible=icon]:p-0!",
			)}
			aria-current={active ? "page" : undefined}
			disabled={disabled}
			isActive={active}
			onClick={onClick}
			tooltip={tooltip}
		>
			<NavRowHighlight active={active} />
			<span className="relative z-[1] inline-flex shrink-0 items-center justify-center">{icon}</span>
			<span className="sidebar-expanded-chrome relative z-[1] min-w-0 flex-1 truncate text-left group-data-[collapsible=icon]:hidden">
				{label}
			</span>
			{trailing ? (
				<span
					className={cn(
						"sidebar-expanded-chrome relative z-[1] ml-auto shrink-0 font-sans text-caption group-data-[collapsible=icon]:hidden",
						trailingTone === "unread" ? "font-medium text-status-working" : trailingTone === "shortcut" ? "text-muted-foreground" : "text-passive",
					)}
					data-trailing-tone={trailingTone}
				>
					{trailing}
				</span>
			) : null}
		</SidebarMenuButton>
	);
}

/**
 * Settings sections in place of the project tree while the settings page is
 * open, under a search field. While the field holds a query, the settings that
 * match it replace the sections; picking one opens its page and marks its row.
 */
function SettingsSidebarNav({ layer }: { layer: NonNullable<ReturnType<typeof useSettingsPage>> }) {
	const { t } = useTranslation();
	const { state, setOpen } = useSidebar();
	const { searchQuery: query, setSearchQuery: setQuery } = layer;
	const [selected, setSelected] = useState(0);
	const inputRef = useRef<HTMLInputElement>(null);
	const listId = useId();
	const searching = query.trim() !== "";
	const results = searching ? layer.search(query) : [];
	const selectedIndex = Math.min(selected, results.length - 1);
	const optionId = (index: number) => `${listId}-${index}`;
	const pick = (index: number) => {
		const result = results[index];
		if (!result) return;
		setSelected(index);
		layer.reveal(result);
	};
	const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
		if (event.nativeEvent.isComposing) return;
		// Escape is Settings' own: it clears a query first, wherever focus is.
		if ((event.key === "ArrowDown" || event.key === "ArrowUp") && results.length > 0) {
			event.preventDefault();
			setSelected((selectedIndex + (event.key === "ArrowDown" ? 1 : -1) + results.length) % results.length);
		} else if (event.key === "Enter" && results.length > 0) {
			event.preventDefault();
			pick(selectedIndex);
		}
	};
	useEffect(() => {
		if (selectedIndex >= 0) document.getElementById(`${listId}-${selectedIndex}`)?.scrollIntoView({ block: "nearest" });
	}, [listId, selectedIndex, query]);
	return (
		<>
			<div className="flex shrink-0 flex-col px-2 pb-1 group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:px-1.5">
				{state === "collapsed" ? (
					<SidebarMenu>
						<SidebarMenuItem>
							<SidebarTopNavRow
								icon={<Search aria-hidden="true" />}
								label={t("settings.searchPlaceholder")}
								onClick={() => {
									setOpen(true);
									requestAnimationFrame(() => inputRef.current?.focus());
								}}
								tooltip={t("settings.searchPlaceholder")}
							/>
						</SidebarMenuItem>
					</SidebarMenu>
				) : (
					// Starts below the 50px title-bar band, whose tint on macOS would cut off the field's top edge.
					<div className="relative mt-1">
						<Search aria-hidden="true" className="pointer-events-none absolute left-2 top-1/2 size-icon-sm -translate-y-1/2 text-muted-foreground" />
						<Input
							aria-activedescendant={searching && selectedIndex >= 0 ? optionId(selectedIndex) : undefined}
							aria-autocomplete="list"
							aria-controls={searching ? listId : undefined}
							aria-expanded={searching}
							aria-label={t("settings.searchPlaceholder")}
							className="h-control-md pl-7 [&::-webkit-search-cancel-button]:hidden"
							data-field="search"
							onChange={(event) => {
								setQuery(event.target.value);
								setSelected(0);
							}}
							onKeyDown={onKeyDown}
							placeholder={t("settings.searchPlaceholder")}
							ref={inputRef}
							role="combobox"
							spellCheck={false}
							type="search"
							value={query}
						/>
					</div>
				)}
			</div>
			<SidebarContent className="scrollbar-none gap-0 px-2" data-sidebar-settings-nav="">
				<SidebarGroup className="p-0">
					<SidebarGroupContent>
						{!searching ? (
							<SidebarMenu aria-label={t("settings.navSectionsAria")} className="gap-0.5" role="navigation">
								{layer.navItems.map(({ id, label, icon: Icon, active, disabled, onSelect }) => (
									<SidebarMenuItem key={id} data-ao-target={id === "harness" ? "settings-agents" : undefined}>
										<SidebarTopNavRow active={active} disabled={disabled} icon={<Icon aria-hidden="true" />} label={label} onClick={onSelect} tooltip={label} />
									</SidebarMenuItem>
								))}
							</SidebarMenu>
						) : results.length > 0 ? (
							<SidebarMenu aria-label={t("settings.searchResultsAria")} className="gap-0.5" id={listId} role="listbox">
								{results.map((result, index) => (
									<SidebarMenuItem key={result.id} role="presentation">
										<SettingsSearchResultRow id={optionId(index)} onSelect={() => pick(index)} result={result} selected={index === selectedIndex} />
									</SidebarMenuItem>
								))}
							</SidebarMenu>
						) : (
							<p className="px-2.5 py-2 text-sm text-muted-foreground" id={listId} role="status">
								{t("settings.searchNoResults")}
							</p>
						)}
					</SidebarGroupContent>
					<SettingsSaveStatus />
				</SidebarGroup>
			</SidebarContent>
		</>
	);
}

/** A Settings search hit, with the page it is on trailing when the hit is a single setting. */
function SettingsSearchResultRow({ id, onSelect, result, selected }: { id: string; onSelect: () => void; result: SettingsSearchResult; selected: boolean }) {
	const Icon = result.icon;
	return (
		<SidebarMenuButton
			aria-selected={selected}
			className={cn(NAV_ROW_CLASS, SIDEBAR_ROW_CLASS, NAV_ROW_HIGHLIGHT_HOST_CLASS, "transition-none")}
			data-active={selected}
			id={id}
			isActive={selected}
			onClick={onSelect}
			// Keeps focus in the field, so the arrows and Enter go on working after a click.
			onMouseDown={(event) => event.preventDefault()}
			role="option"
			tabIndex={-1}
		>
			<NavRowHighlight active={selected} />
			<span className="relative z-[1] inline-flex shrink-0 items-center justify-center"><Icon aria-hidden="true" /></span>
			<span className="relative z-[1] min-w-0 flex-1 truncate text-left">{result.title}</span>
			{result.focus ? <span className="relative z-[1] ml-auto max-w-[45%] shrink-0 truncate font-sans text-caption text-passive">{result.pageLabel}</span> : null}
		</SidebarMenuButton>
	);
}

function SidebarSearchButton({ onOpen }: { onOpen: () => void }) {
	const { t } = useTranslation();
	const { state } = useSidebar();
	const isCollapsed = state === "collapsed";
	const overrides = useKeybindingsStore((store) => store.overrides);
	const paletteBinding = effectiveShortcutBindings("command-palette", isMac, overrides)[0];
	const commandPaletteShortcutLabel = paletteBinding
		? shortcutBindingKeys(paletteBinding, isMac).join(isMac ? " " : "+")
		: "Unassigned";
	return (
		<SidebarMenuItem className="group-data-[collapsible=icon]:mb-0">
			<SidebarTopNavRow
				icon={<Search aria-hidden="true" />}
				label={t("shell.search")}
				onClick={() => {
					// Open on the microtask after this click rather than inside it: mounting
					// the palette dialog while this button's tooltip layer is still tearing
					// down from the same pointer sequence dismissed it immediately. The
					// "defers opening" test pins the deferral so it is not dropped as noise.
					queueMicrotask(onOpen);
				}}
				tooltip={isCollapsed ? t("shell.search") : undefined}
				trailing={commandPaletteShortcutLabel}
				trailingTone="shortcut"
			/>
		</SidebarMenuItem>
	);
}

function CreateProjectButton({
	existingProjectPaths,
	remoteHosts,
	onCreateRemoteProject,
	onInitializeRemoteProject,
	onCloneProject,
	onCreateProject,
	onInitializeProject,
	onOpenExistingProject,
}: Pick<SidebarProps, "onCloneProject" | "onCreateProject" | "onInitializeProject" | "onCreateRemoteProject" | "onInitializeRemoteProject" | "remoteHosts"> & {
	existingProjectPaths: readonly string[];
	onOpenExistingProject: (path: string) => void | Promise<void>;
}) {
	const { t } = useTranslation();
	// In Orchestrator V2 the "+" and ⌘N make a new orchestrator instead.
	const orchestratorMode = useOrchestratorMode();
	const newOrchestrator = useNewOrchestratorEntry(orchestratorMode === "v2");
	// Single CreateProjectFlow owner for the sidebar: the header "+" stays mounted
	// (CSS-hidden when collapsed) so it can own
	// openSignal for ⌘N on every shell route. The collapsed rail button below
	// reuses this flow via requestCreateProject().
	const createProjectNonce = useUiStore((state) => state.createProjectNonce);
	// Try Cloud (an in-app nudge) opens the same flow on its Cloud step.
	const createCloudProjectNonce = useUiStore((state) => state.createCloudProjectNonce);
	const cloudSourceSignal = useMemo(() => (createCloudProjectNonce > 0 ? { source: "cloud" as const, nonce: createCloudProjectNonce } : null), [createCloudProjectNonce]);
	// A drop is offered until a flow takes it: one made while Settings hid this
	// button opens once it is back, and a taken one is not replayed on remount.
	const folderDropRequest = useUiStore((state) =>
		state.folderDropRequest && state.folderDropRequest.nonce !== state.folderDropHandledNonce ? state.folderDropRequest : null);
	const consumeFolderDropRequest = useUiStore((state) => state.consumeFolderDropRequest);
	const requestNewTask = useUiStore((state) => state.requestNewTask);
	const [hostId, setHostId] = useState<string>();
	const host = remoteHosts?.find((candidate) => candidate.hostId === hostId);
	return (
		<>
		<CreateProjectFlow
			key={orchestratorMode}
			droppedPath={folderDropRequest}
			onDroppedPathHandled={consumeFolderDropRequest}
			existingProjectPaths={existingProjectPaths}
			remoteHosts={remoteHosts}
			hostId={hostId}
			hostLabel={host?.label ?? hostId}
			connected={!hostId || host?.status === "connected"}
			onSelectHost={setHostId}
			onDismiss={() => {
				setHostId(undefined);
				// Onboarding opens this flow for a new install; closing it with no
				// project is a signal for its funnel (FirstTaskFunnel).
				noteAddProjectClosed();
			}}
			mode="choose"
			onCloneProject={onCloneProject}
			onCreateProject={async (input) => {
				if (hostId) {
					await onCreateRemoteProject(hostId, input);
					setHostId(undefined);
				} else await onCreateProject(input);
			}}
			onCreateStandaloneAgent={() => requestNewTask(STANDALONE_WORKSPACE_ID, hostId)}
			onInitializeProject={(path) => hostId ? onInitializeRemoteProject(hostId, path) : onInitializeProject(path)}
			onOpenExistingProject={onOpenExistingProject}
			openSignal={orchestratorMode === "v2" ? undefined : createProjectNonce}
			sourceSignal={cloudSourceSignal}
		>
			{({ disabled, choosePath, label }) => (
				<Tooltip>
					<TooltipTrigger asChild>
						<span className="inline-flex">
							<Button
								size="icon-xs"
								variant="quiet"
								data-telemetry-id="sidebar.new_project"
								data-ao-target="add-project"
								aria-label={orchestratorMode === "v2" ? t("projectBots.create.title") : t("shell.newProject")}
								className={ROW_ACTION_BUTTON_CLASS}
								disabled={disabled}
								onClick={orchestratorMode === "v2" ? newOrchestrator.open : choosePath}
								type="button"
							>
									<Plus aria-hidden="true" />
							</Button>
						</span>
					</TooltipTrigger>
					<TooltipContent>{orchestratorMode === "v2" ? t("projectBots.create.title") : label}</TooltipContent>
				</Tooltip>
			)}
		</CreateProjectFlow>
		{newOrchestrator.dialog}
		</>
	);
}

function CreateProjectListItem() {
	const { t } = useTranslation();
	const requestCreateProject = useUiStore((state) => state.requestCreateProject);
	return (
		<SidebarMenuItem className="mb-px group-data-[collapsible=icon]:mb-0">
			<Tooltip>
				<TooltipTrigger asChild>
					<Button
						data-telemetry-id="sidebar.new_project"
								data-ao-target="add-project"
						aria-label={t("shell.newProject")}
						className="h-control-board w-full rounded-lg"
						onClick={() => requestCreateProject()}
						size="none"
						type="button"
						variant="quiet"
					>
						<Plus className="size-icon-sm" aria-hidden="true" />
					</Button>
				</TooltipTrigger>
				<TooltipContent side="right">{t("shell.newProject")}</TooltipContent>
			</Tooltip>
		</SidebarMenuItem>
	);
}
