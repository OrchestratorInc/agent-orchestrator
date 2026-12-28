import { CloudSuggestionSidebarBanner } from "./cloud-suggestions/CloudSuggestionSidebarBanner";
import { markNavRowPending, settleNavRowPending } from "../lib/optimistic-nav-row";
import { useTelemetrySurface } from "../lib/ui-usage-telemetry";
import { noteAddProjectClosed } from "./onboarding/FirstTaskFunnel";
import { useQueryClient } from "@tanstack/react-query";
import { projectAvatarKey, useProjectAvatars } from "../hooks/useProjectAvatars";
import { paidPlanBadge, useCloudBilling } from "../hooks/useCloudBilling";
import { useTranslation } from "react-i18next";
import { useNavigate, useParams, useRouter, useRouterState } from "@tanstack/react-router";
import {
	DndContext,
	KeyboardSensor,
	MeasuringStrategy,
	PointerSensor,
	closestCenter,
	useSensor,
	useSensors,
	type Modifier,
	type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import {
	Archive,
	ArrowRightLeft,
	CalendarClock,
	WandSparkles,
	ChevronRight,
	Copy,
	LayoutGrid,
	Layers,
	Package,
	Gauge,
	LogIn,
	LogOut,
	MoreVertical,
	PanelLeft,
	Pin,
	PinOff,
	Plus,
	Search,
	Settings,
	Smartphone,
	Trash2,
	TriangleAlert,
	User,
	ArrowLeft,
	Monitor,
	MessagesSquare,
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
	type MouseEvent,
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
	sortedWorkerSessions,
	isOrchestratorSession,
	sessionIsActive,
	resolveNextNavigationAfterSessionKill,
	sessionAgentExited,
	workerSessions,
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
import { isSessionTitleNaming } from "../lib/session-branch";
import { SessionContextMenuItems, useCopyToClipboard } from "./SessionContextMenuItems";
import { warmSessionArtifactPreviews } from "../lib/artifact-preview";
import { prefetchEditorHandoffState } from "../hooks/useEditorHandoff";
import { dropdownMenuKit, MenuEntries, MenuKitContext, useMenuKit, type MenuEntry } from "./menu-model";
import { nestStackedSessions, reorderById, type SidebarStackPlacement } from "../lib/sidebar-stack";
import { isArchivedSession } from "../lib/standalone-archive";
import { apiErrorCode, hasTrustedApiBaseUrl } from "../lib/api-client";
import { useEdgeFade } from "../hooks/useEdgeFade";
import { canResumeAgent, resumeAgentOnOpen, useCanResumeAgent } from "../hooks/useCanResumeAgent";
import { cloudSessionsQueryKey, sameActivityIgnoringClock, useRemoteWorkspaces, useWorkspaceQuery, workspaceQueryKey, workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { useMoveProject, useMoveTargets } from "../hooks/useMoveSession";
import type { MoveTarget } from "../lib/move-runner";
import { useUnreadCommentThreads } from "../hooks/useCommentThreads";
import { conversationQueryKey, conversationQueryOptions, refreshLocalConversationOnce, refreshRemoteConversationOnce, remoteConversationKeptCurrent } from "../hooks/useConversation";
import { prefetchSessionCard } from "../lib/prefetch-session-card";
import { useReadOrchestratorChatAhead } from "../hooks/useReadOrchestratorChatAhead";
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
import { showsSavedProject } from "../lib/sidebar-snapshot";
import { useUpdateStatus } from "../hooks/useUpdateStatus";
import { MAX_SESSION_DISPLAY_NAME_LEN, useSessionRename } from "../hooks/useSessionRename";
import { setSessionPreviewDragSuppressed, useSessionPreviewHover } from "../hooks/useSessionPreviewHover";
import { effectiveShortcutBindings, shortcutBindingKeys } from "../../shared/shortcuts";
import { wrappedInSeason } from "../../shared/wrapped";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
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
import { Button } from "./ui/button";
import { Pressable } from "./ui/pressable";
import { menuFocusReturnTarget } from "./ui/menu-focus";
import { Tooltip, TooltipContent, TooltipTrigger, openOnKeyboardFocusOnly } from "./ui/tooltip";
import { SharedProjectMark } from "./teams/SharedProjectMark";
import { CloudMark } from "./CloudMark";
import { ProjectIcon } from "./ProjectIcon";
import { OrchestratorIcon } from "./icons";
import { OrchestratorReplyIcon, orchestratorReplyLabel, ReplyBadge } from "./OrchestratorReplyIcon";
import { Badge } from "./ui/badge";
import { cn } from "../lib/utils";
import { recordManualWorkerOpen } from "../lib/session-management-telemetry";
import { captureRendererException } from "../lib/telemetry";
import { AwakeMenuItem, awakeNeedsAttention, useFooterStayAwake } from "./AwakeControl";
import { SidebarToastSlot } from "./SidebarToastSlot";
import { NotificationCenter } from "./NotificationCenter";
import { useNotificationsRevampEnabled } from "../lib/notifications-revamp";
import { SidebarHarnessUpdateBadge, SidebarHarnessUpdateRail } from "./SidebarHarnessUpdate";
import { FOOTER_RAIL_BUTTON_CLASS, SidebarUpdateRail, SidebarUpdateRow } from "./SidebarUpdate";
import { SettingsSaveStatus, useSettingsPage, type SettingsSearchResult } from "./SettingsDialog";
import { Input } from "./ui/input";
import { useUiStore } from "../stores/ui-store";
import { canLeaveSharedProject, useLeaveShareSupported } from "../lib/leave-share";
import { useSidebarOrderStore } from "../stores/sidebar-order-store";
import { useSessionImportStore } from "../stores/session-import-store";
import { isSessionUnread, sessionReadKey, useSessionReadStore, useSessionUnread } from "../stores/session-read-store";
import { orchestratorReplyKey, useOrchestratorReplyState, useOrchestratorReplyStore } from "../stores/orchestrator-reply-store";
import { useSidebarViewStore } from "../stores/sidebar-view-store";
import { isUrgentMarker, useSidebarGroup } from "../hooks/useSidebarGroup";
import { applyOrder, isPinnedWorker, pinnedFirst, splitGroupOrder } from "../lib/sidebar-order";
import { useKeybindingsStore } from "../stores/keybindings-store";
import { ConfirmDialog } from "./ConfirmDialog";
import { SessionArchiveDialog, type SessionArchiveChoice } from "./SessionArchiveDialog";
import { CreateProjectFlow, type CloneProjectInput, type CreateProjectInput } from "./CreateProjectFlow";
import { ResizeHandle } from "./ResizeHandle";
import { NAV_ROW_HIGHLIGHT_HOST_CLASS, NavRowHighlight } from "./NavRowHighlight";
import { observeWorkingRow, SESSION_MARKER_ICONS, SessionActivityGlyph, SessionMarkerIcon } from "./SessionMarkerGlyph";
import { BotMascot } from "./bots/BotMascot";
import { useNewOrchestratorEntry } from "./projectbots/NewOrchestratorOnboarding";
import { ProjectOrchestratorsRail, useOpenProjectBotView, useProjectBotViewActive, useProjectOrchestratorBot } from "./projectbots/ProjectBotsSidebar";
import { useOrchestratorMode } from "../hooks/useOrchestratorMode";
import { isMacPlatform } from "../lib/platform";
import { useCloudSession } from "../lib/cloud-session";
import type { SidebarSourceNotice } from "../hooks/useSidebarLists";
import { SidebarListsSkeleton, SidebarSourceNotices } from "./SidebarSourceNotices";
import type { RemoteHost } from "../hooks/useRemoteHosts";
import { projectNavigateTarget, sessionNavigateTarget } from "../lib/navigate-to-session";
import { isNewChatLocation, isNewChatPathname, openNewTask } from "../lib/open-new-task";
import { LOCAL_HOST, sessionUiKey } from "../lib/hosts";
import { hostsWithRepo, reposOnSeveralHosts, shortHostLabels } from "../lib/repo-hosts";
import { hostConnectionState, hostStatusText } from "../lib/remote-host-offline";
import { useConnectedHosts } from "../hooks/useHostConnection";
import { labelForHost } from "../lib/host-clients";
import { openPR } from "../lib/pr-tabs";
import { stopOwnPointerDown } from "../lib/row-actions-events";
import { liftSidebarSession } from "../lib/reference-drag";
import { focusShownSessionPane } from "../lib/session-pane-target";
import { SortableDropLine, type SortableDropOrder } from "./SortableDropLine";
import { prefetchWrapped } from "./wrapped/prefetch";
import { hideDropLine, showDropLine } from "@aoagents/product-ui";
import { RemoteHostsSection } from "./RemoteHostsSection";

// macOS paints framed chrome: the fixed TitlebarNav cluster carries the
// sidebar toggle + history arrows above this surface. Windows and Linux hang the
// sidebar under WindowTitlebar.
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

// The footer's icon buttons (account, Usage, Mobile, Settings): the quiet
// Button at 30px, a step larger than the topbar's 28px icon-sm so the bottom
// bar reads. Paired with size="none", since the size scale has no 30px step.
const FOOTER_ICON_BUTTON_SIZE = "size-7.5 text-sidebar-foreground";

// Top-of-sidebar rows (Search, Automations, Artifacts) and project rows:
// 34px row with 10px inset, 10px icon gap, and 16px icons for crisp legibility.
const SIDEBAR_ROW_CLASS = "h-8.5 gap-2.5 [&_svg]:size-icon-md";

/** A project tree row's pill starts after the rail's arm; this keeps the
 *  indent left of the pill pressable, so the row's hit target never shrinks. */
const TREE_ROW_HIT_CLASS = "before:absolute before:inset-y-0 before:right-full before:w-(--tree-indent) before:content-['']";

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
export const sessionDndId = (projectId: string) => `sidebar-sessions-${projectId}`;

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

const SESSION_LIST_MEASURING = {
	droppable: { strategy: MeasuringStrategy.BeforeDragging },
};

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



/** How the sidebar collapses. It collapses to a "rail" of the nav buttons while
 *  the lists fade away. Only the unused "icon" mode shows a rail where every
 *  list must be fully open; "offcanvas" slides the whole sidebar away, and its
 *  lists must keep their open/closed and Show more state while it is hidden. */
// Asserted rather than annotated: an annotation narrows to "rail" inside the
// memoized Sidebar, and the other branches would no longer typecheck.
const SIDEBAR_COLLAPSIBLE = "rail" as "offcanvas" | "icon" | "rail";
export const SIDEBAR_DEFAULT_WIDTH = 240;
/** Floor/ceiling for sidebar resize — pass the same values to useResizable. */
export const SIDEBAR_MIN_WIDTH = 200;
export const SIDEBAR_MAX_WIDTH = 420;
const SIDEBAR_BRAND_TRAILING_GAP = 12;
/** Narrowest the sidebar may get: SIDEBAR_MIN_WIDTH, widened to show the whole
 *  brand label. Measured, because the label's left edge moves with window zoom
 *  (the traffic-light reserve is divided by the zoom factor) and native
 *  fullscreen (no reserve). The label alone fits in less than the footer's
 *  Settings row needs, so never go below SIDEBAR_MIN_WIDTH. */
function sidebarMinWidthKey(brand: HTMLElement): string {
	const root = document.documentElement;
	const shellFullscreen = document.querySelector(".app-shell-root")?.classList.contains("native-fullscreen") ? "1" : "0";
	const navClass = brand.closest('[data-slot="titlebar-nav"]')?.className ?? "";
	const brandHidden = brand.closest('[data-slot="titlebar-brand"]')?.getAttribute("aria-hidden") ?? "";
	return `${root.style.getPropertyValue("--ao-window-zoom")}|${root.dataset.nativeFullscreen ?? ""}|${shellFullscreen}|${navClass}|${brandHidden}`;
}

function measureSidebarMinWidth(
	cacheRef: { current: { key: string; brand: HTMLElement; value: number; viewportWidth: number; viewportHeight: number } | null },
): number {
	const viewportWidth = window.innerWidth;
	const viewportHeight = window.innerHeight;
	const cached = cacheRef.current;
	if (
		cached &&
		cached.brand.isConnected &&
		(cached.viewportWidth !== viewportWidth || cached.viewportHeight !== viewportHeight) &&
		cached.key === sidebarMinWidthKey(cached.brand)
	) {
		cached.viewportWidth = viewportWidth;
		cached.viewportHeight = viewportHeight;
		return cached.value;
	}
	const brand = Array.from(document.querySelectorAll<HTMLElement>("[data-sidebar-brand]")).find(
		(el) => el.getBoundingClientRect().width > 0,
	);
	const label = brand?.querySelector<HTMLElement>("[data-brand-label]");
	if (!brand || !label) {
		cacheRef.current = null;
		return SIDEBAR_MIN_WIDTH;
	}
	// Measure the label's natural width (its scrollWidth), not its painted width:
	// the titlebar clips the label to the sidebar, so the painted width would
	// shrink the floor to whatever the sidebar already is.
	// +1px of slack: scrollWidth is rounded, and a fractional label width would
	// otherwise clip the last letter at exactly the floor.
	const fit = Math.ceil(label.getBoundingClientRect().left + label.scrollWidth + SIDEBAR_BRAND_TRAILING_GAP + 1);
	const value = Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, fit));
	cacheRef.current = { key: sidebarMinWidthKey(brand), brand, value, viewportWidth, viewportHeight };
	return value;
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
		<div className={`relative min-h-0 [--edge-fade-size:var(--space-4)] [--edge-fade-surface:var(--sidebar)] ${wrapperClassName ?? ""}`}>
			<div ref={scrollerRef} className={`edge-fade edge-fade--surface ${className}`} data-sidebar-section-scroller="" data-testid={testId} style={style}>
				{children}
			</div>
			<span aria-hidden="true" className="edge-fade-cap edge-fade-cap--start" />
			<span aria-hidden="true" className="edge-fade-cap edge-fade-cap--end" />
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

const collapsedRemoteProjectsStorageKey = "ao.sidebar.collapsed-remote-projects";

function readCollapsedRemoteProjects(): ReadonlySet<string> {
	if (typeof window === "undefined" || !window.localStorage) return new Set();
	try {
		const value: unknown = JSON.parse(window.localStorage.getItem(collapsedRemoteProjectsStorageKey) ?? "null");
		return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
	} catch {
		return new Set();
	}
}

function writeCollapsedRemoteProjects(keys: ReadonlySet<string>) {
	window.localStorage?.setItem(collapsedRemoteProjectsStorageKey, JSON.stringify([...keys]));
}

const sectionsStorageKey = "ao.sidebar.sections";
type SidebarSection = "projects" | "scratchpad";

/** Saved open state per section. A missing entry means open. */
function readSectionsOpen(): Record<SidebarSection, boolean> {
	const open = { projects: true, scratchpad: true };
	if (typeof window === "undefined" || !window.localStorage) return open;
	try {
		const saved: unknown = JSON.parse(window.localStorage.getItem(sectionsStorageKey) ?? "null");
		if (saved && typeof saved === "object") {
			for (const key of Object.keys(open) as SidebarSection[]) {
				if ((saved as Record<string, unknown>)[key] === false) open[key] = false;
			}
		}
	} catch {}
	return open;
}

function saveSectionOpen(section: SidebarSection, open: boolean) {
	try {
		window.localStorage?.setItem(sectionsStorageKey, JSON.stringify({ ...readSectionsOpen(), [section]: open }));
	} catch {}
}

type SidebarProps = {
	underTopbar?: boolean;
	/** Chrome height to clear when underTopbar is set. Defaults to --size-toolbar. */
	topbarOffset?: "toolbar" | "titlebar" | "trafficLights" | "session";
	workspaceError?: string;
	/** Nothing is known of the lists yet. */
	loading?: boolean;
	sourceNotices?: readonly SidebarSourceNotice[];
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
	const goWrapped = useCallback(() => void navigate({ to: "/wrapped" }), [navigate]);
	const goThreads = useCallback(() => void navigate({ to: "/threads" }), [navigate]);
	const goUsage = useCallback(() => void navigate({ to: "/usage" }), [navigate]);
	const goStandaloneBoard = useCallback(() => void navigate({ to: "/sessions" }), [navigate]);
	const goGlobalSettings = useCallback(() => openGlobalSettings(), [openGlobalSettings]);
	// Asking to connect a phone is the consent to turn Connect Mobile on, so the code starts preparing at once.
	const goConnectMobile = useCallback(() => openGlobalSettings("mobile", { startPairing: true }), [openGlobalSettings]);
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
		isWrapped: pathname === "/wrapped",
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
		goWrapped,
		goThreads,
		goUsage,
		goStandaloneBoard,
		// Settings is a modal — open it in place so the current page (session
		// terminal, board, etc.) stays underneath.
		goGlobalSettings,
		goConnectMobile,
		goSettings,
		goProject,
		goSession,
	}), [goArtifacts, goWrapped, goAutomations, goThreads, goUsage, goConnectMobile, goGlobalSettings, goHome, goProject, goSession, goSettings, goStandaloneBoard, params.hostId, params.projectId, params.sessionId, pathname]);
}

// The sidebar's resize line traces the center panel's left border, wherever its inset puts it.
const centerPanelEdge = () => document.querySelector(".center-panel-surface");

// A row flags only what the user has something to do about, a spinner while
// its agent works (ahead of any marker), and otherwise a quiet dot. A marker that appears after the row is on screen pops in once; one already
// there on mount does not.
export function SessionStatusDot({ session, indicator }: {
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

export {
	resolveNextNavigationAfterSessionKill,
	type NextSessionNavigation,
} from "../types/workspace";

// Built on shadcn's sidebar primitives (components/ui/sidebar): the provider in
// _shell owns the persistent open state. Collapsed sidebars move fully off-canvas.
// Memoized: the shell re-renders several times per route change, and each
// sidebar render reaches every project row's presence wrapper and footer.
type SessionRowMutations = {
	pinSession: (session: WorkspaceSession) => void;
	unpinSession: (session: WorkspaceSession) => void;
	terminateSession: (session: WorkspaceSession & { deleteArtifacts?: boolean }, onKilled?: (session: WorkspaceSession) => void) => void;
	killingSessionKey: string | null;
};

const SessionRowMutationsContext = createContext<SessionRowMutations | null>(null);

const NO_SOURCE_NOTICES: readonly SidebarSourceNotice[] = [];

export const Sidebar = memo(function Sidebar({
	underTopbar = true,
	topbarOffset = "toolbar",
	workspaceError,
	loading = false,
	sourceNotices = NO_SOURCE_NOTICES,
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
	// A machine's own section already says it is away or could not be read.
	const unshownNotices = useMemo(
		() => sourceNotices.filter((notice) => !notice.hostId || (notice.state === "pending" && remoteHosts.some((host) => host.hostId === notice.hostId && host.status === "connected"))),
		[remoteHosts, sourceNotices],
	);
	const rowsHidden = Boolean(workspaceError) && workspaces.length === 0;
	const { t } = useTranslation();
	const remoteNavigate = useNavigate();
	const selection = useSelection();
	const { isMobile, state, setOpen, toggleSidebar } = useSidebar();
	const isCollapsed = state === "collapsed";
	const notificationsRevamp = useNotificationsRevampEnabled();
	const footerBell = !notificationsRevamp || isMobile || isCollapsed ? null : <NotificationCenter className={FOOTER_ICON_BUTTON_SIZE} placement="footer" size="none" />;
	const railBell = notificationsRevamp && !isMobile && isCollapsed ? <NotificationCenter placement="rail" /> : null;
	const collapsible = SIDEBAR_COLLAPSIBLE;
	// List behavior (force-open sections, lifted Show more caps) belongs to the
	// icon rail only; toggling an offcanvas sidebar must not change any list.
	const isIconRail = isCollapsed && collapsible === "icon";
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
	const [collapsedRemoteProjects, setCollapsedRemoteProjects] = useState<ReadonlySet<string>>(readCollapsedRemoteProjects);
	// Remote rows get handlers with a permanent identity, so a row redraws only
	// when its own project, host label or slice of the route changes. Built
	// inline, they made every remote row and its sessions redraw on each sidebar
	// render, which an offline machine's retries caused every few seconds.
	const openRemoteProject = useLatestCallback(onOpenRemoteProject);
	const openRemoteOrchestrator = useLatestCallback(onOpenRemoteOrchestrator);
	const configureRemoteProject = useLatestCallback(onConfigureRemoteProject);
	const removeRemoteProject = useLatestCallback(onRemoveRemoteProject);
	const toggleRemoteProject = useCallback((projectKey: string) => setCollapsedRemoteProjects((previous) => {
		const next = new Set(previous);
		next.has(projectKey) ? next.delete(projectKey) : next.add(projectKey);
		writeCollapsedRemoteProjects(next);
		return next;
	}), []);
	const orchestratorMode = useOrchestratorMode();
	const combineProjects = useSidebarViewStore((state) => state.combineProjects);
	const setCombineProjects = useSidebarViewStore((state) => state.setCombineProjects);
	const reposAcrossHosts = useMemo(() => {
		if (orchestratorMode === "v2") return [];
		return reposOnSeveralHosts(workspaces, remoteHosts.flatMap((host) => host.failureReason === "unauthorized" ? [] : remoteWorkspaces.filter((workspace) => workspace.hostId === host.hostId)));
	}, [orchestratorMode, remoteHosts, remoteWorkspaces, workspaces]);
	const combined = combineProjects && !workspaceError && reposAcrossHosts.length > 0;
	const hostLabels = useMemo(() => shortHostLabels(remoteHosts), [remoteHosts]);
	const { machinesOf, combinedInto } = useMemo(() => {
		const machinesOf = new Map<string, ProjectMachine[]>();
		const combinedInto = new Map<string, WorkspaceSummary>();
		for (const projects of combined ? reposAcrossHosts : []) {
			machinesOf.set(sessionUiKey(projects[0].id, projects[0].hostId), projects.map((workspace) => {
				const host = remoteHosts.find((candidate) => candidate.hostId === workspace.hostId);
				const connection = host ? hostConnectionState(host, true) : "connected";
				return {
					workspace,
					label: workspace.hostId ? hostLabels.get(workspace.hostId) ?? workspace.hostId : t("remote.thisComputer"),
					status: connection === "unreachable" ? t("remote.offline") : hostStatusText(connection, "", t),
				};
			}));
			for (const workspace of projects.slice(1)) combinedInto.set(sessionUiKey(workspace.id, workspace.hostId), projects[0]);
		}
		return { machinesOf, combinedInto };
	}, [combined, hostLabels, remoteHosts, reposAcrossHosts, t]);
	const remoteAvatars = useProjectAvatars(remoteWorkspaces);
	const removeProject = useLatestCallback(onRemoveProject);
	const renderMachine = useCallback((machine: ProjectMachine, selection: Selection) => {
		const { workspace } = machine;
		if (!workspace.hostId) {
			return <ProjectItem
				key={workspace.id}
				machine={machine}
				workspace={workspace}
				expanded={false}
				selection={selection}
				consumeDragClick={noDragClick}
				onToggle={noProjectDrag}
				onRemoveProject={removeProject}
				onProjectDragStart={noProjectDrag}
				onProjectDragEnd={noProjectDrag}
				onProjectDragOver={noProjectDrag}
				onProjectDrop={noProjectDrag}
			/>;
		}
		return <RemoteProjectItem
			key={sessionUiKey(workspace.id, workspace.hostId)}
			machine={machine}
			hostId={workspace.hostId}
			hostLabel={machine.label}
			workspace={workspace}
			selection={selection}
			expanded={false}
			navigate={remoteNavigate}
			onOpenProject={openRemoteProject}
			onOpenOrchestrator={openRemoteOrchestrator}
			onConfigureProject={configureRemoteProject}
			onRemoveProject={removeRemoteProject}
			onToggle={noProjectDrag}
		/>;
	}, [configureRemoteProject, openRemoteOrchestrator, openRemoteProject, remoteNavigate, removeProject, removeRemoteProject]);
	const renderRemoteProject = useCallback((host: RemoteHost, workspace: WorkspaceSummary) => (
		<RemoteProjectItem
			key={sessionUiKey(workspace.id, host.hostId)}
			machines={machinesOf.get(sessionUiKey(workspace.id, host.hostId))}
			renderMachine={machinesOf.has(sessionUiKey(workspace.id, host.hostId)) ? renderMachine : undefined}
			quietHost={combined}
			hostId={host.hostId}
			hostLabel={combined ? hostLabels.get(host.hostId) ?? host.label : host.label}
			avatarUrl={remoteAvatars.get(projectAvatarKey(workspace))}
			workspace={workspace}
			selection={selection}
			expanded={!collapsedRemoteProjects.has(sessionUiKey(workspace.id, host.hostId))}
			navigate={remoteNavigate}
			onOpenProject={openRemoteProject}
			onOpenOrchestrator={openRemoteOrchestrator}
			onConfigureProject={configureRemoteProject}
			onRemoveProject={removeRemoteProject}
			onToggle={toggleRemoteProject}
		/>
	), [collapsedRemoteProjects, combined, configureRemoteProject, hostLabels, machinesOf, openRemoteOrchestrator, openRemoteProject, remoteAvatars, remoteNavigate, removeRemoteProject, renderMachine, selection, toggleRemoteProject]);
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
	// Section disclosure: every section header collapses its own body.
	// Header clicks are saved. Opening a section to reveal the active session is not.
	const [projectsOpen, setProjectsOpen] = useState(() => readSectionsOpen().projects);
	const [scratchpadOpen, setScratchpadOpen] = useState(() => readSectionsOpen().scratchpad);
	const toggleSection = (section: SidebarSection, open: boolean, setOpen: (open: boolean) => void) => {
		setOpen(!open);
		saveSectionOpen(section, !open);
	};

	// Keyboard navigation (⌘⇧[ / ⌘⇧], ⌘1-9, attention jumps) can land on a row
	// that is scrolled out, in a collapsed project or inside a closed section.
	// Open whatever hides the active session, then scroll its row into view.
	// Only a change of session triggers this, so a project the user collapses
	// while staying on a session is left alone.
	const activeSessionKey = selection.activeSessionId ?? (selection.activeRemoteSessionId && sessionUiKey(selection.activeRemoteSessionId, selection.activeRemoteHostId));
	const activeCombinedRow = selection.activeRemoteProjectId && combinedInto.get(sessionUiKey(selection.activeRemoteProjectId, selection.activeRemoteHostId))?.id;
	const activeProjectKey = selection.activeProjectId;
	// A project row's Orchestrator button opens its chat without touching the
	// project's disclosure, so the reveal below must not expand the project for
	// the chat that button opened. Cleared by the next session change either way.
	const orchestratorButtonSessionId = useRef<string | null>(null);
	const noteOrchestratorButtonOpen = useLatestCallback((sessionId: string) => {
		orchestratorButtonSessionId.current = sessionId;
	});
	const expandProject = (projectId: string) => setExpandedIds((prev) => {
		if (prev.has(projectId)) return prev;
		const next = new Set(prev);
		next.add(projectId);
		window.localStorage?.setItem(expandedProjectsStorageKey, JSON.stringify([...next]));
		return next;
	});
	// A remote project keeps its own collapse state. Open it for a worker row;
	// an orchestrator has no row, so its project stays as the user left it.
	const openActiveRemoteProject = useLatestCallback(() => {
		const remoteHostId = selection.activeRemoteHostId;
		const remoteProjectId = selection.activeRemoteProjectId;
		if (!remoteHostId || !remoteProjectId) return true;
		const remoteSession = remoteWorkspaces
			.find((workspace) => workspace.hostId === remoteHostId && workspace.id === remoteProjectId)
			?.sessions.find((session) => session.id === selection.activeRemoteSessionId);
		if (!remoteSession) return false;
		if (isOrchestratorSession(remoteSession)) return true;
		const row = combinedInto.get(sessionUiKey(remoteProjectId, remoteHostId));
		if (row && !row.hostId) {
			expandProject(row.id);
			return true;
		}
		const remoteKey = row ? sessionUiKey(row.id, row.hostId) : sessionUiKey(remoteProjectId, remoteHostId);
		setCollapsedRemoteProjects((prev) => {
			if (!prev.has(remoteKey)) return prev;
			const next = new Set(prev);
			next.delete(remoteKey);
			writeCollapsedRemoteProjects(next);
			return next;
		});
		return true;
	});
	const pendingRemoteReveal = useRef<string | null>(null);
	useEffect(() => {
		const openedFromOrchestratorButton = orchestratorButtonSessionId.current === activeSessionKey;
		orchestratorButtonSessionId.current = null;
		if (!activeSessionKey || isCollapsed) return;
		if (activeProjectKey && !openedFromOrchestratorButton) expandProject(activeProjectKey);
		pendingRemoteReveal.current = openActiveRemoteProject() ? null : activeSessionKey;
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
			// Not rendered yet: its section may be closed. Open only the sections
			// that hold it, once, then retry. An orchestrator has no row (its
			// button sits on the project row), so it must not open Scratchpad.
			if (attempts === 0) {
				if (standaloneWorkspace.sessions.some((session) => session.id === activeSessionKey)) {
					setScratchpadOpen(true);
				} else {
					setProjectsOpen(true);
				}
			}
			if (attempts++ < 3) frame = requestAnimationFrame(reveal);
		};
		frame = requestAnimationFrame(() => requestAnimationFrame(reveal));
		return () => cancelAnimationFrame(frame);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [activeSessionKey]);
	useEffect(() => {
		if (!pendingRemoteReveal.current || pendingRemoteReveal.current !== activeSessionKey) return;
		if (openActiveRemoteProject()) pendingRemoteReveal.current = null;
	}, [activeSessionKey, openActiveRemoteProject, remoteWorkspaces]);
	useEffect(() => {
		if (activeCombinedRow) openActiveRemoteProject();
	}, [activeCombinedRow, openActiveRemoteProject]);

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
	const sidebarMinWidthCacheRef = useRef<{ key: string; brand: HTMLElement; value: number; viewportWidth: number; viewportHeight: number } | null>(null);
	const getSidebarMinWidth = useCallback(() => measureSidebarMinWidth(sidebarMinWidthCacheRef), []);
	const {
		onPointerDown: onResizePointerDown,
		onCollapsedPointerDown: onCollapsedResizePointerDown,
		onDoubleClick: onResizeDoubleClick,
	} = useResizable({
		cssVar: "--ao-sidebar-w",
		getCssTargets: getResizeTargets,
		storageKey: "ao-sidebar-w",
		defaultWidth: SIDEBAR_DEFAULT_WIDTH,
		min: getSidebarMinWidth,
		cacheMinDuringDrag: true,
		max: SIDEBAR_MAX_WIDTH,
		edge: "right",
		reclampOnWindowResize: true,
		onExpand: () => setOpen(true),
	});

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
	const listedRemoteWorkspaces = useMemo(
		() => combinedInto.size ? remoteWorkspaces.filter((workspace) => !combinedInto.has(sessionUiKey(workspace.id, workspace.hostId))) : remoteWorkspaces,
		[combinedInto, remoteWorkspaces],
	);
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
		(count, workspace, index) => (machinesOf.get(workspace.id)?.flatMap((machine) => machine.workspace.sessions) ?? workspace.sessions)
			.some((session) => isPinnedWorker(session) && session.isTerminated !== true) ? index + 1 : count,
		0,
	)), [machinesOf, projectWorkspaces]);
	const {
		listed: visibleWorkspaces,
		hiddenCount: hiddenProjectCount,
		showAll: showAllProjects,
		toggleShowAll: toggleShowAllProjects,
	} = useShowMoreCap(
		projectWorkspaces,
		projectLimit,
		selection.activeProjectId ?? activeCombinedRow,
		isIconRail,
	);
	const projectContentOpen = (projectWorkspaces.length > 0 || remoteHosts.length > 0) && (projectsOpen || isIconRail);
	const projectIds = useMemo(
		() => projectWorkspaces.map((workspace) => workspace.id),
		[projectWorkspaces],
	);
	const projectDragClickGuard = usePostDragClickGuard();
	// Keep active drag state, dragged element and row geometry cache in refs so
	// dragstart/dragover/dragend cause zero React re-renders of Sidebar.
	const draggingProjectIdRef = useRef<string | null>(null);
	const draggingProjectRowRef = useRef<HTMLElement | null>(null);
	const projectDropTargetRef = useRef<{ overId: string; placement: ProjectDropPlacement } | null>(null);
	const projectMenuRef = useRef<HTMLUListElement | null>(null);
	const projectDragGeometryRef = useRef<{
		scroller: Element | null;
		startScrollTop: number;
		rows: Array<{ id: string; top: number; height: number }>;
	} | null>(null);
	const projectDragObserverRef = useRef<ResizeObserver | null>(null);

	const captureProjectDragGeometry = useCallback((menu: HTMLElement) => {
		const scroller = menu.closest("[data-sidebar-scroller]") ?? menu.parentElement;
		const rowEls = Array.from(menu.querySelectorAll<HTMLElement>(":scope > [data-project-drop-target]"));
		const next = {
			scroller,
			startScrollTop: scroller?.scrollTop ?? 0,
			rows: rowEls.map((el) => {
				const rect = el.getBoundingClientRect();
				return {
					id: el.dataset.projectId ?? "",
					top: rect.top,
					height: rect.height,
				};
			}),
		};
		projectDragGeometryRef.current = next;
		return next;
	}, []);

	const clearProjectDropIndicator = useCallback(() => {
		if (!projectDropTargetRef.current) return;
		projectDropTargetRef.current = null;
		hideDropLine();
	}, []);

	const handleProjectDragStart = useCallback((event: ReactDragEvent<HTMLElement>, projectId: string) => {
		if (!projectIds.includes(projectId)) return;
		event.dataTransfer.effectAllowed = "move";
		// Some engines refuse to begin a drag unless the transfer carries data.
		event.dataTransfer.setData("text/plain", projectId);
		if (EMPTY_DRAG_IMAGE) event.dataTransfer.setDragImage(EMPTY_DRAG_IMAGE, 0, 0);
		draggingProjectIdRef.current = projectId;
		projectDropTargetRef.current = null;
		setSessionPreviewDragSuppressed(true);
		const draggedLi = event.currentTarget.closest<HTMLElement>("[data-project-drop-target]");
		if (draggedLi) {
			draggedLi.dataset.dragging = "true";
			draggingProjectRowRef.current = draggedLi;
		}
		const menu = projectMenuRef.current;
		if (menu) {
			menu.dataset.projectDragging = "true";
			captureProjectDragGeometry(menu);
			projectDragObserverRef.current?.disconnect();
			if (typeof ResizeObserver !== "undefined") {
				let observedInitial = false;
				const observer = new ResizeObserver(() => {
					// Skip the initial observation callback right after attach; invalidate on subsequent layout shifts.
					if (!observedInitial) {
						observedInitial = true;
						return;
					}
					projectDragGeometryRef.current = null;
					clearProjectDropIndicator();
				});
				observer.observe(menu);
				projectDragObserverRef.current = observer;
			}
		}
	}, [captureProjectDragGeometry, clearProjectDropIndicator, projectIds]);

	const handleProjectDragEnd = useCallback(() => {
		const projectId = draggingProjectIdRef.current;
		if (projectId) projectDragClickGuard.markDragEnded(projectId);
		draggingProjectIdRef.current = null;
		projectDragGeometryRef.current = null;
		projectDragObserverRef.current?.disconnect();
		projectDragObserverRef.current = null;
		setSessionPreviewDragSuppressed(false);
		if (draggingProjectRowRef.current) {
			delete draggingProjectRowRef.current.dataset.dragging;
			draggingProjectRowRef.current = null;
		}
		delete projectMenuRef.current?.dataset.projectDragging;
		clearProjectDropIndicator();
	}, [clearProjectDropIndicator, projectDragClickGuard]);

	const projectIdsKey = projectIds.join("\u0000");
	useEffect(() => {
		if (!draggingProjectIdRef.current) return;
		projectDragGeometryRef.current = null;
		clearProjectDropIndicator();
	}, [clearProjectDropIndicator, projectIdsKey]);

	useEffect(() => () => {
		projectDragObserverRef.current?.disconnect();
		projectDragObserverRef.current = null;
		if (draggingProjectIdRef.current) setSessionPreviewDragSuppressed(false);
	}, []);

	const handleProjectDragOver = useCallback((event: ReactDragEvent<HTMLElement>, overId: string) => {
		const activeId = draggingProjectIdRef.current;
		if (!activeId || activeId === overId) {
			clearProjectDropIndicator();
			return;
		}
		let cache = projectDragGeometryRef.current;
		if (!cache && projectMenuRef.current) {
			cache = captureProjectDragGeometry(projectMenuRef.current);
		}
		const cachedIdx = cache ? cache.rows.findIndex((candidate) => candidate.id === overId) : -1;
		const cachedRow = cachedIdx >= 0 ? cache!.rows[cachedIdx] : null;
		let placement: ProjectDropPlacement;
		if (cachedRow && cachedRow.height > 0) {
			const scrollDelta = (cache!.scroller?.scrollTop ?? 0) - cache!.startScrollTop;
			const visualTop = cachedRow.top - scrollDelta;
			placement = event.clientY <= visualTop + cachedRow.height / 2 ? "before" : "after";
		} else {
			const rect = event.currentTarget.getBoundingClientRect();
			placement = event.clientY <= rect.top + rect.height / 2 ? "before" : "after";
		}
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
		showDropLine(event.currentTarget, placement);
	}, [captureProjectDragGeometry, clearProjectDropIndicator, projectIds]);

	const handleProjectDrop = useCallback((event: ReactDragEvent<HTMLElement>) => {
		const activeId = draggingProjectIdRef.current;
		if (!activeId) return;
		const row = event.currentTarget;
		const rowOverId = row.dataset.projectId;
		const rect = row.getBoundingClientRect();
		const target =
			rowOverId && rowOverId !== activeId && rect.height > 0
				? {
						overId: rowOverId,
						placement: (event.clientY <= rect.top + rect.height / 2 ? "before" : "after") as ProjectDropPlacement,
					}
				: projectDropTargetRef.current;
		if (!target) {
			handleProjectDragEnd();
			return;
		}
		const pinned = useSidebarOrderStore.getState().pinnedProjectIds;
		if (pinned.includes(activeId) !== pinned.includes(target.overId)) {
			handleProjectDragEnd();
			return;
		}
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
	const killingSessionKey = isTerminating && terminatingSession ? sessionUiKey(terminatingSession.id, terminatingSession.hostId) : null;
	const sessionRowMutations = useMemo<SessionRowMutations>(
		() => ({
			pinSession: pinSessionMutate,
			unpinSession: unpinSessionMutate,
			terminateSession: (target, onKilled) => {
				pendingOnKilledRef.current = onKilled;
				terminateSessionMutate(target);
			},
			killingSessionKey,
		}),
		[killingSessionKey, pinSessionMutate, terminateSessionMutate, unpinSessionMutate],
	);

	return (
		// Pinned sidebars start below shell chrome.
		<SessionRowMutationsContext.Provider value={sessionRowMutations}>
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
				<Pressable
					data-telemetry-id="sidebar.home"
					aria-label={t("shell.goHome")}
					className={cn(
						"group/brand flex w-full shrink-0 items-center gap-1.5 rounded-md px-0.5 text-left",
						// macOS shows the brand in TitlebarNav instead.
						(isMac || (isCollapsed && collapsible === "rail")) && "hidden",
						"group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:gap-1 group-data-[collapsible=icon]:px-0 group-data-[collapsible=icon]:pb-2",
						"pb-2",
					)}
					data-sidebar-brand=""
					onClick={() => selection.goHome()}
					type="button"
				>
					<span
						data-brand-label=""
						className="sidebar-expanded-chrome min-w-0 truncate text-base font-semibold leading-tight tracking-tight-lg text-foreground group-data-[collapsible=icon]:hidden"
					>
						<BuildInfoTooltip>Orchestrator</BuildInfoTooltip>
					</span>
				</Pressable>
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
							tooltip={t("automations.title")}
						/>
					</SidebarMenuItem>
					<SidebarMenuItem>
						<SidebarTopNavRow
							active={selection.isArtifacts}
							icon={<Package aria-hidden="true" />}
							label={t("artifacts.title")}
							onClick={selection.goArtifacts}
							tooltip={t("artifacts.title")}
							trailing={artifactTotal > 0 ? String(artifactTotal) : undefined}
						/>
					</SidebarMenuItem>
					{wrappedInSeason() ? (
						<SidebarMenuItem onFocus={prefetchWrapped} onPointerDown={prefetchWrapped} onPointerEnter={prefetchWrapped}>
							<SidebarTopNavRow
								active={selection.isWrapped}
								icon={<WandSparkles aria-hidden="true" />}
								label="Wrapped"
								onClick={selection.goWrapped}
								tooltip="Wrapped"
								trailing="2026"
							/>
						</SidebarMenuItem>
					) : null}
					{/* The comment threads the person is in, once the control plane has the view. */}
					{threads.supported ? (
						<SidebarMenuItem>
							<SidebarTopNavRow
								active={selection.isThreads}
								icon={<MessagesSquare aria-hidden="true" />}
								label={t("threads.title")}
								onClick={selection.goThreads}
								tooltip={t("threads.title")}
								trailing={threads.count > 0 ? String(threads.count) : undefined}
								trailingLabel={threads.count > 0 ? t("threads.unreadCount", { count: threads.count }) : undefined}
								trailingTone="unread"
							/>
						</SidebarMenuItem>
					) : null}
				</SidebarMenu>
				{/* At the collapsed rail the project list is hidden, so in V2 each
				    orchestrator stays reachable here as its face. Bounded and
				    scrolling, so many never push the rail past the window. */}
				{isCollapsed && collapsible === "rail" ? (
					<SidebarMenu className="scrollbar-none mb-3 max-h-[40vh] min-h-0 gap-0.5 overflow-y-auto" data-sidebar-orchestrators-rail="">
						<ProjectOrchestratorsRail
							workspaces={workspaces}
							remoteWorkspaces={remoteWorkspaces}
							renderOrchestrator={({ orchestrator, active, working, open }) => (
								<SidebarMenuItem key={orchestrator.id}>
									{/* 18px: the face is wider than tall, so it draws as wide as the 16px icons. */}
									<SidebarTopNavRow active={active} icon={<BotMascot sidebar working={working} color={orchestrator.color} size="xs" className="!size-[18px]" />} label={orchestrator.name} onClick={open} tooltip={orchestrator.name} />
								</SidebarMenuItem>
							)}
						/>
					</SidebarMenu>
				) : null}
			</div>

			<SidebarContent
				aria-hidden={(isCollapsed && collapsible === "rail") || undefined}
				inert={isCollapsed && collapsible === "rail"}
				data-sidebar-sections=""
				className="scrollbar-none gap-0 px-2 group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:px-1.5"
			>
				<SidebarGroup className="min-h-0 flex-1 p-0">
					{/* Tree (project-sidebar__tree) */}
					<SidebarGroupContent
						className="sidebar-sections-container grid min-h-0 flex-1 auto-rows-[minmax(0,auto)] content-start group-data-[collapsible=icon]:flex group-data-[collapsible=icon]:flex-col"
					>
						{loading && !workspaceError ? <SidebarListsSkeleton /> : <>
						{/* Sessions (projectless agents) sit above Projects so standalone
						    agents are easy to find and start. */}
						{!rowsHidden ? (
							<ScratchpadSection
								workspace={standaloneWorkspace}
								selection={selection}
								isCollapsed={isIconRail}
								open={scratchpadOpen}
								onToggle={() => toggleSection("scratchpad", scratchpadOpen, setScratchpadOpen)}
							/>
						) : null}
						{/* Projects — collapsible; the "+" stays mounted through the empty
						    state so it keeps owning the ⌘N create flow. */}
						<div className="sidebar-expanded-chrome flex shrink-0 pb-0.5 group-data-[collapsible=icon]:hidden">
							<SectionDisclosure
								label={orchestratorMode === "v2" ? t("shell.orchestrators") : t("shell.projects")}
								open={projectsOpen}
								onToggle={() => toggleSection("projects", projectsOpen, setProjectsOpen)}
								trailing={
									<span className="flex items-center gap-0.5">
										{reposAcrossHosts.length > 0 ? <ProjectsOptionsMenu combine={combineProjects} onCombineChange={setCombineProjects} /> : null}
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
								}
							/>
						</div>
						{workspaceError ? (
							<div className="sidebar-expanded-chrome px-2.5 py-3 group-data-[collapsible=icon]:hidden">
								<p className="text-sm text-foreground">{orchestratorMode === "v2" ? t("shell.couldNotLoadOrchestrators") : t("shell.couldNotLoadProjects")}</p>
								<p className="mt-1 text-caption text-passive">{workspaceError}</p>
							</div>
						) : null}
						{projectWorkspaces.length > 0 || remoteHosts.length > 0 ? (
							<SectionBody open={projectContentOpen} className="min-h-0 flex-initial group-data-[collapsible=icon]:flex-none">
								<SidebarSectionScroller
									className={`${SECTION_SCROLLER_CLASS} min-h-0 flex-1`}
									testId="sidebar-projects-scroller"
									wrapperClassName="flex flex-col flex-1"
								>
									<SidebarMenu ref={projectMenuRef} className="relative gap-0.5 rounded-lg group-data-[collapsible=icon]:gap-1 group-data-[collapsible=icon]:rounded-none">
										{!rowsHidden && visibleWorkspaces.map((workspace) => (
											<ProjectItem
												key={workspace.id}
												workspace={workspace}
												machines={machinesOf.get(workspace.id)}
												renderMachine={machinesOf.has(workspace.id) ? renderMachine : undefined}
												avatarUrl={projectAvatars.get(projectAvatarKey(workspace))}
												expanded={expandedIds.has(workspace.id) || (initialActiveSessionProjectId === workspace.id && !dismissedInitialActiveProjectIds.has(workspace.id))}
												selection={selection}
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
											renderProject={renderRemoteProject}
											onRetry={onRetryRemoteHosts}
										/>
										{isIconRail && <CreateProjectListItem />}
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
						</>}
					</SidebarGroupContent>
				</SidebarGroup>
			</SidebarContent>
			{isCollapsed ? null : <SidebarSourceNotices notices={unshownNotices} />}
			</>
			)}

			{(footerBell || railBell) && <SidebarToastSlot rail={Boolean(railBell)} />}
			{/* Footer: update rows on top, then one row with the account on the
			    left and the Mobile menu (Connect mobile, Stay Awake) and Settings
			    as icons. No divider. Bottom spacing stays inside the footer so
			    there is no empty strip beneath it. */}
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
							trailing={(shared) => <SidebarHarnessUpdateBadge enabled={daemonStatus?.state === "ready"} shared={shared} tabIndex={isCollapsed ? -1 : 0} />}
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
							{footerBell}
						</div>
					) : (
						<FooterAccountRow
							notifications={footerBell}
							onConnectMobile={() => selection.goConnectMobile()}
							onOpenSettings={() => selection.goGlobalSettings()}
							onOpenUsage={selection.goUsage}
							usageActive={selection.isUsage}
							tabIndex={isCollapsed ? -1 : 0}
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
						className="pointer-events-none absolute inset-x-1.5 bottom-0 top-auto flex min-h-row-md flex-col items-center justify-end gap-1 opacity-0 group-data-[collapsible=icon]:pointer-events-auto group-data-[collapsible=icon]:!bottom-2 group-data-[collapsible=icon]:opacity-100"
					>
						<SidebarHarnessUpdateRail enabled={daemonStatus?.state === "ready"} tabIndex={isCollapsed ? 0 : -1} />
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
						<Tooltip>
							<TooltipTrigger asChild>
								<Pressable
									data-telemetry-id="sidebar.connect_mobile"
									aria-label={t("settings.connectMobile")}
									className={FOOTER_RAIL_BUTTON_CLASS}
									onClick={() => selection.goConnectMobile()}
									tabIndex={isCollapsed ? 0 : -1}
									type="button"
								>
									<NavRowHighlight />
									<span className="relative z-[1] grid place-items-center [&_svg]:size-icon-md">
										<Smartphone aria-hidden="true" />
									</span>
								</Pressable>
							</TooltipTrigger>
							<TooltipContent side="right">{t("settings.connectMobile")}</TooltipContent>
						</Tooltip>
						{railBell}
						<Tooltip>
							<TooltipTrigger asChild onFocus={openOnKeyboardFocusOnly}>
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
						className={cn("pointer-events-none absolute inset-x-1.5 bottom-0 top-auto flex flex-col items-center justify-end opacity-0", railBell && "gap-1")}
					>
						{railBell}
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
		</SessionRowMutationsContext.Provider>
	);
});

type Selection = ReturnType<typeof useSelection>;

type ProjectMachine = { workspace: WorkspaceSummary; label: string; status: string };

type ProjectItemProps = {
	workspace: WorkspaceSummary;
	machines?: readonly ProjectMachine[];
	renderMachine?: (machine: ProjectMachine, selection: Selection) => ReactNode;
	machine?: ProjectMachine;
	quietHost?: boolean;
	/** The repository owner's avatar, shown in place of the folder icon. */
	avatarUrl?: string;
	hostLabel?: string;
	onOpenOrchestrator?: () => void;
	/** Called with the orchestrator chat the row's Orchestrator button is about to open. */
	onOrchestratorButtonOpen?: (sessionId: string) => void;
	expanded: boolean;
	selection: Selection;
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
function projectSelectionKey({ workspace, machines }: Pick<ProjectItemProps, "workspace" | "machines">, selection: Selection): string {
	const sessionId = selection.activeSessionId ?? "";
	if (machines?.some((machine) => machine.workspace.hostId && machine.workspace.hostId === selection.activeRemoteHostId && machine.workspace.id === selection.activeRemoteProjectId)) {
		return `remote\u0000${selection.activeRemoteHostId}\u0000${selection.activeRemoteSessionId ?? ""}`;
	}
	if (selection.activeProjectId === workspace.id) return `active\u0000${sessionId}`;
	return workspace.sessions.some((session) => session.id === sessionId) ? sessionId : "";
}

function sameMachine(a: ProjectMachine | undefined, b: ProjectMachine | undefined): boolean {
	return a === b || (a?.workspace === b?.workspace && a?.label === b?.label && a?.status === b?.status);
}

const sessionRowKey = (session: WorkspaceSession) => sessionUiKey(session.id, session.hostId);
const withRowKey = (session: WorkspaceSession) => session.hostId ? { ...session, id: sessionRowKey(session) } : session;

// Session switches replace the shared selection object. Re-render a project
// only when its own slice of the selection (or any other prop) changed, so a
// switch does not re-render every project's rows, menus, and dialogs.
function projectItemPropsEqual(previous: ProjectItemProps, next: ProjectItemProps): boolean {
	const keys = Object.keys(next) as (keyof ProjectItemProps)[];
	if (keys.length !== Object.keys(previous).length) return false;
	for (const key of keys) {
		if (key === "selection" || key === "machine" || key === "machines") continue;
		if (!Object.is(previous[key], next[key])) return false;
	}
	if (!sameMachine(previous.machine, next.machine) || previous.machines?.length !== next.machines?.length) return false;
	if (previous.machines?.some((machine, index) => !sameMachine(machine, next.machines?.[index]))) return false;
	const a = previous.selection;
	const b = next.selection;
	return a.goSession === b.goSession && a.goProject === b.goProject && a.goHome === b.goHome &&
		a.goSettings === b.goSettings && projectSelectionKey(previous, a) === projectSelectionKey(next, b);
}

/** Builds a menu's rows when the open menu mounts them. */
function LazyMenuEntries({ build }: { build: () => MenuEntry[] }) {
	return <MenuEntries entries={build()} />;
}

const ProjectItem = memo(function ProjectItem({
	workspace,
	machines,
	renderMachine,
	machine,
	quietHost = false,
	avatarUrl,
	hostLabel,
	onOpenOrchestrator,
	onOrchestratorButtonOpen,
	expanded,
	selection,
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
	const orchestratorSessionActive =
		activeProjectMatches &&
		workspace.sessions.some(
			(session) => session.id === selection.activeSessionId && session.kind === "orchestrator",
		);

	const queryClient = useQueryClient();
	const [confirmOpen, setConfirmOpen] = useState(false);
	const [moveTo, setMoveTo] = useState<MoveTarget>();
	const moveProject = useMoveProject();
	const [isSpawning, setIsSpawning] = useState(false);
	const botViewActive = useProjectBotViewActive(workspace, Boolean(v2Bot));
	const openBotView = useOpenProjectBotView(workspace);
	const orchestratorActive = orchestratorSessionActive || botViewActive;
	const projectKey = sessionUiKey(workspace.id, workspace.hostId);
	const developerMode = useUiStore((state) => state.developerMode);
	const canMoveProject = developerMode || workspace.intakeMovePending;
	const isProjectProvisioning = useUiStore((state) => state.provisioningProjectIds.has(projectKey));
	const projectActive = dashboardActive || orchestratorActive || (activeProjectMatches && isProjectProvisioning);
	const isProjectRestarting = useUiStore((state) => state.restartingProjectIds.has(projectKey));
	const openOrchestratorOnProjectClick = useUiStore((state) => state.openOrchestratorOnProjectClick);
	const requestNewTask = useUiStore((state) => state.requestNewTask);
	const navigate = useNavigate();
	const router = useRouter({ warn: false });
	const openProjectNewTask = () =>
		openNewTask({
			projectId: workspace.id,
			hostId: workspace.hostId,
			isNewChatRoute: router?.state ? isNewChatPathname(router.state.location.pathname) : isNewChatLocation(),
			localWorkspaces: [workspace],
			navigate,
			requestNewTask,
		});
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	// Keep completed PR sessions reachable while their runtime still exists.
	// Only termination removes a worker from the sidebar; archived sessions stay
	// reachable through SessionsBoard.
	// A project shared from another organization lists every session shared
	// with this person, its orchestrator included: a guest has no orchestrator
	// of their own to reach it through.
	const visibleSessions = useMemo(
		() => (workspace.shared
			? [...workspace.sessions].sort((a, b) => Number(isOrchestratorSession(b)) - Number(isOrchestratorSession(a)))
			: sortedWorkerSessions(machines ? machines.flatMap((entry) => entry.workspace.sessions) : workspace.sessions)
		).filter((session) => session.isTerminated !== true),
		[machines, workspace.sessions, workspace.shared],
	);
	// Two computers can give their sessions the same id.
	const rowKey = (session: WorkspaceSession) => machines ? sessionRowKey(session) : session.id;
	const projectNeedsInput = useMemo(
		() => visibleSessions.some(sessionNeedsInput) || Boolean(machines?.some((entry) => {
			const running = newestActiveOrchestrator(entry.workspace.sessions);
			return running && sessionNeedsInput(running);
		})),
		[machines, visibleSessions],
	);
	// What a collapsed project signals, strongest first: a session waiting on the
	// user (the question mark replaces the icon), then one whose agent is working, then a
	// finished turn the user has not opened (both a corner dot on the icon, like
	// the orchestrator button's).
	const markRead = useSessionReadStore((state) => state.markRead);
	const openSessionId = machines && selection.activeRemoteSessionId
		? sessionUiKey(selection.activeRemoteSessionId, selection.activeRemoteHostId)
		: selection.activeSessionId;
	const viewedSession = visibleSessions.find((session) => rowKey(session) === openSessionId);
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
			(session, index) => rowKey(session) !== openSessionId && sessionIndicators[index] === null && isSessionUnread(session, state),
		);
	});
	const projectActivity = projectNeedsInput
		? ("input" as const)
		: projectWorking
			? ("working" as const)
			: projectHasUnread
				? ("unread" as const)
				: null;
	const rowSessions = useMemo(
		() => machines ? visibleSessions.map(withRowKey) : visibleSessions,
		[machines, visibleSessions],
	);
	const { sessions: orderedSessions, setSessionOrder, sessionLimit } = useSidebarGroup(rowSessions, SIDEBAR_PROJECT_SESSION_LIMIT, machines ? "combined" : "project");
	const { ordered: sessions, placement: stackPlacement } = useMemo(() => nestStackedSessions(orderedSessions), [orderedSessions]);
	const isMachineLine = Boolean(machine);
	// Publish the order shown here so keyboard navigation follows it.
	useEffect(() => {
		if (isMachineLine) return;
		const sessionIds = sessions.map((session) => session.id);
		useSidebarOrderStore.getState().setSessionOrder(projectKey, sessionIds);
		return () => useSidebarOrderStore.getState().clearSessionOrder(projectKey);
	}, [isMachineLine, projectKey, sessions]);
	// Pins are never behind Show more: the cap lists at least all of them.
	const {
		listed: listedSessions,
		hiddenCount: hiddenSessionCount,
		showAll: showAllSessions,
		toggleShowAll: toggleShowAllSessions,
	} = useShowMoreCap(sessions, sessionLimit, openSessionId);
	const hasSessions = sessions.length > 0;
	const listedRows = useMemo(() => {
		if (!machines) return listedSessions;
		const byKey = new Map(visibleSessions.map((session) => [sessionRowKey(session), session]));
		return listedSessions.map((session) => byKey.get(session.id) ?? session);
	}, [listedSessions, machines, visibleSessions]);
	const hostLabelOf = useMemo(
		() => machines && new Map(machines.flatMap((entry) => entry.workspace.hostId ? [[entry.workspace.hostId, entry.label] as const] : [])),
		[machines],
	);
	const groupActive = activeProjectMatches || Boolean(machines?.some(({ workspace: { id, hostId } }) =>
		hostId && selection.activeRemoteHostId === hostId && selection.activeRemoteProjectId === id));
	useLayoutEffect(() => {
		const header = projectHeaderRef.current;
		const content = projectSessionsRef.current;
		const scroller = header?.closest<HTMLElement>("[data-sidebar-section-scroller]");
		if (!groupActive || !expanded || !hasSessions || !header || !content || !scroller) return;
		// Keep the sticky header clear while preventing session rows from painting
		// through it. Scroll/resize only changes the clip, not the list's layout.
		const wrapper = scroller.parentElement;
		let lastFadeOffset: number | null = null;
		const setFadeOffset = (next: number | null) => {
			if (next === lastFadeOffset) return;
			lastFadeOffset = next;
			if (next === null) {
				wrapper?.style.removeProperty("--edge-fade-start-offset");
				scroller.removeAttribute("data-fade-start-offset");
			} else {
				wrapper?.style.setProperty("--edge-fade-start-offset", `${next}px`);
				scroller.setAttribute("data-fade-start-offset", "");
			}
		};
		const updateClip = () => {
			const headerRect = header.getBoundingClientRect();
			const scrollerRect = scroller.getBoundingClientRect();
			const covered = Math.max(0, headerRect.bottom - content.getBoundingClientRect().top);
			content.style.clipPath = `inset(${covered}px 0 0 0)`;
			setFadeOffset(covered > 0 && headerRect.top >= scrollerRect.top - 1 ? Math.round(headerRect.bottom - scrollerRect.top) : null);
		};
		updateClip();
		scroller.addEventListener("scroll", updateClip, { passive: true });
		const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(updateClip);
		observer?.observe(header);
		observer?.observe(content);
		if (scroller.firstElementChild) observer?.observe(scroller.firstElementChild);
		return () => {
			scroller.removeEventListener("scroll", updateClip);
			observer?.disconnect();
			content.style.removeProperty("clip-path");
			setFadeOffset(null);
		};
	}, [groupActive, expanded, hasSessions, showAllSessions]);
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
	const goRow = (key: string) => {
		const remote = machines?.find((entry) => entry.workspace.sessions.some((session) => session.hostId && sessionRowKey(session) === key))?.workspace;
		const target = remote?.sessions.find((session) => sessionRowKey(session) === key);
		if (remote && target) void navigate(sessionNavigateTarget(remote.id, target.id, target.hostId));
		else selection.goSession(workspace.id, key);
	};
	const openSession = useLatestCallback((key: string) => {
		recordManualWorkerOpen(key);
		goRow(key);
	});
	const handleSessionKilled = useLatestCallback((killedSession: WorkspaceSession) => {
		if (openSessionId !== rowKey(killedSession)) return;
		const home = machines?.find((entry) => entry.workspace.hostId === killedSession.hostId)?.workspace ?? workspace;
		const nextRoute = resolveNextNavigationAfterSessionKill(machines ? { ...home, sessions: home.sessions.map(withRowKey) } : home, rowKey(killedSession), sessions);
		if (nextRoute.target === "session") {
			goRow(nextRoute.sessionId);
		} else if (workspace.id === STANDALONE_WORKSPACE_ID || isAgent) {
			selection.goHome();
		} else if (machines) {
			void navigate(projectNavigateTarget(home.id, home.hostId));
		} else {
			selection.goProject(workspace.id);
		}
	});
	// The project's live orchestrator (if any) backs the hover Orchestrator
	// button: navigate to it when present, otherwise spawn one first.
	const orchestrator = newestActiveOrchestrator(workspace.sessions);
	const canResumeOrchestrator = useCanResumeAgent(orchestrator, workspace.hostId);
	const orchestratorChat = useReadOrchestratorChatAhead(orchestrator, workspace.hostId, orchestratorActive);
	const orchestratorReply = useOrchestratorReplyState({
		projectId: workspace.id,
		hostId: workspace.hostId,
		orchestrator,
		viewing: orchestratorActive,
	});
	const machineReplyUnread = useOrchestratorReplyStore((state) => Boolean(!expanded && machines?.some((entry) => {
		const key = orchestratorReplyKey(entry.workspace.id, entry.workspace.hostId);
		return newestActiveOrchestrator(entry.workspace.sessions) && (state.replyAt[key] ?? 0) > (state.seenAt[key] ?? 0);
	})));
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
		if (showsSavedProject(workspace.id, workspace.hostId)) {
			if (orchestrator) goOrchestrator(orchestrator.id);
			else selection.goProject(workspace.id);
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
	const rowOrchestratorReply = machines
		? machineReplyUnread ? "unread" : null
		: clickOpensOrchestrator ? orchestratorReply : null;
	const machineOpen = groupActive && !viewedSession;
	const rowActive = machines ? (expanded ? dashboardActive : machineOpen) : projectActive;
	const folderReply = collapsedReply === "unread" || rowOrchestratorReply === "unread"
		? "unread"
		: collapsedReply ?? rowOrchestratorReply;

	const openRowOrchestrator = () => {
		const running = orchestrator ? undefined : machines?.flatMap((entry) => entry.status ? [] : newestActiveOrchestrator(entry.workspace.sessions) ?? [])[0];
		if (running) goRow(sessionRowKey(running));
		else void openOrchestrator();
	};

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
				openRowOrchestrator();
			} else if (orchestratorActive || (machines && machineOpen)) {
				toggleDisclosure();
			} else {
				openRowOrchestrator();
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

	// Folder icon always toggles disclosure, even when another project is
	// selected — without this, collapsing a non-active project required a
	// select click then a second click (felt like a double-click).
	const onFolderClick = (event: MouseEvent) => {
		event.stopPropagation();
		if (consumeDragClick(workspace.id)) return;
		toggleDisclosure();
	};


	const removeProject = () => setConfirmOpen(true);
	const isCloudProject = !workspace.hostId && workspace.kind === CLOUD_PROJECT_KIND;
	// A project another organization shared as a whole can be left; sessions
	// shared on their own are left one at a time from their own menus.
	const leaveSupported = useLeaveShareSupported();
	const leaveOrgId = canLeaveSharedProject(workspace.shared) && leaveSupported ? workspace.cloudOrgId : undefined;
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
			...(developerMode ? [{
				kind: "custom" as const,
				id: "add-to-computer",
				label: t("shell.addToComputer"),
				render: () => <AddToComputerMenuItems workspace={workspace} />,
			}] : []),
			...(canMoveProject ? [{
				kind: "custom" as const,
				id: "move-project",
				label: t("moveProject.menu"),
				render: () => <MoveProjectMenuItems workspace={workspace} onPick={setMoveTo} />,
			}] : []),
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
	const actionCount =
		Number(showPinAction) +
		Number(showNewAgentAction) +
		Number(showOrchestratorAction) +
		Number(showMenuAction);
	const projectActionsPaddingClass =
		actionCount >= 3
			? "pr-sidebar-project-actions-pinned"
			: actionCount === 2
				? "pr-sidebar-project-actions"
				: actionCount === 1
					? "pr-sidebar-project-actions-single"
					: undefined;

	const menuButton = (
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
	);
	const dialogs = (
		<>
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
						{isCloudProject ? null : <p className="mt-1 text-xs text-muted-foreground">{t(v2Bot ? "shell.removeOrchestratorBody" : "shell.removeProjectBody")}</p>}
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
			{canMoveProject && moveTo ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => !open && setMoveTo(undefined)}
					title={t("moveProject.confirmTitle", { project: workspace.name, host: moveTo.label })}
					description={t("moveProject.confirmBody")}
					confirmLabel={t("moveProject.confirm")}
					onConfirm={() => {
						setMoveTo(undefined);
						void moveProject(workspace, moveTo);
					}}
				/>
			) : null}
		</>
	);

	if (machine) {
		const waiting = Boolean(orchestrator && sessionNeedsInput(orchestrator));
		const state = machine.status
			|| (!orchestrator
				? t("shell.orchestratorNotStarted")
				: waiting
					? t("displayStatus.needsInput")
					: sessionAgentExited(orchestrator)
						? t("displayStatus.exited")
						: "");
		const name = `${displayName} · ${machine.label}`;
		const workers = t("chat.background.workers", { count: visibleSessions.length });
		return (
			<ContextMenu>
				<ContextMenuTrigger asChild>
					<li className="sidebar-tree-item" data-project-machine={workspace.hostId ?? LOCAL_HOST}>
						<div className={cn("group/session-row group/nav-row relative flex h-8 w-full items-center rounded-lg text-muted-foreground hover:text-foreground", projectActive && "text-foreground")}>
							<NavRowHighlight active={orchestratorActive || Boolean(workspace.hostId && dashboardActive)} />
							<Pressable
								aria-current={orchestratorActive ? "page" : undefined}
								aria-label={[
									orchestratorReplyLabel(t(orchestrator ? "shell.openProjectOrchestrator" : "shell.spawnProjectOrchestrator", { name }), orchestratorReply, t),
									state,
									workers,
								].filter(Boolean).join(" · ")}
								className={cn("relative z-1 flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg py-0 pl-0.5 pr-2 text-left text-sm", TREE_ROW_HIT_CLASS)}
								data-telemetry-id="sidebar.project_orchestrator"
								disabled={isSpawning || isProjectProvisioning || isProjectRestarting}
								onClick={() => void openOrchestrator()}
								type="button"
							>
								<span className="inline-flex w-5 shrink-0 justify-center">
									<OrchestratorReplyIcon className="size-icon-sm shrink-0" reply={orchestratorReply} surface="sidebar" />
								</span>
								<span className="min-w-0 flex-1 truncate">{machine.label}</span>
								<span
									className={cn(
										"min-w-5 max-w-1/2 shrink-0 truncate text-right text-caption tabular-nums group-hover/nav-row:opacity-0 focus-visible-in-session-row:opacity-0",
										waiting && !machine.status ? SESSION_MARKER_ICONS.input.tone : "text-passive",
									)}
									title={state ? undefined : workers}
								>
									{state || visibleSessions.length || null}
								</span>
							</Pressable>
							<div className={cn("z-chrome opacity-0 group-hover/nav-row:opacity-100 focus-visible-in-session-row:opacity-100", ROW_ACTIONS_CLASS)} onPointerDown={stopOwnPointerDown}>
								{menuButton}
							</div>
						</div>
						{dialogs}
					</li>
				</ContextMenuTrigger>
				<ContextMenuContent className="w-48">
					<LazyMenuEntries build={buildMenuEntries} />
				</ContextMenuContent>
			</ContextMenu>
		);
	}

	return (
		<ContextMenu>
			<ContextMenuTrigger asChild>
				<li
					className="group/menu-item relative group-data-[collapsible=icon]:mb-0"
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
							"relative",
							groupActive && "sticky top-0 z-20 bg-sidebar group-data-[collapsible=icon]:static",
						)}
						data-project-drag-row=""
						data-project-id={workspace.id}
						draggable={!workspace.hostId}
						onDragStart={(event) => onProjectDragStart(event, workspace.id)}
						onDragEnd={onProjectDragEnd}
					>
						<div className="relative">
							<div>
								{/* project-sidebar__proj-row */}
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
									aria-current={(machines ? rowActive : clickOpensOrchestrator ? orchestratorActive : dashboardActive) ? "page" : undefined}
									aria-expanded={expanded}
									isActive={rowActive}
									tooltip={nameWithHost}
									onClick={onProjectClick}
									onPointerDown={clickOpensOrchestrator ? orchestratorChat.read : undefined}
									onMouseEnter={clickOpensOrchestrator ? orchestratorChat.readWhenResting : undefined}
									onMouseMove={clickOpensOrchestrator ? orchestratorChat.readWhenResting : undefined}
									onMouseLeave={orchestratorChat.cancel}
									onFocus={clickOpensOrchestrator ? orchestratorChat.read : undefined}
									className={cn(
										NAV_ROW_CLASS,
										NAV_ROW_HIGHLIGHT_HOST_CLASS,
										// Same 32px row, gap, and icon size as Search/Automations and the
										// Projects header so icons and labels share one left edge.
										SIDEBAR_ROW_CLASS,
										projectActionsPaddingClass,
										"transition-none",
										"group-data-[collapsible=icon]:size-control-board! group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:rounded-lg group-data-[collapsible=icon]:p-0! group-data-[collapsible=icon]:font-semibold",
									)}
								>
									<NavRowHighlight active={rowActive} />
									{/* Expanded sidebar: visual folder/chevron icon (decorative — toggle button is a sibling).
		    size-icon-sm matches the Projects section row; an 18px centered box was
		    optically indenting these icons relative to the header. */}
									<span
										aria-hidden="true"
										className="relative z-[1] inline-flex size-icon-sm shrink-0 translate-y-px items-center justify-center group-data-[collapsible=icon]:hidden"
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
												? <BotMascot color={v2Bot.color} size="xs" className="size-icon-sm" />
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
											? <BotMascot color={v2Bot.color} size="sm" />
											: <ProjectIcon avatarUrl={avatarUrl} className="size-5" expanded={expanded} name={workspace.name} seed={workspace.path || workspace.id} />}
										{projectNeedsInput ? (
											<span
												className="absolute right-0.5 top-0.5 size-2 rounded-full bg-status-in-review ring-2 ring-sidebar"
												data-project-marker="input"
											/>
										) : null}
									</span>
									<span
										className="sidebar-expanded-chrome relative z-[1] min-w-0 flex-1 translate-y-px truncate group-data-[collapsible=icon]:hidden"
										data-project-label=""
									>
										{v2Bot ? v2Bot.name : workspace.name}
									</span>
									{workspace.shared ? <SharedProjectMark share={workspace.shared} /> : null}
									{/* The host badge shrinks and truncates in narrow sidebars so it never
									    runs under the row actions; half the row stays for the name. */}
									{hostLabel && quietHost && !machines ? (
										<span className="sidebar-expanded-chrome relative z-1 min-w-0 max-w-1/2 shrink truncate text-xs text-passive group-data-[collapsible=icon]:hidden">{hostLabel}</span>
									) : null}
									{hostLabel && !quietHost && (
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
								{/* Folder disclosure toggle: sibling of the nav button, absolutely positioned over
	    the icon area so it intercepts clicks there without nesting buttons. */}
								<Pressable
									data-telemetry-id="sidebar.project_toggle"
									aria-label={t("shell.toggleProject", {
										name: nameWithHost,
									})}
									aria-expanded={expanded}
									className="absolute inset-y-0 left-0 z-10 w-9 bg-transparent group-data-[collapsible=icon]:hidden"
									data-project-folder=""
									tabIndex={-1}
									onClick={onFolderClick}
									type="button"
								/>
							</div>
							{/* Per-project actions: orchestrator and kebab menu. Outside the row's
		navigation surface so their own presses stay independent. */}
							{actionCount > 0 ? (
								<div
									className={cn(
										"sidebar-expanded-chrome z-chrome",
										ROW_ACTIONS_CLASS,
										"group-data-[collapsible=icon]:hidden",
									)}
									data-project-actions=""
									draggable={false}
									onClick={(event) => event.stopPropagation()}
									onPointerDown={stopOwnPointerDown}
								>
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
														onClick={openProjectNewTask}
														type="button"
													>
														<Plus aria-hidden="true" />
													</Button>
												</span>
											</TooltipTrigger>
											<TooltipContent>{t("shell.openNewAgent")}</TooltipContent>
										</Tooltip>
									) : null}
									{/* When clicking the project row opens the orchestrator, the inline
									    action button swaps to the Kanban board so both stay one click away.
									    Otherwise it stays the Orchestrator button (for guests, only when an
									    orchestrator already exists). */}
									{clickOpensOrchestrator ? (
										<Tooltip>
											<TooltipTrigger asChild>
												<span className="inline-flex">
													<Button
														size="icon-xs"
														variant="quiet"
														data-telemetry-id="sidebar.project_board"
														aria-current={dashboardActive ? "page" : undefined}
														aria-label={t("shell.openProjectDashboard", { name: nameWithHost })}
														className={cn(HOVER_ACTION_CLASS, dashboardActive && "text-foreground")}
														onClick={() => selection.goProject(workspace.id)}
														type="button"
													>
														<LayoutGrid
															aria-hidden="true"
															strokeWidth={dashboardActive ? 2.5 : 2}
														/>
													</Button>
												</span>
											</TooltipTrigger>
											<TooltipContent>{t("shell.board")}</TooltipContent>
										</Tooltip>
									) : showOrchestratorAction ? (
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
										menuButton
									) : null}
								</div>
							) : null}
						</div>
						{/* end outer relative */}
					</div>
					{/* project-sidebar__sessions: indented under the project parent as a
					    tree: a muted spine drops from the project icon
					    and branches into each row (see .sidebar-tree in styles.css). The
					    list opens, closes and gains its first session at full height in one
					    frame, so the projects below never slide. */}
					{machines?.map((entry) => <OrchestratorReplyObserver key={sessionUiKey(entry.workspace.id, entry.workspace.hostId)} workspace={entry.workspace} openRowKey={openSessionId} />)}
					{expanded && (sessions.length > 0 || machines) && (
						<div
							ref={projectSessionsRef}
							className="sidebar-tree sidebar-expanded-chrome overflow-hidden"
							data-tree-more={hiddenSessionCount > 0 ? "" : undefined}
						>
							<SessionReorderList
								dndId={sessionDndId(projectKey)}
								testId={`session-list-${projectKey}`}
								className={cn(
									"mx-0 translate-x-0 gap-px border-l-0 px-0 pt-1",
									"ml-0",
									hiddenSessionCount > 0 ? "pb-px" : "pb-1",
								)}
								leading={renderMachine && machines?.map((entry) => renderMachine(entry, selection))}
								sessions={listedRows}
								hostLabels={hostLabelOf}
								stackPlacement={stackPlacement}
								sessionIds={listedSessionIds}
								activeSessionId={openSessionId}
								tree
								onReorder={commitSessionOrder}
								onKilled={handleSessionKilled}
								onOpen={openSession}
							/>
							{hiddenSessionCount > 0 ? (
								// Its label starts on the status-dot column; in the tree it is the
								// last leaf, so the rail's elbow ends on it.
								<div className="sidebar-tree-item" data-tree-more="">
									<ShowMoreRow
										// oxlint-disable-next-line shadcn/no-restyle -- Pressable is unstyled (ui/pressable is in ignoreImports), but @shadcn/lint's className forwarding still treats it as a styled primitive
										className={cn("px-2", TREE_ROW_HIT_CLASS)}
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
					{dialogs}
				</li>
			</ContextMenuTrigger>
			<ContextMenuContent className="w-48">
				<LazyMenuEntries build={buildMenuEntries} />
			</ContextMenuContent>
		</ContextMenu>
	);
}, projectItemPropsEqual);

function OrchestratorReplyObserver({ workspace, openRowKey }: { workspace: WorkspaceSummary; openRowKey?: string }) {
	const orchestrator = newestActiveOrchestrator(workspace.sessions);
	useOrchestratorReplyState({
		projectId: workspace.id,
		hostId: workspace.hostId,
		orchestrator,
		viewing: orchestrator !== undefined && sessionRowKey(orchestrator) === openRowKey,
	});
	return null;
}

const noDragClick = () => false;
const noProjectDrag = () => undefined;

type RemoteProjectItemProps = Pick<ProjectItemProps, "machine" | "machines" | "renderMachine" | "quietHost"> & {
	hostId: string;
	hostLabel: string;
	avatarUrl?: string;
	workspace: WorkspaceSummary;
	selection: Selection;
	expanded: boolean;
	navigate: ReturnType<typeof useNavigate>;
	onOpenProject: (hostId: string, projectId: string) => void;
	onOpenOrchestrator: (hostId: string, projectId: string) => void;
	onConfigureProject: (hostId: string, projectId: string) => void;
	onRemoveProject: (hostId: string, projectId: string) => void;
	onToggle: (projectKey: string) => void;
};

/** A remote host's project row: the shared row, scoped to that host. */
const RemoteProjectItem = memo(function RemoteProjectItem({
	machine,
	machines,
	renderMachine,
	quietHost,
	hostId,
	hostLabel,
	avatarUrl,
	workspace,
	selection,
	expanded,
	navigate,
	onOpenProject,
	onOpenOrchestrator,
	onConfigureProject,
	onRemoveProject,
	onToggle,
}: RemoteProjectItemProps) {
	const projectKey = sessionUiKey(workspace.id, hostId);
	const workspaceId = workspace.id;
	const goProject = useCallback((projectId: string) => { onOpenProject(hostId, projectId); return undefined; }, [hostId, onOpenProject]);
	const goSession = useCallback((projectId: string, sessionId: string) => { void navigate(sessionNavigateTarget(projectId, sessionId, hostId)); }, [hostId, navigate]);
	const goSettings = useCallback((projectId: string) => onConfigureProject(hostId, projectId), [hostId, onConfigureProject]);
	const scopedSelection = useMemo((): Selection => ({
		...selection,
		activeProjectId: selection.activeRemoteHostId === hostId ? selection.activeRemoteProjectId : undefined,
		activeSessionId: selection.activeRemoteHostId === hostId ? selection.activeRemoteSessionId : undefined,
		goProject,
		goSession,
		goSettings,
	}), [goProject, goSession, goSettings, hostId, selection]);
	const toggle = useCallback(() => onToggle(projectKey), [onToggle, projectKey]);
	const removeProject = useCallback((projectId: string) => onRemoveProject(hostId, projectId), [hostId, onRemoveProject]);
	const openOrchestrator = useCallback(() => onOpenOrchestrator(hostId, workspaceId), [hostId, onOpenOrchestrator, workspaceId]);
	return <ProjectItem
		workspace={workspace}
		machine={machine}
		machines={machines}
		renderMachine={renderMachine}
		quietHost={quietHost}
		hostLabel={hostLabel}
		avatarUrl={avatarUrl}
		expanded={expanded}
		selection={scopedSelection}
		consumeDragClick={noDragClick}
		onToggle={toggle}
		onRemoveProject={removeProject}
		onOpenOrchestrator={openOrchestrator}
		onProjectDragStart={noProjectDrag}
		onProjectDragEnd={noProjectDrag}
		onProjectDragOver={noProjectDrag}
		onProjectDrop={noProjectDrag}
	/>;
}, (previous, next) => {
	// The route selection object changes on every navigation; this row only
	// needs to redraw when its own host's slice of it does.
	for (const key of Object.keys(next) as (keyof RemoteProjectItemProps)[]) {
		if (key !== "selection" && !Object.is(previous[key], next[key])) return false;
	}
	const a = previous.selection;
	const b = next.selection;
	const scoped = (selection: Selection) => next.machines || selection.activeRemoteHostId === next.hostId
		? `${selection.activeRemoteHostId ?? ""}\u0000${selection.activeRemoteProjectId ?? ""}\u0000${selection.activeRemoteSessionId ?? ""}` : "";
	return a.goHome === b.goHome && scoped(a) === scoped(b);
});

/** Masked title shimmer while a sidebar row's title is being generated, animated on the compositor. */
const SidebarTitleShimmer = memo(function SidebarTitleShimmer({ title }: { title: string }) {
	return (
		<span aria-hidden="true" className="sidebar-title-shimmer" ref={observeWorkingRow}>
			<span>
				<span>
					<span className="session-title-track">{title}</span>
				</span>
			</span>
		</span>
	);
});

/** Whether the Scratchpad section lists the session: a worker that is not archived. */
function scratchpadListsSession(session: WorkspaceSession): boolean {
	return !isOrchestratorSession(session) && session.isTerminated !== true;
}

/** Whether the session is in the Scratchpad's archive (the /sessions page). */
function scratchpadArchivesSession(session: WorkspaceSession): boolean {
	return !isOrchestratorSession(session) && isArchivedSession(session);
}

/** The Scratchpad section's own fields, for when it holds Cloud standalone agents alone. */
function scratchpadSummary(name: string): Pick<WorkspaceSummary, "id" | "name" | "kind" | "path"> {
	return { id: STANDALONE_WORKSPACE_ID, name, kind: STANDALONE_PROJECT_KIND, path: "" };
}

/** Projectless ("ad hoc") agents, shown as "Sessions". Their own section above
 *  Projects — same header chrome, own capped scroller, own Show more — instead
 *  of a project row appended to the project list. */
function ScratchpadSection({
	workspace,
	selection,
	isCollapsed,
	open,
	onToggle,
}: {
	workspace: WorkspaceSummary;
	selection: Selection;
	isCollapsed: boolean;
	open: boolean;
	onToggle: () => void;
}) {
	const { t } = useTranslation();
	const requestNewTask = useUiStore((state) => state.requestNewTask);
	const navigate = useNavigate();
	const router = useRouter({ warn: false });
	const openStandaloneNewTask = () =>
		openNewTask({
			projectId: STANDALONE_WORKSPACE_ID,
			isNewChatRoute: router?.state ? isNewChatPathname(router.state.location.pathname) : isNewChatLocation(),
			navigate,
			requestNewTask,
		});
	const visibleSessions = useMemo(
		() => sortedWorkerSessions(workspace.sessions).filter(scratchpadListsSession),
		[workspace.sessions],
	);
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
			className="sidebar-expanded-chrome mb-2 flex min-h-0 flex-col overflow-hidden group-data-[collapsible=icon]:hidden"
			data-scratchpad-section=""
		>
			<ContextMenu>
				<ContextMenuTrigger asChild>
					<div className="shrink-0">
						<SectionDisclosure
							label={workspace.name}
							open={open}
							onToggle={onToggle}
							className="group/scratchpad"
							trailing={
								<div className="relative inline-flex items-center">
									<span
										className={cn(
											"pointer-events-none absolute right-full top-0 flex h-full origin-center pr-1.5 scale-[0.8] items-center opacity-0",
											"focus-visible-in-scratchpad:pointer-events-auto focus-visible-in-scratchpad:scale-100 focus-visible-in-scratchpad:opacity-100",
										)}
										data-scratchpad-archive-action=""
									>
										<Tooltip>
											<TooltipTrigger asChild>
												<span className="inline-flex">
													<Button
														size="icon-xs"
														variant="quiet"
														data-telemetry-id="sidebar.archived_sessions"
														aria-label={t("shell.archivedSessions")}
														className={ROW_ACTION_BUTTON_CLASS}
														onClick={(event) => {
															event.stopPropagation();
															selection.goStandaloneBoard();
														}}
														type="button"
													>
														<Archive aria-hidden="true" />
													</Button>
												</span>
											</TooltipTrigger>
											<TooltipContent>{t("shell.archivedSessions")}</TooltipContent>
										</Tooltip>
									</span>
									<Tooltip>
										<TooltipTrigger asChild>
											<span className="inline-flex">
												<Button
													size="icon-xs"
													variant="quiet"
													data-telemetry-id="sidebar.project_new_session"
													aria-label={t("shell.openNewAgent")}
													className={ROW_ACTION_BUTTON_CLASS}
													onClick={openStandaloneNewTask}
													type="button"
												>
													<Plus aria-hidden="true" />
												</Button>
											</span>
										</TooltipTrigger>
										<TooltipContent>{t("shell.openNewAgent")}</TooltipContent>
									</Tooltip>
								</div>
							}
						/>
					</div>
				</ContextMenuTrigger>
				<ContextMenuContent className="min-w-44">
					<ContextMenuItem onSelect={openStandaloneNewTask}>
						<Plus aria-hidden="true" />
						{t("shell.openNewAgent")}
					</ContextMenuItem>
					<ContextMenuItem onSelect={selection.goStandaloneBoard}>
						<Archive aria-hidden="true" />
						{t("shell.archivedSessions")}
					</ContextMenuItem>
				</ContextMenuContent>
			</ContextMenu>
			<SectionBody open={open && (listedSessions.length > 0 || showArchivedRow)} className="min-h-0 flex-1">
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
						className={cn(SECTION_ROW_CLASS, NAV_ROW_HIGHLIGHT_HOST_CLASS, "mb-1 shrink-0 rounded-lg text-left text-muted-foreground")}
						data-scratchpad-archived-row=""
						onClick={selection.goStandaloneBoard}
					>
						<Archive aria-hidden="true" className="size-icon-sm shrink-0" />
						<span className="min-w-0 flex-1 truncate">{t("shell.archivedSessions")}</span>
						<span className="tabular-nums">{archivedCount}</span>
					</Pressable>
				) : null}
			</SectionBody>
		</div>
	);
}

// A session row inside its group's drag context. The outer `<li>` owns the
// per-pixel sortable transform so moving the pointer updates only the wrapper's
// transform style without re-rendering the memoized `SessionRow` (Radix
// ContextMenu / HoverCard / hooks).
const SortableSessionRow = memo(function SortableSessionRow({
	session,
	rowId,
	active,
	hostLabel,
	consumeDragClick,
	indented = true,
	tree = false,
	stack,
	isListDraggingRef,
	cloud,
	onKilled,
	onOpen,
}: {
	session: WorkspaceSession;
	rowId: string;
	active: boolean;
	hostLabel?: string;
	consumeDragClick: (id: string) => boolean;
	cloud?: boolean;
	indented?: boolean;
	tree?: boolean;
	stack?: SidebarStackPlacement;
	isListDraggingRef: React.RefObject<boolean>;
	onKilled?: (session: WorkspaceSession) => void;
	onOpen: (sessionId: string) => void;
}) {
	const { isDragging, listeners, setActivatorNodeRef, setNodeRef } = useSortable({
		id: rowId,
	});
	// Keep sensor listeners behind a ref so the dragHandle object passed to the
	// memoized SessionRow stays referentially stable across pointermove frames.
	const listenersRef = useRef(listeners);
	listenersRef.current = listeners;
	const onDragPointerDown = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
		listenersRef.current?.onPointerDown?.(event);
	}, []);
	const onDragKeyDown = useCallback((event: React.KeyboardEvent<HTMLButtonElement>) => {
		listenersRef.current?.onKeyDown?.(event);
	}, []);
	const open = useCallback(() => {
		if (!consumeDragClick(rowId)) onOpen(rowId);
	}, [consumeDragClick, onOpen, rowId]);
	const dragHandle = useMemo<SessionDragHandle>(
		() => ({
			isDragging,
			onPointerDown: onDragPointerDown,
			onKeyDown: onDragKeyDown,
			setActivatorNodeRef,
		}),
		[isDragging, onDragKeyDown, onDragPointerDown, setActivatorNodeRef],
	);
	return (
		<SidebarMenuSubItem
			className={cn(tree ? "sidebar-tree-item" : indented && "pl-0.5", isDragging && "opacity-60")}
			data-dragging={isDragging ? "true" : undefined}
			ref={setNodeRef}
		>
			<SessionRow
				session={session}
				active={active}
				hostLabel={hostLabel}
				cloud={cloud}
				indented={indented}
				tree={tree}
				insideSortableItem
				isListDraggingRef={isListDraggingRef}
				onKilled={onKilled}
				onOpen={open}
				dragHandle={dragHandle}
				stack={stack}
			/>
		</SidebarMenuSubItem>
	);
}, (previous, next) => {
	for (const key of Object.keys(next) as (keyof typeof next)[]) {
		if (key === "session") continue;
		if (!Object.is(previous[key], next[key])) return false;
	}
	const a = previous.session;
	const b = next.session;
	if (a === b) return true;
	const keysA = Object.keys(a) as (keyof WorkspaceSession)[];
	const keysB = Object.keys(b) as (keyof WorkspaceSession)[];
	if (keysA.length !== keysB.length) return false;
	for (const key of keysA) {
		if (key === "updatedAt") {
			// Sidebar age labels display minute granularity; ignore sub-minute ticks
			// unless the update crosses this row's read/unread boundary.
			if (Math.floor((Date.parse(a.updatedAt) || 0) / 60_000) !== Math.floor((Date.parse(b.updatedAt) || 0) / 60_000)) {
				return false;
			}
			const readState = useSessionReadStore.getState();
			if (isSessionUnread(a, readState) !== isSessionUnread(b, readState)) {
				return false;
			}
			continue;
		}
		if (key === "activity") {
			if (!sameActivityIgnoringClock(a.activity, b.activity)) return false;
			continue;
		}
		if (!Object.is(a[key], b[key])) return false;
	}
	return true;
});

/** The reorderable session list shared by a project's tree and the Scratchpad
 *  section. It owns the drag context; the committed order stays with the caller
 *  so each list keeps its own persistence and slicing rules. */
function SessionReorderList({
	dndId,
	testId,
	className,
	leading,
	sessions,
	sessionIds,
	hostLabels,
	activeSessionId,
	indented = true,
	tree = false,
	cloudBadge = false,
	stackPlacement,
	onReorder,
	onKilled,
	onOpen,
}: {
	dndId: string;
	testId: string;
	className: string;
	leading?: ReactNode;
	sessions: WorkspaceSession[];
	sessionIds: string[];
	hostLabels?: ReadonlyMap<string, string>;
	activeSessionId?: string;
	indented?: boolean;
	/** Draw the project tree rail into each row (a project's own session list). */
	tree?: boolean;
	/** Badge Cloud sessions, in a list (the Scratchpad) that mixes them with local ones. */
	cloudBadge?: boolean;
	stackPlacement?: ReadonlyMap<string, SidebarStackPlacement>;
	onReorder: (next: string[] | null) => void;
	onKilled?: (session: WorkspaceSession) => void;
	onOpen: (sessionId: string) => void;
}) {
	const sensors = useReorderSensors();
	const dragClickGuard = usePostDragClickGuard();
	const listRef = useRef<HTMLUListElement | null>(null);
	const listDraggingRef = useRef(false);

	const endListDrag = useCallback(() => {
		if (!listDraggingRef.current) return;
		listDraggingRef.current = false;
		setSessionPreviewDragSuppressed(false);
		delete listRef.current?.dataset.listDragging;
	}, []);

	useEffect(() => () => endListDrag(), [endListDrag]);

	const onDragStart = useCallback(() => {
		listDraggingRef.current = true;
		setSessionPreviewDragSuppressed(true);
		if (listRef.current) listRef.current.dataset.listDragging = "true";
	}, []);

	// No drop across the pin boundary; reorderById ignores ids from another list.
	const dropOrder = useCallback<SortableDropOrder>((active, over) => {
		const pinnedById = (id: string) => {
			const session = sessions[sessionIds.indexOf(id)];
			return session ? isPinnedWorker(session) : false;
		};
		if (pinnedById(String(active.id)) !== pinnedById(String(over.id))) return null;
		return { ids: sessionIds, next: reorderById(sessionIds, String(active.id), String(over.id), stackPlacement) };
	}, [sessionIds, sessions, stackPlacement]);

	const onDragEnd = useCallback(({ active, over }: DragEndEvent) => {
		dragClickGuard.markDragEnded(String(active.id));
		endListDrag();
		const plan = over ? dropOrder(active, over) : null;
		if (plan) flushSync(() => onReorder(plan.next));
	}, [dragClickGuard, dropOrder, endListDrag, onReorder]);

	return (
		<DndContext
			collisionDetection={closestCenter}
			measuring={SESSION_LIST_MEASURING}
			modifiers={[restrictToListBounds]}
			id={dndId}
			onDragStart={onDragStart}
			onDragCancel={endListDrag}
			onDragEnd={onDragEnd}
			sensors={sensors}
		>
			<SortableDropLine order={dropOrder} />
			<SortableContext items={sessionIds} strategy={verticalListSortingStrategy}>
				<SidebarMenuSub ref={listRef} className={className} data-testid={testId}>
					{leading}
					{sessions.map((session, index) => (
						<SortableSessionRow
							key={sessionIds[index]}
							rowId={sessionIds[index]}
							session={session}
							hostLabel={session.hostId && hostLabels?.get(session.hostId)}
							active={activeSessionId === sessionIds[index]}
							consumeDragClick={dragClickGuard.consumeClick}
							cloud={cloudBadge && Boolean(session.cloud)}
							indented={indented}
							tree={tree}
							stack={stackPlacement?.get(sessionIds[index])}
							isListDraggingRef={listDraggingRef}
							onKilled={onKilled}
							onOpen={onOpen}
						/>
					))}
				</SidebarMenuSub>
			</SortableContext>
		</DndContext>
	);
}

type SessionDragHandle = {
	isDragging: boolean;
	onPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => void;
	onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => void;
	setActivatorNodeRef: SortableRow["setActivatorNodeRef"];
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
	insideSortableItem = false,
	isListDraggingRef,
	onKilled,
	onOpen,
	dragHandle,
	stack,
}: {
	session: WorkspaceSession;
	active: boolean;
	hostLabel?: string;
	/** Mark the row as a Cloud session, in a list (the Scratchpad) that mixes them with local ones. */
	cloud?: boolean;
	indented?: boolean;
	/** A project tree row: the rail sits in its indent and the pill starts after the arm. */
	tree?: boolean;
	/** True when the caller (`SortableSessionRow`) already rendered the outer `<li>`. */
	insideSortableItem?: boolean;
	isListDraggingRef?: React.RefObject<boolean>;
	onKilled?: (session: WorkspaceSession) => void;
	onOpen: () => void;
	/** Present only for rows inside a reorderable project list. */
	dragHandle?: SessionDragHandle;
	stack?: SidebarStackPlacement;
}) {
	const { t } = useTranslation();
	const stackLabel = stack?.base ? t("shell.stackBase") : stack?.onNumber ? t("shell.stackedOn", { number: stack.onNumber }) : undefined;
	const indent = [
		undefined,
		{ row: "pl-3.5", rename: "pl-5", elbow: "left-2.25" },
		{ row: "pl-7", rename: "pl-8.5", elbow: "left-5.75" },
		{ row: "pl-10.5", rename: "pl-12", elbow: "left-9.25" },
	][Math.min(stack?.depth ?? 0, 3)];
	const isDragging = Boolean(dragHandle?.isDragging);
	const indicator = getSessionRowIndicator(session);
	const naming = isSessionTitleNaming(session);
	const wasNamingRef = useRef(naming);
	const [titleRevealed, setTitleRevealed] = useState(false);
	useLayoutEffect(() => {
		const reducedMotion = typeof window !== "undefined" && typeof window.matchMedia === "function"
			&& window.matchMedia("(prefers-reduced-motion: reduce)").matches;
		if (wasNamingRef.current && !naming && !reducedMotion) setTitleRevealed(true);
		else if (naming || reducedMotion) setTitleRevealed(false);
		wasNamingRef.current = naming;
	}, [naming]);
	useEffect(() => {
		if (!titleRevealed || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
		const query = window.matchMedia("(prefers-reduced-motion: reduce)");
		if (query.matches) {
			setTitleRevealed(false);
			return;
		}
		if (typeof query.addEventListener !== "function") return;
		const clearOnReducedMotion = () => {
			if (query.matches) setTitleRevealed(false);
		};
		query.addEventListener("change", clearOnReducedMotion);
		return () => query.removeEventListener("change", clearOnReducedMotion);
	}, [titleRevealed]);
	// Having the session open reads it, including anything that lands while it is open.
	const markRead = useSessionReadStore((state) => state.markRead);
	useEffect(() => {
		if (!active) return;
		const updated = Date.parse(session.updatedAt);
		if (Number.isFinite(updated)) markRead(sessionReadKey(session), updated);
	}, [active, markRead, session]);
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
		Boolean(isDragging || rename.isEditing || contextMenuOpen),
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
	const canPreload = !session.cloud && !active && !isDragging;
	const canPrefetch = session.mode === "chat" && canPreload;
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
		if (isListDraggingRef?.current) return;
		clearTimeout(menuPrefetchTimerRef.current);
		prefetchEditorHandoffState(queryClient, session);
		if (!active) warmSessionArtifactPreviews(session, queryClient, session.hostId, { speculative: true });
	};
	const prefetchConversation = () => {
		if (!canPreload || isListDraggingRef?.current || (!session.hostId && !hasTrustedApiBaseUrl())) return;
		prefetchSessionCard(queryClient, session);
		if (!canPrefetch) return;
		const cached = queryClient.getQueryState(conversationQueryKey(session.id, session.hostId));
		if (cached?.data !== undefined) {
			if (session.hostId) {
				// A chat its followed stream keeps current has nothing to read.
				if (!remoteConversationKeptCurrent(queryClient, session.id, session.hostId)) refreshRemoteConversationOnce(queryClient, session.id, session.hostId);
			} else if (cached.isInvalidated) refreshLocalConversationOnce(queryClient, session.id);
			return;
		}
		void queryClient.prefetchInfiniteQuery(conversationQueryOptions(session.id, session.hostId));
	};
	// Reads the chat and its Quick Details once the pointer rests on the row, not as it
	// passes over: every move restarts the wait, so a slow sweep down the list reads nothing.
	const prefetchWhenResting = () => {
		if (isListDraggingRef?.current) return;
		clearTimeout(hoverTimerRef.current);
		hoverTimerRef.current = setTimeout(prefetchConversation, CHAT_PREFETCH_REST_MS);
	};
	// A stopped agent takes seconds to come back. Start it while the pointer rests
	// on the row so the chat is ready when it opens; opening joins this request.
	const warmUpAgent = () => {
		if (!canPrefetch || isListDraggingRef?.current || session.needsResume || (!session.hostId && !hasTrustedApiBaseUrl()) || !canResumeAgent(session)) return;
		void resumeAgentOnOpen(session.id, session.hostId)
			.catch(() => {})
			.finally(() => {
				void refreshWorkspaces();
				void queryClient.invalidateQueries({ queryKey: conversationQueryKey(session.id, session.hostId) });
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

	if (rename.isEditing) {
		const editor = (
			<div
				className={cn(
					"group/nav-row relative flex h-8 w-full items-center gap-1.5 rounded-lg py-0 pr-1",
					indent?.rename ?? (tree ? "pl-0.5" : "pl-1.5"),
					active && "text-foreground",
				)}
				data-session-row={sessionUiKey(session.id, session.hostId)}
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
		);
		return insideSortableItem
			? editor
			: <SidebarMenuSubItem className={cn(tree ? "sidebar-tree-item" : indented && "pl-0.5")}>{editor}</SidebarMenuSubItem>;
	}

	const rowBody = (
		<div
			className={cn(
				"group/session-row group/nav-row relative flex h-8 w-full items-center rounded-lg",
				indent?.row,
				"hover:text-foreground",
				active && "text-foreground",
			)}
			data-session-row={sessionUiKey(session.id, session.hostId)}
			data-dragging={isDragging ? "true" : undefined}
			data-preview-open={preview.open ? "" : undefined}
			ref={preview.rowRef}
			{...(insideSortableItem ? preview.triggerProps : undefined)}
			onFocusCapture={prefetchMenu}
			onPointerDownCapture={(event) => {
				if (insideSortableItem) preview.triggerProps.onPointerDownCapture(event);
				prefetchMenu();
			}}
			onPointerEnter={(event) => {
				if (insideSortableItem) preview.triggerProps.onPointerEnter(event);
				if (isListDraggingRef?.current) return;
				const rowEl = event.currentTarget;
				clearTimeout(menuPrefetchTimerRef.current);
				menuPrefetchTimerRef.current = setTimeout(prefetchMenu, CHAT_PREFETCH_REST_MS);
				clearTimeout(marqueeTimerRef.current);
				marqueeTimerRef.current = setTimeout(() => {
					rowEl.dataset.marqueeReady = "";
				}, CHAT_PREFETCH_REST_MS);
			}}
			onPointerLeave={(event) => {
				if (insideSortableItem) preview.triggerProps.onPointerLeave(event);
				clearTimeout(menuPrefetchTimerRef.current);
				clearTimeout(marqueeTimerRef.current);
				delete event.currentTarget.dataset.marqueeReady;
			}}
		>
			<NavRowHighlight active={active} disabled={isDragging} />
			{indent ? (
				<span aria-hidden="true" className={cn("pointer-events-none absolute top-0 z-1 h-4 w-2.5 rounded-bl-sm border-b border-l border-border", indent.elbow)} data-testid="sidebar-stack-elbow" />
			) : null}
			<div className={cn("relative z-[1] flex min-w-0 flex-1", isDragging && "cursor-grabbing")}>
				<Pressable
					aria-current={active ? "page" : undefined}
					data-testid={session.hostId ? "remote-session-row" : undefined}
					aria-keyshortcuts="F2"
					data-telemetry-id="sidebar.session_row"
					aria-label={t("shell.openSession", { title: [session.title, stackLabel, hostLabel, cloud ? t("shell.cloudProjectBadge") : undefined].filter(Boolean).join(" · ") })}
					className={cn(
						"flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg py-0 text-left text-sm outline-hidden focus-visible:ring-2 focus-visible:ring-sidebar-ring",
						// In the tree the pill starts after the arm, so the dot keeps the
						// reference's 8px inset from the pill's edge.
						tree ? cn("pl-0.5", TREE_ROW_HIT_CLASS) : "pl-1.5",
						(session.isPinned || (session.lastInteractionAt ?? session.lastUserMessageAt)) ? "pr-[36px]" : "pr-2.5",
						// Hovered, the title box narrows to end before the archive and
						// pin/unpin buttons, so they never sit on the text. A shared row
						// shows neither and keeps its padding.
						!isDragging &&
							!session.cloud?.shared &&
							"group-hover/session-row:pr-sidebar-project-actions focus-visible-in-session-row:pr-sidebar-project-actions",
						isDragging && "!cursor-grabbing",
					)}
					onPointerDown={(event) => {
						dragHandle?.onPointerDown(event);
						// A press comes before the click, so even a quick one opens on a card already read.
						prefetchConversation();
						// Pulled out past the sidebar's side, a local session goes onto a chat as its chip.
						if (!session.hostId && !session.cloud) liftSidebarSession(event, session);
					}}
					onMouseEnter={() => {
						if (!canPreload || isListDraggingRef?.current) return;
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
						if (focusShownSessionPane(session)) return;
						if (!active) markNavRowPending((pendingRowRef.current = event.currentTarget.closest<HTMLElement>("[data-session-row]")));
						onOpen();
					}}
					onKeyDown={(event) => {
						dragHandle?.onKeyDown(event);
						if (event.key !== "F2") return;
						event.preventDefault();
						beginRename();
					}}
					onDoubleClick={(event) => {
						event.preventDefault();
						event.stopPropagation();
						beginRename();
					}}
					ref={dragHandle?.setActivatorNodeRef}
					type="button"
				>
					<SessionStatusDot indicator={indicator} session={session} />
					<span className="flex min-w-0 flex-1 items-center gap-1.5">
						<span
							className={cn(
								// One line that fades at its cut edge instead of an ellipsis and
								// scrolls to its end while the row is hovered (see .session-title).
								"session-title min-w-0 flex-1",
								// Only a session that needs you reads at full brightness; the
								// rest sit back, so the list has a clear lead.
								naming
									? "text-muted-foreground"
									: active || isUrgentMarker(marker)
										? "text-foreground"
										: "text-muted-foreground group-hover/session-row:text-foreground",
								naming && "relative",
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
							<span className="session-title-track" ref={titleTrackRef}>
								{titleRevealed ? (
									<span
										className="sidebar-title-reveal"
										onAnimationEnd={(event) => {
											if (event.animationName === "sidebar-title-reveal") setTitleRevealed(false);
										}}
									>
										{session.title}
									</span>
								) : session.title}
							</span>
							{naming ? <SidebarTitleShimmer title={session.title} /> : null}
						</span>
						{stack?.base ? <span className="flex shrink-0 text-muted-foreground" title={t("shell.stackBase")}><Layers aria-hidden="true" className="size-icon-xs" /></span> : null}
						{hostLabel ? <span className="max-w-1/2 shrink-0 truncate text-caption text-passive">{hostLabel}</span> : null}
						{cloud ? <CloudMark /> : null}
					</span>
				</Pressable>
			</div>
			{/* The timestamp is stable at the right edge. Pin and kill use label
			    space while idle, then reveal without changing the row footprint. */}
			<SessionActions
				active={active}
				archiveOpen={archiveOpen}
				isDragging={isDragging}
				onArchiveOpenChange={setArchiveOpen}
				onKilled={onKilled}
				session={session}
			/>
		</div>
	);

	return (
		<ContextMenu onOpenChange={setContextMenuOpen}>
			{/* Controlled by the hover hook; Radix still reports Escape and outside
			    presses, which close it. */}
			<HoverCard closeDelay={0} onOpenChange={(open) => !open && preview.hide()} open={preview.open} openDelay={0}>
			<ContextMenuTrigger asChild>
				<HoverCardTrigger asChild>
				{insideSortableItem ? (
					rowBody
				) : (
					<SidebarMenuSubItem
						className={cn(tree ? "sidebar-tree-item" : indented && "pl-0.5")}
						ref={preview.rowRef}
						{...preview.triggerProps}
					>
						{rowBody}
					</SidebarMenuSubItem>
				)}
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
						// A session's PRs open in the app, as in its quick details.
						onOpenPR={(url, section) => {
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
				<ContextMenuContent className="w-48">
					{/* Archiving is the owner workspace's; a guest's archive would always be refused. */}
					<SessionContextMenuItems onArchive={session.cloud?.shared ? undefined : () => setArchiveOpen(true)} onRename={beginRename} session={session} />
				</ContextMenuContent>
			) : null}
		</ContextMenu>
	);
});

const SessionMessageAge = memo(function SessionMessageAge({ session }: { session: WorkspaceSession }) {
	const { t } = useTranslation();
	const at = session.lastInteractionAt ?? session.lastUserMessageAt;
	if (!at) return null;

	return (
		<time
			className="absolute inset-y-0 right-2 z-[1] flex min-w-0 shrink-0 items-center whitespace-nowrap font-sans text-caption tabular-nums text-passive opacity-100 focus-visible-in-session-row:opacity-0"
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
	onKilled,
}: {
	session: WorkspaceSession;
	/** The row's session is the one on screen, which the archive shortcut acts on. */
	active?: boolean;
	isDragging: boolean;
	archiveOpen: boolean;
	onArchiveOpenChange: (open: boolean) => void;
	onKilled?: (session: WorkspaceSession) => void;
}) {
	const { t } = useTranslation();
	const mutations = useContext(SessionRowMutationsContext);
	const isKilling = mutations?.killingSessionKey === sessionUiKey(session.id, session.hostId);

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
			className="pointer-events-none absolute inset-y-0 right-0 z-chrome"
			data-session-actions=""
			onPointerDown={stopOwnPointerDown}
		>
			<div
				className={cn(
					/* 1.3 — pin/kill appear on hover at once: opacity snaps without allocating a transform layer */
					ROW_ACTIONS_CLASS,
					"opacity-0",
					!isDragging &&
						"focus-visible-in-session-row:pointer-events-auto focus-visible-in-session-row:opacity-100",
				)}
				data-session-action-buttons=""
			>
				{pinned ? null : pinButton}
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
				{/* A pinned row keeps its pin in the last slot, where its resting
				    mark sits, so hovering adds archive beside it without moving it. */}
				{pinned ? pinButton : null}
			</div>
			{pinned ? <SessionPinMark /> : <SessionMessageAge session={session} />}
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

// AO account sign-in is shared by Cloud execution and remote hosts.
function CloudSignInRow({ tabIndex }: { tabIndex: number }) {
	const { t } = useTranslation();
	const { configured, status, signIn } = useCloudSession();
	// Dev + loopback CP: open the local email/password dialog instead of WorkOS.
	const { available: localAuthAvailable } = useCloudLocalAuth();
	const openLocalSignIn = useLocalSignInDialogStore((s) => s.openDialog);
	const onSignIn = () => (localAuthAvailable ? openLocalSignIn() : signIn());
	if (!configured || status !== "unauthenticated") return null;

	return (
		<Pressable
			aria-label={t("shell.signIn")}
			className={FOOTER_NAV_BUTTON_CLASS}
			onClick={onSignIn}
			tabIndex={tabIndex}
			type="button"
		>
			<NavRowHighlight />
			<span className="relative z-[1] flex min-w-0 flex-1 items-center gap-2 [&_svg]:size-icon-sm [&_svg]:shrink-0">
				<LogIn aria-hidden="true" />
				<span className="truncate tracking-tight">{t("shell.signIn")}</span>
			</span>
		</Pressable>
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
 * The footer's bottom row: the account on the left, then Usage, the Mobile
 * menu and Settings as icons. Without AO Cloud the left side is the labelled
 * Settings row instead, so Settings never shows twice. While the cloud session
 * is still loading the left side stays empty at full height, so nothing moves.
 */
function FooterAccountRow({
	notifications,
	onConnectMobile,
	onOpenSettings,
	onOpenUsage,
	tabIndex,
	usageActive,
}: {
	onConnectMobile: () => void;
	onOpenSettings: () => void;
	onOpenUsage: () => void;
	notifications: ReactNode;
	tabIndex: number;
	usageActive: boolean;
}) {
	const { t } = useTranslation();
	const { configured } = useCloudSession();

	return (
		<div className={FOOTER_BOTTOM_ROW_CLASS}>
			{/* Held at the Sign in row's 36px, so signing in, loading and the 30px
			    avatar all keep the row (and the sidebar above it) still. */}
			<div className="flex h-9 min-w-0 flex-1 items-center">
				{configured ? (
					<>
						<CloudSignInRow tabIndex={tabIndex} />
						<CloudAccountRow tabIndex={tabIndex} />
					</>
				) : (
					<Pressable
						data-telemetry-id="sidebar.settings"
						aria-label={t("shell.settings")}
						className={FOOTER_NAV_BUTTON_CLASS}
						onClick={onOpenSettings}
						tabIndex={tabIndex}
						type="button"
					>
						<NavRowHighlight />
						<span className="relative z-[1] flex min-w-0 flex-1 items-center gap-2 [&_svg]:size-icon-sm [&_svg]:shrink-0">
							<Settings aria-hidden="true" />
							<span className="truncate tracking-tight">{t("shell.settings")}</span>
						</span>
					</Pressable>
				)}
			</div>
			<Tooltip>
				<TooltipTrigger asChild>
					<Button
						data-telemetry-id="sidebar.usage"
						aria-current={usageActive ? "page" : undefined}
						aria-label={t("usage.title")}
						onClick={onOpenUsage}
						tabIndex={tabIndex}
						data-active={usageActive || undefined}
						className={FOOTER_ICON_BUTTON_SIZE}
						size="none"
						variant="quiet"
					>
						<span className="relative z-[1] grid place-items-center">
							<Gauge aria-hidden="true" />
						</span>
					</Button>
				</TooltipTrigger>
				<TooltipContent>{t("usage.title")}</TooltipContent>
			</Tooltip>
			<FooterMobileMenu onConnectMobile={onConnectMobile} tabIndex={tabIndex} />
			{notifications}
			{configured ? (
				<Tooltip>
					<TooltipTrigger asChild onFocus={openOnKeyboardFocusOnly}>
						<Button
							data-telemetry-id="sidebar.settings"
							aria-label={t("shell.settings")}
							onClick={onOpenSettings}
							tabIndex={tabIndex}
							className={FOOTER_ICON_BUTTON_SIZE}
							size="none"
							variant="quiet"
						>
							<span className="relative z-[1] grid place-items-center">
								<Settings aria-hidden="true" />
							</span>
						</Button>
					</TooltipTrigger>
					<TooltipContent shortcut="open-settings">{t("shell.settings")}</TooltipContent>
				</Tooltip>
			) : null}
		</div>
	);
}

/**
 * The footer's Mobile menu: Connect mobile, plus the Stay Awake toggle on macOS
 * (keeping the Mac awake is what lets the phone reach it). Off macOS there is
 * nothing to group, so the icon opens Connect mobile directly. A paused or
 * failed Stay Awake badges the icon so the warning is not hidden inside the menu.
 */
function FooterMobileMenu({ onConnectMobile, tabIndex }: { onConnectMobile: () => void; tabIndex: number }) {
	const { t } = useTranslation();
	// Held here, not in the menu row, so a failed toggle outlives the menu.
	const stay = useFooterStayAwake();
	const attention = awakeNeedsAttention(stay);
	const label = isMac ? t("settings.mobile") : t("settings.connectMobile");
	const icon = (
		<span className="relative z-[1] grid place-items-center">
			<Smartphone aria-hidden="true" />
			{attention ? (
				<TriangleAlert
					aria-hidden="true"
					className="absolute -right-1 -top-1 size-icon-glyph! fill-background text-error"
					data-testid="awake-inactive-indicator"
					strokeWidth={2.5}
				/>
			) : null}
		</span>
	);

	if (!isMac) {
		return (
			<Tooltip>
				<TooltipTrigger asChild>
					<Button
						aria-label={label}
						onClick={onConnectMobile}
						tabIndex={tabIndex}
						className={FOOTER_ICON_BUTTON_SIZE}
						size="none"
						variant="quiet"
					>
						{icon}
					</Button>
				</TooltipTrigger>
				<TooltipContent>{label}</TooltipContent>
			</Tooltip>
		);
	}

	return (
		<DropdownMenu>
			<Tooltip>
				<TooltipTrigger asChild>
					<DropdownMenuTrigger asChild>
						<Button
							aria-label={label}
							data-testid="footer-mobile-menu"
							tabIndex={tabIndex}
							className={FOOTER_ICON_BUTTON_SIZE}
							size="none"
							variant="quiet"
						>
							{icon}
						</Button>
					</DropdownMenuTrigger>
				</TooltipTrigger>
				<TooltipContent>{label}</TooltipContent>
			</Tooltip>
			<DropdownMenuContent side="top" align="end" sideOffset={8} collisionPadding={8} className="w-56">
				<DropdownMenuItem onSelect={onConnectMobile}>
					<Smartphone aria-hidden="true" />
					{t("settings.connectMobile")}
				</DropdownMenuItem>
				<DropdownMenuSeparator />
				<AwakeMenuItem stay={stay} />
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/**
 * The signed-in account's menu; shared by the footer row and the icon rail.
 * The header carries the full name, email and plan, which the one-line footer
 * row leaves out so nothing there has to truncate.
 */
function CloudAccountMenuContent({ side, onSignOut }: { side: "top" | "right"; onSignOut: () => void }) {
	const { t } = useTranslation();
	const { session } = useCloudSession();
	// The plan badge is self-serve billing only; a contract org has no plan to show.
	const billing = useCloudBilling();
	const plan = billing.offering.selfServeBilling ? paidPlanBadge(billing.data) : null;
	const name = accountName(session?.user);
	const email = session?.user.email;
	return (
		<DropdownMenuContent side={side} align={side === "top" ? "start" : "end"} sideOffset={8} collisionPadding={8} className="w-56">
			<div className="flex items-center gap-2.5 px-2 py-1.5">
				<AccountAvatar size="lg" user={session?.user} />
				<div className="flex min-w-0 flex-1 flex-col leading-tight">
					<span className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-foreground">
						<span className="break-words">{name}</span>
						{plan ? (
							<span className="shrink-0 rounded-full bg-status-working px-1.5 text-caption font-medium leading-4 text-white">
								{plan}
							</span>
						) : null}
					</span>
					{email && email !== name ? (
						<span className="break-all text-caption text-muted-foreground">{email}</span>
					) : null}
				</div>
			</div>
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

// CloudAccountRow: the avatar alone for an existing cloud session (the
// signed-in state), opening the account menu. The name, email and plan live in
// the menu header, so the footer row never truncates a name.
// The sign-in entry point is CloudSignInRow.
function CloudAccountRow({ tabIndex }: { tabIndex: number }) {
	const { t } = useTranslation();
	const { configured, session, status } = useCloudSession();
	const { requestSignOut, signOutDialog } = useConfirmedCloudSignOut();
	if (!configured || status !== "authenticated") return null;
	const email = session?.user.email;

	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button
					aria-label={t("shell.signedInAs", {
						email: email ?? "Orchestrator Cloud",
					})}
					// Centres the avatar under the nav and project row icons.
					className={cn(FOOTER_ICON_BUTTON_SIZE, "ml-[3px]")}
					size="none"
					tabIndex={tabIndex}
					variant="quiet"
				>
					<AccountAvatar size="sm" user={session?.user} />
				</Button>
			</DropdownMenuTrigger>
			<CloudAccountMenuContent side="top" onSignOut={requestSignOut} />
			{signOutDialog}
		</DropdownMenu>
	);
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
			<span aria-hidden="true" className="grid size-6 shrink-0 place-items-center rounded-full bg-raised text-settings-label [&_svg]:size-icon-sm">
				<User />
			</span>
		) : <User aria-hidden="true" />;
	}
	return (
		<span aria-hidden="true" className={cn(sizeClass, "grid shrink-0 place-items-center rounded-full bg-raised text-caption font-medium leading-none text-settings-label")}>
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
				"mb-1 shrink-0 rounded-lg text-left text-muted-foreground",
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

function SectionDisclosure({
	icon,
	label,
	open = true,
	onToggle,
	className,
	trailing,
	collapsible = true,
}: {
	icon?: ReactNode;
	label: string;
	open?: boolean;
	onToggle?: () => void;
	className?: string;
	/** Optional trailing control (e.g. Projects "+") — its own button, not the row. */
	trailing?: ReactNode;
	/** When false, render a static label row with no chevron, toggle, or hover fill. */
	collapsible?: boolean;
}) {
	const labelRow = (
		<>
			{icon}
			<span className="truncate">{label}</span>
			{collapsible ? (
				<ChevronRight
					aria-hidden="true"
					className={cn("size-icon-sm! shrink-0", open && "rotate-90")}
				/>
			) : null}
		</>
	);

	if (!collapsible) {
		return (
			<div className={cn(SECTION_ROW_CLASS, trailing && "pr-1", className)}>
				<div className="flex min-w-0 flex-1 items-center gap-2">
					{labelRow}
				</div>
				{trailing}
			</div>
		);
	}

	if (trailing) {
		return (
			<div
				className={cn(
					SECTION_ROW_CLASS,
					NAV_ROW_HIGHLIGHT_HOST_CLASS,
					// The toggle takes the row's left padding and the gap before the
					// trailing control, so the whole row toggles except that control.
					"gap-0 rounded-lg pl-0 pr-1",
					className,
				)}
				// Pointer clicks on row area that isn't a control (the right padding,
				// trailing wrappers' padding) toggle too; the toggle and trailing
				// buttons handle their own clicks. Keyboard users have the button.
				onClick={(event) => {
					const target = event.target as Element;
					if (event.currentTarget.contains(target) && !target.closest("button, a, input, [role='button']")) onToggle?.();
				}}
			>
				<NavRowHighlight />
				<Pressable
					aria-expanded={open}
					aria-label={label}
					className="relative z-[1] flex min-w-0 flex-1 self-stretch items-center gap-2 rounded-lg pl-2.5 pr-2 text-left"
					onClick={onToggle}
					type="button"
				>
					{labelRow}
				</Pressable>
				<span className="relative z-[1] shrink-0">{trailing}</span>
			</div>
		);
	}

	return (
		<Pressable
			aria-expanded={open}
			aria-label={label}
			className={cn(
				SECTION_ROW_CLASS,
				NAV_ROW_HIGHLIGHT_HOST_CLASS,
				"rounded-lg text-left",
				className,
			)}
			onClick={onToggle}
			type="button"
		>
			<NavRowHighlight />
			<span className="relative z-[1] flex min-w-0 flex-1 items-center gap-2">
				{labelRow}
			</span>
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
}: {
	active?: boolean;
	disabled?: boolean;
	icon: ReactNode;
	label: string;
	onClick: () => void;
	tooltip?: string;
	trailing?: string;
	/** Says what the trailing number counts, for assistive tech. */
	trailingLabel?: string;
	/** "unread": a count of things the person hasn't read, in the working blue. */
	trailingTone?: "unread" | "shortcut";
}) {
	return (
		<SidebarMenuButton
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
export function SettingsSidebarNav({ layer }: { layer: NonNullable<ReturnType<typeof useSettingsPage>> }) {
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
			<div className="flex shrink-0 flex-col px-2 pb-1 group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:px-1.5" data-sidebar-settings-nav="">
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
									<SidebarMenuItem key={id}>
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
				tooltip={t("shell.search")}
				trailing={commandPaletteShortcutLabel}
				trailingTone="shortcut"
			/>
		</SidebarMenuItem>
	);
}

function ProjectsOptionsMenu({ combine, onCombineChange }: { combine: boolean; onCombineChange: (combine: boolean) => void }) {
	const { t } = useTranslation();
	return (
		<DropdownMenu>
			<Tooltip>
				<TooltipTrigger asChild>
					<DropdownMenuTrigger asChild>
						<Button aria-label={t("shell.projectsOptions")} className={ROW_ACTION_BUTTON_CLASS} size="icon-xs" type="button" variant="quiet">
							<MoreVertical aria-hidden="true" />
						</Button>
					</DropdownMenuTrigger>
				</TooltipTrigger>
				<TooltipContent>{t("shell.projectsOptions")}</TooltipContent>
			</Tooltip>
			<DropdownMenuContent align="start" className="min-w-60" side="right">
				<DropdownMenuSegmentedRow label={t("shell.projectOnSeveralComputers")} onValueChange={(value) => onCombineChange(value === "combined")} value={combine ? "combined" : "separate"}>
					<DropdownMenuSegment onSelect={(event) => event.preventDefault()} value="separate">{t("shell.projectsSeparate")}</DropdownMenuSegment>
					<DropdownMenuSegment onSelect={(event) => event.preventDefault()} value="combined">{t("shell.projectsCombined")}</DropdownMenuSegment>
				</DropdownMenuSegmentedRow>
			</DropdownMenuContent>
		</DropdownMenu>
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
	const createProjectHostId = useUiStore((state) => state.createProjectHostId);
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
	// "Add to another computer" picks the host in the same render that opens the
	// clone source, so the flow never prepares the clone on the previous host.
	const cloneElsewhere = useUiStore((state) => state.cloneElsewhereRequest);
	const [cloneNonce, setCloneNonce] = useState(cloneElsewhere?.nonce);
	if (cloneElsewhere && cloneElsewhere.nonce !== cloneNonce) {
		setCloneNonce(cloneElsewhere.nonce);
		setHostId(cloneElsewhere.hostId === LOCAL_HOST ? undefined : cloneElsewhere.hostId);
	}
	const cloneSignal = useMemo(
		() => (cloneElsewhere && cloneElsewhere.nonce === cloneNonce ? { source: "clone" as const, nonce: cloneElsewhere.nonce, remoteUrl: cloneElsewhere.remoteUrl } : null),
		[cloneElsewhere, cloneNonce],
	);
	const [createSeen, setCreateSeen] = useState(createProjectNonce);
	if (createProjectNonce !== createSeen) {
		setCreateSeen(createProjectNonce);
		if (orchestratorMode !== "v2") setHostId(createProjectHostId);
	}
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
			// The two requests share one nonce sequence, so the newer one wins.
			sourceSignal={(cloneSignal?.nonce ?? 0) > (cloudSourceSignal?.nonce ?? 0) ? cloneSignal : cloudSourceSignal}
		>
			{({ disabled, choosePath, label }) => (
				<Tooltip>
					<TooltipTrigger asChild>
						<span className="inline-flex">
							<Button
								size="icon-xs"
								variant="quiet"
								data-telemetry-id="sidebar.new_project"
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

/**
 * The computers with a project for this repository that this project's live
 * sessions can move to. One already running an orchestrator cannot take this
 * project's orchestrator.
 */
function MoveProjectMenuItems({ workspace, onPick }: { workspace: WorkspaceSummary; onPick: (target: MoveTarget) => void }) {
	const { t } = useTranslation();
	const kit = useMenuKit();
	const { targets } = useMoveTargets({ hostId: workspace.hostId, workspaceId: workspace.id });
	const live = workspace.sessions.filter(sessionIsActive);
	if ((!live.length && !workspace.intakeMovePending) || targets.length === 0) return null;
	const orchestrator = live.some(isOrchestratorSession);
	return (
		<kit.Sub>
			<kit.SubTrigger>
				<ArrowRightLeft aria-hidden="true" />
				{t("moveProject.menu")}
			</kit.SubTrigger>
			<kit.SubContent className="min-w-40">
				{targets.map((target) => {
					const blocked = orchestrator && target.orchestrator;
					return (
						<kit.Item key={`${target.hostId}-${target.projectId}`} disabled={blocked} onSelect={() => onPick(target)}>
							<span className="flex min-w-0 flex-col">
								<span>{target.label}</span>
								<span className="max-w-64 text-xs text-muted-foreground">
									{blocked ? t("moveProject.orchestratorThere", { host: target.label }) : target.projectName}
								</span>
							</span>
						</kit.Item>
					);
				})}
			</kit.SubContent>
		</kit.Sub>
	);
}

/** Clone this project's repository onto a connected computer that does not have it yet. */
function AddToComputerMenuItems({ workspace }: { workspace: WorkspaceSummary }) {
	const { t } = useTranslation();
	const kit = useMenuKit();
	const connected = useConnectedHosts();
	const localQuery = useWorkspaceQuery();
	const remoteQuery = useRemoteWorkspaces();
	const local = localQuery.data ?? [];
	const remote = remoteQuery.data ?? [];
	const requestCloneElsewhere = useUiStore((state) => state.requestCloneElsewhere);
	if (!workspace.repoKey || !workspace.repo) return null;
	const present = new Set(hostsWithRepo(local, remote, workspace).map((host) => host.hostId));
	const candidates = [LOCAL_HOST, ...connected].filter((host) => !present.has(host) && (
		host === LOCAL_HOST ? localQuery.isSuccess : remoteQuery.loadedProjectHostIds.includes(host) && !remoteQuery.failedHostIds.includes(host)
	));
	if (candidates.length === 0) return null;
	const repo = workspace.repo;
	return (
		<kit.Sub>
			<kit.SubTrigger>
				<Monitor aria-hidden="true" />
				{t("shell.addToComputer")}
			</kit.SubTrigger>
			<kit.SubContent className="min-w-40">
				{candidates.map((host) => (
					<kit.Item key={host} onSelect={() => requestCloneElsewhere(host, repo)}>
						{host === LOCAL_HOST ? t("remote.thisComputer") : labelForHost(host) ?? host}
					</kit.Item>
				))}
			</kit.SubContent>
		</kit.Sub>
	);
}
