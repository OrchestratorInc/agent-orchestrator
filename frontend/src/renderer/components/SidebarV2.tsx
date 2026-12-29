import { WorkerLabelContext, useWorkerLabels } from "./WorkerLabelContext";
import { CloudSuggestionSidebarBanner } from "./cloud-suggestions/CloudSuggestionSidebarBanner";
import { markNavRowPending, settleNavRowPending } from "../lib/optimistic-nav-row";
import { useTelemetrySurface } from "../lib/ui-usage-telemetry";
import { noteAddProjectClosed } from "./onboarding/FirstTaskFunnel";
import { useMutationState, useQueryClient } from "@tanstack/react-query";
import { projectAvatarKey, useProjectAvatars } from "../hooks/useProjectAvatars";
import { paidPlanBadge, useCloudBilling } from "../hooks/useCloudBilling";
import { useTranslation } from "react-i18next";
import { useNavigate, useParams, useRouter, useRouterState } from "@tanstack/react-router";
import {
	AutoScrollActivator,
	DndContext,
	MeasuringStrategy,
	closestCenter,
	getClientRect,
	pointerWithin,
	type AutoScrollOptions,
	type ClientRect,
	type CollisionDetection,
	type DataRef,
	type DroppableContainer,
	type KeyboardCoordinateGetter,
	type Modifier,
	type DragEndEvent,
	type DragStartEvent,
	type UniqueIdentifier,
} from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { Archive, CalendarClock, ChevronDown, Copy, FolderPlus, LayoutGrid, Package, Gauge, LogIn, LogOut, PanelLeft, Pin, PinOff, LoaderCircle, Laptop, Monitor, Pencil, Plus, RotateCw, Search, Settings, Settings2, Trash2, User, WandSparkles, ArrowLeft, MessagesSquare, Globe, MoreHorizontal, WifiOff } from "@/components/app-icons";
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, memo, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { artifactCount, groupArtifactsByProject, withKeptArtifacts } from "../lib/artifacts";
import { useKeptArtifacts } from "../hooks/useKeptArtifacts";
import { folderScope as folderScopeOf, foldersOf, useListedFolders, useProjectFolders, type FolderScope, type ListedFolder } from "../hooks/useSessionFolders";
import { useTitleMarquee } from "../hooks/useTitleMarquee";
import { newestActiveOrchestrator, openPRs, type WorkspaceSession, type WorkspaceSummary, sessionLastMessageTimestamp, workerSessions, CLOUD_PROJECT_KIND, ownScratchpadWorkspaces, STANDALONE_PROJECT_KIND, STANDALONE_WORKSPACE_ID } from "../types/workspace";
import { getSessionRowIndicator, getSessionRowMarker, isSessionRowWorkingIndicator } from "../lib/session-presentation";
import { useCopyToClipboard } from "./SessionContextMenuItems";
import { warmSessionArtifactPreviews } from "../lib/artifact-preview";
import { spawnOrchestrator } from "../lib/spawn-orchestrator";
import { captureRendererException } from "../lib/telemetry";
import { prefetchEditorHandoffState } from "../hooks/useEditorHandoff";
import { dropdownMenuKit, MenuEntries, MenuKitContext, type MenuEntry } from "./menu-model";
import { isArchivedSession } from "../lib/standalone-archive";
import { hasTrustedApiBaseUrl } from "../lib/api-client";
import { useEdgeFade } from "../hooks/useEdgeFade";
import { canResumeAgent, resumeAgentOnOpen } from "../hooks/useCanResumeAgent";
import { workspaceQueryKey, workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { canLeaveSharedProject, useLeaveShareSupported } from "../lib/leave-share";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { useUnreadCommentThreads } from "../hooks/useCommentThreads";
import { conversationQueryKey, conversationQueryOptions, refreshLocalConversationOnce, refreshRemoteConversationOnce } from "../hooks/useConversation";
import { readChatAhead } from "../lib/bot-navigation";
import { prefetchSessionCard } from "../lib/prefetch-session-card";
import { pinSessionMutationKey, unpinSessionMutationKey, usePinSession, useUnpinSession } from "../hooks/usePinSession";
import { formatTimeCompact, formatTimeTerse } from "../lib/format-time";
import { useTerminateSession } from "../hooks/useTerminateSession";
import { useResizable } from "../hooks/useResizable";
import { KEYBOARD_SENSOR_OPTIONS, usePostDragClickGuard, useReorderSensors } from "../hooks/useRowReorder";
import { useLatestCallback } from "../hooks/useStable";
import { useCloudLocalAuth } from "../hooks/useCloudLocalAuth";
import { useLocalSignInDialogStore } from "../stores/local-signin-dialog-store";
import { useShellMaybe } from "../lib/shell-context";
import { hostConnectionState, hostStatusText, isHostPending, offlineReason } from "../lib/remote-host-offline";
import { useUpdateStatus } from "../hooks/useUpdateStatus";
import { MAX_SESSION_DISPLAY_NAME_LEN, useSessionRename } from "../hooks/useSessionRename";
import { setSessionPreviewDragSuppressed, useSessionPreviewHover } from "../hooks/useSessionPreviewHover";
import { type AppShortcutId, effectiveShortcutBindings, shortcutBindingKeys } from "../../shared/shortcuts";
import { wrappedInSeason } from "../../shared/wrapped";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuTrigger,
} from "./ui/context-menu";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "./ui/hover-card";
import { cardQuestions } from "./chat/BotQuestionCard";
import { requestChatItemFocus } from "../lib/chat-item-focus";
import { useBotOpenQuestion, type BotOpenQuestion } from "../hooks/useBotOpenQuestion";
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
import { Button } from "./ui/button";
import { Pressable } from "./ui/pressable";
import { menuFocusReturnTarget } from "./ui/menu-focus";
import { lastProjectId } from "../lib/last-project";
import { Tooltip, TooltipContent, TooltipTrigger, openOnKeyboardFocusOnly } from "./ui/tooltip";
import { CloudMark } from "./CloudMark";
import { AgentAvatar } from "./AgentAvatar";
import { agentLabel } from "../lib/agent-options";
import { ProjectIcon } from "./ProjectIcon";
import { useProjectOrchestratorAction } from "../hooks/useProjectOrchestratorAction";
import { OrchestratorIcon } from "./icons";
import { Badge } from "./ui/badge";
import { useHostRetry } from "./HostOfflineStatus";
import { cn } from "../lib/utils";
import { sessionPRLine } from "../lib/session-pr-line";
import { isSessionTitleNaming, sessionBranchPresentation } from "../lib/session-branch";
import { recordManualWorkerOpen } from "../lib/session-management-telemetry";
import { FooterDevicesMenu } from "./FooterDevicesMenu";
import { SidebarToastSlot } from "./SidebarToastSlot";
import { NotificationCenter } from "./NotificationCenter";
import { useNotificationsRevampEnabled } from "../lib/notifications-revamp";
import { SidebarHarnessUpdateBadge, SidebarHarnessUpdateRail } from "./SidebarHarnessUpdate";
import { FOOTER_RAIL_BUTTON_CLASS, SidebarUpdateRail, SidebarUpdateRow } from "./SidebarUpdate";
import { SettingsSaveStatus, useSettingsPage, type SettingsSearchResult } from "./SettingsDialog";
import { Input } from "./ui/input";
import { useBotChatStyle, useUiStore } from "../stores/ui-store";
import { useSidebarOrderStore } from "../stores/sidebar-order-store";
import { useBotLastMessage } from "../hooks/useBotLastMessage";
import { countUnreadAssistantMessages } from "../lib/bot-message-preview";
import { botFaceKey, useBotFace } from "../stores/bot-face-store";
import { isSessionUnread, sessionReadKey, sharedReadState, useMarkBotChatRead, useSessionReadStore, useSessionUnread } from "../stores/session-read-store";
import { orchestratorActivityTime, sharedSessionsGroup, STANDALONE_SESSIONS_GROUP, useSidebarViewStore, type NewWorker, type SidebarDensity, type SidebarOrchestratorSort, type SidebarSessionSort } from "../stores/sidebar-view-store";
import { useWorkspaceMembers } from "../hooks/useTeams";
import type { CloudCpOrgMember } from "../lib/cloud-cp";
import { PersonAvatar, TeamTile } from "./teams/TeamVisuals";
import { isUrgentMarker } from "../hooks/useSidebarGroup";
import { applyOrder, arrangeProjectSessions, coverGroupOrder, EMPTY_GROUP_ORDER, FLAT_ATTENTION_ORDER_KEY, FLAT_SESSION_ORDER_KEY, isPinnedWorker, orderedSidebarProjects, pinnedFolderId, placeInGroupOrder, slotAmong, type GroupOrder, type PlaceSession, type SessionPlace } from "../lib/sidebar-order";
import { useKeybindingsStore } from "../stores/keybindings-store";
import { ConfirmDialog } from "./ConfirmDialog";
import { useSettings } from "../hooks/useSettings";
import { removeRemoteHost } from "../lib/remote-host-removal";
import { SessionArchiveDialog, type SessionArchiveChoice } from "./SessionArchiveDialog";
import { CreateProjectFlow, type CloneProjectInput, type CreateProjectInput } from "./CreateProjectFlow";
import { ResizeHandle } from "./ResizeHandle";
import { DropOutline, FolderDraftRow, FolderHomeContext, FolderScopeContext, keepFocusWhileNamingFolder, ProjectFolderDrag, SessionRowMenuItems, SidebarFolderRow, type FolderSignal } from "./SidebarProjectFolders";
import { SidebarSectionsSplit } from "./SidebarSectionsSplit";
import { NAV_ROW_HIGHLIGHT_HOST_CLASS, NavRowHighlight } from "./NavRowHighlight";
import { observeWorkingRow, SessionActivityGlyph, SessionMarkerIcon } from "./SessionMarkerGlyph";
import { SessionMessageAge, SessionStatusDot } from "./SessionRowStatus";
import { ReplyBadge } from "./OrchestratorReplyIcon";
import { BotMascot } from "./bots/BotMascot";
import { projectBotViewId } from "./bots/bot-ops";
import { useNewOrchestratorEntry } from "./projectbots/NewOrchestratorOnboarding";
import { type BotWorkspace, isProjectBotWorkspace, orchestratorPlaceKey, orchestratorPlacesLabelled, orchestratorSidebarLayout, type OrchestratorPlace, ProjectOrchestratorsRail, shownSidebarOrchestrators, sidebarOrchestrators, sidebarWorkerOwners, projectBotTarget, useOpenProjectBotView, useProjectBotViewActive } from "./projectbots/ProjectBotsSidebar";
import { NeedsYouSection } from "./SessionQuickDetails";
import { isMacPlatform } from "../lib/platform";
import { useCloudSession } from "../lib/cloud-session";
import { useCloudMeUserId } from "../hooks/useCloudMeUserId";
import { renameRemoteHost, type RemoteHost } from "../hooks/useRemoteHosts";
import { projectNavigateTarget, sessionNavigateTarget } from "../lib/navigate-to-session";
import { isNewChatLocation, isNewChatPathname, openNewTask } from "../lib/open-new-task";
import { runAppShortcut } from "../hooks/useAppShortcut";
import { LOCAL_HOST, sessionUiKey } from "../lib/hosts";
import { openPR } from "../lib/pr-tabs";
import { requestSessionSearchReveal } from "../lib/session-search-reveal";
import { opensInMainView, opensInPanel, sessionTabView, type SessionOpenOptions } from "../lib/session-panel";
import { type NeedsYouItem, useNeedsYou } from "../hooks/useNeedsYou";
import { aoBridge } from "../lib/bridge";
import { stopOwnPointerDown } from "../lib/row-actions-events";
import { liftSidebarBot, liftSidebarSession } from "../lib/reference-drag";
import { focusShownSessionPane } from "../lib/session-pane-target";
import { SortableDropLine, type SortableDropOrder } from "./SortableDropLine";
import { prefetchWrapped } from "./wrapped/prefetch";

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

const ORCHESTRATORS_DND_ID = "sidebar-orchestrators";

const PLACE_SORTABLE_PREFIX = "place:";
const placeSortableId = (key: string) => `${PLACE_SORTABLE_PREFIX}${key}`;
const placeKeyOf = (id: string) => id.slice(PLACE_SORTABLE_PREFIX.length);
const isPlaceDrag = (entry: { data?: DataRef } | null | undefined) => entry?.data?.current?.kind === "place";
const isPinnedOrchestrator = (entry: { data: DataRef } | null | undefined) => entry?.data.current?.pinned === true;
const sameDropSide = (a: { data: DataRef } | null | undefined, b: { data: DataRef }) => isPinnedOrchestrator(a) === isPinnedOrchestrator(b) && a?.data.current?.place === b.data.current?.place;

/** dnd-kit's drop-target map, holding only one side of the orchestrator pin boundary. */
class SamePinDroppables extends Map<UniqueIdentifier, DroppableContainer> {
	override get(id: UniqueIdentifier | null | undefined) {
		return id == null ? undefined : super.get(id);
	}
	toArray() {
		return Array.from(this.values());
	}
	getEnabled() {
		return this.toArray().filter((container) => !container.disabled);
	}
	getNodeFor(id: UniqueIdentifier | null | undefined) {
		return this.get(id)?.node.current ?? undefined;
	}
}

// Pins and the rest each sort among themselves, by keyboard as by pointer.
const orchestratorKeyboardCoordinates: KeyboardCoordinateGetter = (event, args) => {
	const { active, droppableContainers } = args.context;
	const scoped = new SamePinDroppables(droppableContainers.getEnabled().filter((container) => sameDropSide(active, container)).map((container): [UniqueIdentifier, DroppableContainer] => [container.id, container]));
	return sortableKeyboardCoordinates(event, { ...args, context: { ...args.context, droppableContainers: scoped } });
};
const ORCHESTRATOR_KEYBOARD_SENSOR_OPTIONS = { ...KEYBOARD_SENSOR_OPTIONS, coordinateGetter: orchestratorKeyboardCoordinates };

// The keyboard puts the dragged row's bottom on a later target's bottom and its top on an earlier one's top; rows with workers differ in height.
const closestEdge: CollisionDetection = ({ active, collisionRect, droppableContainers, droppableRects }) => {
	const home = droppableRects.get(active.id);
	const below = Boolean(home && collisionRect.top > home.top);
	return droppableContainers
		.flatMap((container) => {
			const rect = droppableRects.get(container.id);
			const value = rect ? (below ? Math.abs(rect.bottom - collisionRect.bottom) : Math.abs(rect.top - collisionRect.top)) : null;
			return value === null ? [] : [{ id: container.id, data: { droppableContainer: container, value } }];
		})
		.sort((a, b) => a.data.value - b.data.value);
};

// Rows with workers are tall, so the target is the row under the pointer, or the nearest one to it.
const orchestratorCollisions: CollisionDetection = (args) => {
	const scoped = { ...args, droppableContainers: args.droppableContainers.filter((container) => sameDropSide(args.active, container)) };
	const pointer = args.pointerCoordinates;
	if (!pointer) return closestEdge(scoped);
	const pointed = pointerWithin(scoped);
	if (pointed.length) return pointed;
	return closestCenter({ ...scoped, collisionRect: { top: pointer.y, bottom: pointer.y, left: pointer.x, right: pointer.x, width: 0, height: 0 } });
};

type SortableRow = ReturnType<typeof useSortable>;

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

/** Starts the top fade below a stuck orchestrator row; CSS (`[data-orchestrator-workers-window]`) hides the workers under it, in step with the compositor's scroll. */
function keepStuckOrchestratorRowsClear(scroller: HTMLElement): () => void {
	const wrapper = scroller.parentElement;
	let fadeOffset: number | null = null;
	let scrollPadding = 0;
	const update = () => {
		const scrollerTop = scroller.getBoundingClientRect().top;
		let nextFadeOffset: number | null = null;
		let rowHeight = 0;
		for (const workers of scroller.querySelectorAll<HTMLElement>("[data-orchestrator-group] > [data-orchestrator-workers-window] > [data-orchestrator-workers]")) {
			const row = workers.parentElement?.parentElement?.querySelector<HTMLElement>(":scope > [data-orchestrator-row]");
			if (!row) continue;
			const rowRect = row.getBoundingClientRect();
			rowHeight = Math.max(rowHeight, Math.round(rowRect.height));
			const covered = Math.max(0, Math.round(rowRect.bottom - workers.getBoundingClientRect().top));
			if (covered > 0 && rowRect.top >= scrollerTop - 1) nextFadeOffset = Math.round(rowRect.bottom - scrollerTop);
		}
		if (rowHeight !== scrollPadding) {
			scrollPadding = rowHeight;
			if (rowHeight > 0) scroller.style.scrollPaddingTop = `${rowHeight}px`;
			else scroller.style.removeProperty("scroll-padding-top");
		}
		if (nextFadeOffset === fadeOffset) return;
		fadeOffset = nextFadeOffset;
		if (nextFadeOffset === null) {
			wrapper?.style.removeProperty("--edge-fade-start-offset");
			scroller.removeAttribute("data-fade-start-offset");
		} else {
			wrapper?.style.setProperty("--edge-fade-start-offset", `${nextFadeOffset}px`);
			scroller.setAttribute("data-fade-start-offset", "");
		}
	};
	const onTransitionEnd = (event: TransitionEvent) => {
		if (event.propertyName === "transform") update();
	};
	const content = scroller.firstElementChild;
	update();
	scroller.addEventListener("scroll", update, { passive: true });
	scroller.addEventListener("transitionend", onTransitionEnd);
	const resizeObserver = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
	resizeObserver?.observe(scroller);
	if (content) resizeObserver?.observe(content);
	const mutationObserver = typeof MutationObserver === "undefined" ? undefined : new MutationObserver(update);
	if (content) mutationObserver?.observe(content, { childList: true });
	return () => {
		scroller.removeEventListener("scroll", update);
		scroller.removeEventListener("transitionend", onTransitionEnd);
		resizeObserver?.disconnect();
		mutationObserver?.disconnect();
		wrapper?.style.removeProperty("--edge-fade-start-offset");
		scroller.removeAttribute("data-fade-start-offset");
		scroller.style.removeProperty("scroll-padding-top");
	};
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
function sidebarMinWidth(): number {
	return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, toolbarFit()));
}

function toolbarFit(): number {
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
/** Section scrollers fill the height their flex parent leaves them and scroll inside it. */
const SECTION_SCROLLER_CLASS =
	"scrollbar-none overflow-y-auto overflow-x-hidden overscroll-contain group-data-[collapsible=icon]:overflow-visible";
const SECTION_LIST_SCROLLER_CLASS = `${SECTION_SCROLLER_CLASS} min-h-0 flex-1`;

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
type SidebarProps = {
	inlineSidebarToggle?: boolean;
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
	const goWrapped = useCallback(() => void navigate({ to: "/wrapped" }), [navigate]);
	const goThreads = useCallback(() => void navigate({ to: "/threads" }), [navigate]);
	const goUsage = useCallback(() => void navigate({ to: "/usage" }), [navigate]);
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
		// Settings is a modal — open it in place so the current page (session
		// terminal, board, etc.) stays underneath.
		goGlobalSettings,
		goMobileDevices,
		goSettings,
		goProject,
		goSession,
	}), [goArtifacts, goWrapped, goAutomations, goThreads, goUsage, goMobileDevices, goGlobalSettings, goHome, goProject, goSession, goSettings, params.hostId, params.projectId, params.sessionId, pathname]);
}

// The sidebar's resize line traces the center panel's left border, wherever its inset puts it.
const centerPanelEdge = () => document.querySelector(".center-panel-surface");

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

export const SidebarV2 = memo(function SidebarV2({
	inlineSidebarToggle = false,
	underTopbar = true,
	topbarOffset = "toolbar",
	workspaceError,
	workspaces,
	remoteHosts = [],
	onCreateRemoteProject,
	onInitializeRemoteProject,
	onOpenRemoteProject = () => undefined,
	onConfigureRemoteProject = () => undefined,
	onRemoveRemoteProject = () => undefined,
	remoteWorkspaces = [],
	onCloneProject,
	onCreateProject,
	onInitializeProject,
	onRemoveProject,
	resizeAuxiliaryTargetRef,
}: SidebarProps) {
	const { t } = useTranslation();
	const remoteNavigate = useNavigate();
	const selection = useSelection();
	const { isMobile, state, setOpen, toggleSidebar } = useSidebar();
	const isCollapsed = state === "collapsed";
	const clearTopbar = underTopbar && (!inlineSidebarToggle || isCollapsed);
	const notificationsRevamp = useNotificationsRevampEnabled();
	const footerBell = !notificationsRevamp || isMobile || isCollapsed ? null : <NotificationCenter placement="footer" />;
	const railBell = notificationsRevamp && !isMobile && isCollapsed ? <NotificationCenter placement="rail" /> : null;
	const collapsible = SIDEBAR_COLLAPSIBLE;
	// List behavior (force-open sections, lifted Show more caps) belongs to the
	// icon rail only; toggling an offcanvas sidebar must not change any list.
	const isIconRail = isCollapsed && collapsible === "icon";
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
	useLayoutEffect(() => {
		// Offcanvas: the panel slides off-screen on collapse — no need to hide content.
		// Reveal immediately on expand so there's no fade-in delay.
		if (!isCollapsed) {
			setExpandedChromeVisible(true);
		}
	}, [isCollapsed]);

	const density = useSidebarViewStore((state) => state.density);

	const activeSessionKey = selection.activeSessionId ?? selection.activeRemoteSessionId;
	useEffect(() => {
		if (!activeSessionKey || isCollapsed) return;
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
			// Not rendered yet: retry over the next few frames.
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
			document.querySelector<HTMLElement>("[data-sidebar-titlebar]"),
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
		cacheMinDuringDrag: true,
		max: SIDEBAR_MAX_WIDTH,
		edge: "right",
		reclampOnWindowResize: true,
		onExpand: () => setOpen(true),
	});
	const toolbarShown = !settingsPage && state === "expanded";
	useEffect(() => {
		if (!toolbarShown) return;
		const strip = resizeScopeRef.current?.querySelector<HTMLElement>("[data-sidebar-nav-strip]");
		if (!strip) return;
		if (strip.scrollWidth > strip.clientWidth + 0.5) reclampSidebarWidth();
		const observer = new MutationObserver(reclampSidebarWidth);
		observer.observe(strip, { childList: true });
		return () => observer.disconnect();
	}, [toolbarShown, reclampSidebarWidth]);

	const projectOrder = useSidebarOrderStore((state) => state.projectOrder);
	const pendingCreatedProjectIds = useSidebarOrderStore((state) => state.pendingCreatedProjectIds);
	const pinnedProjectIds = useSidebarOrderStore((state) => state.pinnedProjectIds);
	useLayoutEffect(() => {
		// Preserve absent IDs in place: creation can publish its order before the
		// query snapshot arrives. Reconcile before paint so a late snapshot cannot
		// briefly show older, newly discovered projects above that creation.
		useSidebarOrderStore.getState().reconcileProjectOrder(workspaces.map((workspace) => workspace.id));
	}, [workspaces, pendingCreatedProjectIds]);
	const orderedWorkspaces = useMemo(
		() => orderedSidebarProjects(workspaces, projectOrder, pinnedProjectIds),
		[pinnedProjectIds, projectOrder, workspaces],
	);

	const projectWorkspaces = useMemo(() => {
		const scratchpads = new Set(ownScratchpadWorkspaces(orderedWorkspaces));
		return orderedWorkspaces.filter((workspace) => !scratchpads.has(workspace));
	}, [orderedWorkspaces]);
	const orchestratorProjectIds = useSidebarViewStore((state) => state.orchestratorProjectIds);
	const orchestratorOrder = useSidebarViewStore((state) => state.orchestratorOrder);
	const orchestratorActivityAt = useSidebarViewStore((state) => state.orchestratorActivityAt);
	const orchestratorSort = useSidebarViewStore((state) => state.orchestratorSort);
	const pinnedOrchestratorIds = useSidebarViewStore((state) => state.pinnedOrchestratorIds);
	const workerOwners = useMemo(() => sidebarWorkerOwners([...workspaces, ...remoteWorkspaces]), [workspaces, remoteWorkspaces]);
	const cloudUserId = useCloudMeUserId();
	const sortedBots = useMemo(
		() => sidebarOrchestrators(projectWorkspaces, remoteWorkspaces, { orchestratorProjectIds, orchestratorOrder, orchestratorSort, orchestratorActivityAt, pinnedOrchestratorIds, cloudUserId }, workerOwners),
		[projectWorkspaces, remoteWorkspaces, orchestratorProjectIds, orchestratorOrder, orchestratorSort, orchestratorActivityAt, pinnedOrchestratorIds, cloudUserId, workerOwners],
	);
	const placeOrder = useSidebarViewStore((state) => state.placeOrder);
	const orchestratorLayout = useMemo(() => orchestratorSidebarLayout(sortedBots, pinnedOrchestratorIds, remoteHosts, placeOrder), [sortedBots, pinnedOrchestratorIds, remoteHosts, placeOrder]);
	const listedBots = useMemo(() => [...orchestratorLayout.pinned, ...orchestratorLayout.places.flatMap((place) => place.projects)], [orchestratorLayout]);
	// The projectless workspace holds the global orchestrator's session, so the
	// Orchestrators rail can pin the All projects row above the listed projects.
	const standaloneWorkspace = useMemo((): WorkspaceSummary => {
		const scratchpads = ownScratchpadWorkspaces(workspaces);
		const local = scratchpads.find((workspace) => workspace.kind === STANDALONE_PROJECT_KIND);
		if (scratchpads.length === 1 && local) return local;
		return {
			...(local ?? { id: STANDALONE_WORKSPACE_ID, name: t("standalone.workspaceName"), kind: STANDALONE_PROJECT_KIND, path: "" }),
			sessions: scratchpads.flatMap((workspace) => workspace.sessions),
		};
	}, [t, workspaces]);
	const localAvatars = useProjectAvatars(projectWorkspaces);
	const remoteAvatars = useProjectAvatars(remoteWorkspaces);
	const projectAvatars = useMemo(() => new Map([...localAvatars, ...remoteAvatars]), [localAvatars, remoteAvatars]);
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

	const sessionSort = useSidebarViewStore((state) => state.sessionSort);
	const sessionOrders = useSidebarViewStore((state) => state.sessionOrders);
	const { listEntries, sharedGroups, nestedOwners, workersByProject } = useMemo(() => {
		const workersByProject = new Map<string, SidebarListEntry[]>();
		const listedOwners = new Map<WorkspaceSummary, string>(listedBots.map((project) => [project, sessionUiKey(project.id, project.hostId)]));
		const nestedOwners = new Map<string, string>();
		const hostLabels = new Map(remoteHosts.map((host) => [host.hostId, host.label]));
		const scratchpads = new Set(ownScratchpadWorkspaces(workspaces));
		const entries: SidebarListEntry[] = [];
		const shared = new Map<string, { sharer: Sharer; entries: SidebarListEntry[] }>();
		const seen = new Set<string>();
		const add = (workspace: WorkspaceSummary, routeOf: (session: WorkspaceSession) => string) => {
			for (const session of workerSessions(workspace.sessions)) {
				if (isArchivedSession(session)) continue;
				const hostId = session.hostId ?? workspace.hostId;
				const key = sessionUiKey(session.id, hostId);
				if (seen.has(key)) continue;
				seen.add(key);
				const project = workerOwners.get(key);
				const owner = project && listedOwners.get(project);
				const entry: SidebarListEntry = {
					key,
					session,
					routeProjectId: routeOf(session),
					hostId,
					hostLabel: hostId ? (hostLabels.get(hostId) ?? hostId) : undefined,
					cloud: Boolean(session.cloud),
				};
				const sharer = owner ? undefined : sessionSharer(session, workspace, cloudUserId);
				if (sharer) {
					const group = shared.get(sharer.key);
					if (group) group.entries.push(entry);
					else shared.set(sharer.key, { sharer, entries: [entry] });
				} else if (!owner) entries.push(entry);
				else {
					nestedOwners.set(key, owner);
					const workers = workersByProject.get(owner);
					if (workers) workers.push(entry);
					else workersByProject.set(owner, [entry]);
				}
			}
		};
		for (const workspace of workspaces) {
			// A Cloud standalone agent opens on its own project's route, a local one on the scratchpad's.
			add(workspace, scratchpads.has(workspace)
				? (session) => (session.cloud ? session.workspaceId : STANDALONE_WORKSPACE_ID)
				: () => workspace.id);
		}
		for (const workspace of remoteWorkspaces) add(workspace, () => workspace.id);
		for (const [owner, workers] of workersByProject) workersByProject.set(owner, orderListEntries(workers, orchestratorSort, sessionOrders[owner]));
		const sharedGroups = [...shared.values()].map(({ sharer, entries: sharedEntries }): SharedGroup => {
			const group = sharedSessionsGroup(sharer.key);
			return { sharer, group, entries: orderListEntries(sharedEntries, sessionSort, sessionOrders[group] ?? sessionOrders[STANDALONE_SESSIONS_GROUP]) };
		});
		return { listEntries: orderListEntries(entries, sessionSort, sessionOrders[STANDALONE_SESSIONS_GROUP]), sharedGroups, nestedOwners, workersByProject };
	}, [cloudUserId, listedBots, orchestratorSort, remoteHosts, remoteWorkspaces, sessionOrders, sessionSort, workerOwners, workspaces]);
	const sharedOpen = useSidebarViewStore((state) => state.sharedOpen);
	const setSharedOpen = useSidebarViewStore((state) => state.setSharedOpen);
	const collapsedSharers = useSidebarViewStore((state) => state.collapsedSharers);
	const setSharerCollapsed = useSidebarViewStore((state) => state.setSharerCollapsed);
	const teammateOrgId = sharedGroups.find((group) => group.sharer.userId)?.entries[0]?.session.cloud?.orgId ?? "";
	const teammates = useWorkspaceMembers(teammateOrgId, Boolean(teammateOrgId)).data;
	const sharedSections = useMemo(
		() => labelSharedGroups(sharedGroups, teammates, sessionSort, t("teams.someone")),
		[sessionSort, sharedGroups, t, teammates],
	);
	const activeListKey = selection.activeRemoteHostId && selection.activeRemoteSessionId
		? sessionUiKey(selection.activeRemoteSessionId, selection.activeRemoteHostId)
		: selection.activeSessionId;
	const expandedBots = useSidebarViewStore((state) => state.expandedBots);
	const collapsedPlaces = useSidebarViewStore((state) => state.collapsedPlaces);
	const setPlaceCollapsed = useSidebarViewStore((state) => state.setPlaceCollapsed);
	const setWorkersExpanded = useSidebarViewStore((state) => state.setWorkersExpanded);
	const sessionsOpen = useSidebarViewStore((state) => state.sessionsOpen);
	const setSessionsOpen = useSidebarViewStore((state) => state.setSessionsOpen);
	const pinnedOpen = useSidebarViewStore((state) => state.pinnedOpen);
	const setPinnedOpen = useSidebarViewStore((state) => state.setPinnedOpen);
	const pinnedKeys = useMemo(() => new Set(orchestratorLayout.pinned.map((project) => sessionUiKey(project.id, project.hostId))), [orchestratorLayout]);
	const toggleWorkers = useLatestCallback((key: string) => setWorkersExpanded(key, !expandedBots.get(key)));
	const projectFolders = useListedFolders(listedBots);
	const standaloneFolders = useProjectFolders(STANDALONE_FOLDER_SCOPE);
	const [standaloneRootOver, setStandaloneRootOver] = useState(false);
	const sessionsHeaderRef = useRef<HTMLDivElement>(null);
	const collapsedFolders = useSidebarViewStore((state) => state.collapsedFolders);
	const newWorkers = useSidebarViewStore((state) => state.newWorkers);
	useEffect(() => {
		const added: string[] = [];
		for (const workers of workersByProject.values()) {
			for (const { key, session } of workers) {
				if (listedWorkerKeys.has(key)) continue;
				listedWorkerKeys.add(key);
				const createdAt = session.createdAt ? Date.parse(session.createdAt) : Number.NaN;
				if (Date.now() - createdAt < NEW_WORKER_MS) added.push(key);
			}
		}
		useSidebarViewStore.getState().addNewWorkers(added);
	}, [workersByProject]);
	useEffect(() => useSidebarViewStore.getState().noteSessionOpened(activeListKey), [activeListKey, newWorkers]);
	useEffect(() => {
		const { setFolderCollapsed } = useSidebarViewStore.getState();
		for (const [key, { addedAt }] of newWorkers) {
			if (revealedWorkerKeys.has(key) || Date.now() - addedAt > NEW_WORKER_REVEAL_MS) continue;
			const owner = nestedOwners.get(key);
			const folder = owner ? foldersOf(projectFolders, owner)?.find((candidate) => candidate.sessionKeys.includes(key)) : undefined;
			if (!folder) continue;
			revealedWorkerKeys.add(key);
			if (folder.collapsed) setFolderCollapsed(folder.id, false);
		}
	}, [nestedOwners, newWorkers, projectFolders]);
	const openFolderOf = useLatestCallback((owner: string | null, key: string) => {
		const folders = owner === null ? standaloneFolders : foldersOf(projectFolders, owner);
		const entry = (owner === null ? listEntries : workersByProject.get(owner))?.find((candidate) => candidate.key === key);
		const { setFolderCollapsed } = useSidebarViewStore.getState();
		if (folders?.length && entry && isPinnedWorker(entry.session)) {
			setFolderCollapsed(pinnedFolderId(owner ?? STANDALONE_FOLDER_SCOPE.key), false);
			return true;
		}
		const folder = folders?.find((candidate) => candidate.sessionKeys.includes(key));
		if (folder?.collapsed) setFolderCollapsed(folder.id, false);
		return folder !== undefined;
	});
	const lastSelection = useRef(activeListKey);
	const lastSharer = useRef<string | null>(null);
	const pendingReveal = useRef<{ owner: string | null; key: string } | null>(null);
	useEffect(() => {
		const changed = lastSelection.current !== activeListKey;
		if (changed) pendingReveal.current = null;
		const sharedSection = activeListKey ? sharedSections.find((section) => section.entries.some((entry) => entry.key === activeListKey)) : undefined;
		const sharerKey = sharedSection?.sharer.key ?? null;
		const movedToShared = !changed && sharerKey !== null && sharerKey !== lastSharer.current;
		lastSharer.current = sharerKey;
		if (activeListKey) {
			const owner = nestedOwners.get(activeListKey);
			if (owner) {
				if (changed || !expandedBots.has(owner)) setWorkersExpanded(owner, true);
				if (changed) pendingReveal.current = { owner, key: activeListKey };
				if (changed && pinnedKeys.has(owner)) setPinnedOpen(true);
				const ownerProject = changed && !pinnedKeys.has(owner) ? listedBots.find((project) => sessionUiKey(project.id, project.hostId) === owner) : undefined;
				const ownerPlace = ownerProject ? orchestratorPlaceKey(ownerProject) : undefined;
				if (ownerPlace && collapsedPlaces.includes(ownerPlace)) setPlaceCollapsed(ownerPlace, false);
			} else if (changed || movedToShared) {
				if (sharedSection) {
					setSharedOpen(true);
					setSharerCollapsed(sharedSection.sharer.key, false);
				} else if (!listEntries.some((entry) => entry.key === activeListKey)) {
					lastSelection.current = undefined;
					return;
				} else {
					setSessionsOpen(true);
					pendingReveal.current = { owner: null, key: activeListKey };
				}
			}
		}
		lastSelection.current = activeListKey;
	}, [activeListKey, collapsedPlaces, expandedBots, listedBots, nestedOwners, listEntries, pinnedKeys, setPlaceCollapsed, setWorkersExpanded, setSessionsOpen, setPinnedOpen, sharedSections, setSharedOpen, setSharerCollapsed]);
	const revealedOnMount = useRef(false);
	useEffect(() => {
		if (revealedOnMount.current || !activeListKey) return;
		const owner = nestedOwners.get(activeListKey) ?? (listEntries.some((entry) => entry.key === activeListKey) ? null : undefined);
		if (owner === undefined) return;
		revealedOnMount.current = true;
		pendingReveal.current ??= { owner, key: activeListKey };
	}, [activeListKey, listEntries, nestedOwners]);
	useEffect(() => {
		const reveal = pendingReveal.current;
		if (reveal && openFolderOf(reveal.owner, reveal.key)) pendingReveal.current = null;
	}, [activeListKey, nestedOwners, listEntries, projectFolders, standaloneFolders, openFolderOf]);
	useEffect(() => {
		const visible: string[] = [];
		const all: string[] = [];
		const shown = new Set(shownSidebarOrchestrators(orchestratorLayout, { pinnedOpen, collapsedPlaces }).map((project) => sessionUiKey(project.id, project.hostId)));
		for (const project of listedBots) {
			const key = sessionUiKey(project.id, project.hostId);
			const projectFolderList = (folderScopeOf(project) && foldersOf(projectFolders, key)) || [];
			const { lifted, pinned, folders, rest } = arrangeProjectSessions(
				workersByProject.get(key) ?? [],
				projectFolderList,
				projectFolderList.length > 0,
				projectFolderList.length > 0 ? (entry, filed) => liftsAboveFolders(entry, filed, newWorkers) : undefined,
			);
			const sectionOpen = shown.has(key);
			const add = (workers: readonly SidebarListEntry[], open = true) => {
				for (const worker of workers) {
					all.push(worker.key);
					if (open && sectionOpen && expandedBots.get(key)) visible.push(worker.key);
				}
			};
			add(pinned, !(projectFolderList.length > 0 && collapsedFolders.has(pinnedFolderId(key))));
			add(lifted);
			for (const { folder, entries } of folders) add(entries, !folder.collapsed);
			add(rest);
		}
		const standaloneFolderList = standaloneFolders ?? [];
		const standalone = arrangeProjectSessions(listEntries, standaloneFolderList, standaloneFolderList.length > 0);
		const keys = (entries: readonly SidebarListEntry[]) => entries.map((entry) => entry.key);
		const standalonePinnedShown = !(standaloneFolderList.length > 0 && collapsedFolders.has(pinnedFolderId(STANDALONE_FOLDER_SCOPE.key)));
		const shownSessions = [...(standalonePinnedShown ? keys(standalone.pinned) : []), ...standalone.folders.flatMap(({ folder, entries }) => (folder.collapsed ? [] : keys(entries))), ...keys(standalone.rest)];
		const sessions = [...keys(standalone.pinned), ...standalone.folders.flatMap(({ entries }) => keys(entries)), ...keys(standalone.rest)];
		const shownShared = sharedOpen ? sharedSections.flatMap((section) => (collapsedSharers.includes(section.sharer.key) ? [] : keys(section.entries))) : [];
		const sharedSessions = sharedSections.flatMap((section) => keys(section.entries));
		const { setSessionOrder, clearSessionOrder } = useSidebarOrderStore.getState();
		setSessionOrder(FLAT_SESSION_ORDER_KEY, (sessionsOpen ? visible.concat(shownSessions) : visible).concat(shownShared));
		setSessionOrder(FLAT_ATTENTION_ORDER_KEY, all.concat(sessions, sharedSessions));
		return () => {
			clearSessionOrder(FLAT_SESSION_ORDER_KEY);
			clearSessionOrder(FLAT_ATTENTION_ORDER_KEY);
		};
	}, [collapsedFolders, collapsedPlaces, collapsedSharers, expandedBots, listedBots, listEntries, newWorkers, orchestratorLayout, pinnedOpen, projectFolders, sessionsOpen, sharedOpen, sharedSections, standaloneFolders, workersByProject]);
	const openListEntry = useLatestCallback((entry: SidebarListEntry) => {
		recordManualWorkerOpen(entry.key);
		if (entry.hostId) void remoteNavigate(sessionNavigateTarget(entry.routeProjectId, entry.session.id, entry.hostId));
		else selection.goSession(entry.routeProjectId, entry.session.id);
	});
	const seedSessionOrders = (keepSaved: boolean) => {
		const view = useSidebarViewStore.getState();
		const seeded: Record<string, GroupOrder> = {};
		for (const { group, entries } of [{ group: STANDALONE_SESSIONS_GROUP, entries: listEntries }, ...sharedGroups]) {
			if (!keepSaved || !keepsGroupOrder(view.sessionOrders[group], entries)) seeded[group] = entryGroupOrder(entries.map((entry) => entry.key), entries);
		}
		if (Object.keys(seeded).length > 0) view.setSessionOrders(seeded);
	};
	const changeSessionSort = useLatestCallback((sort: SidebarSessionSort) => {
		if (sort === "manual") seedSessionOrders(true);
		useSidebarViewStore.getState().setSessionSort(sort);
	});
	const reorderSessionGroup = useLatestCallback((group: string, entries: readonly SidebarListEntry[], next: string[]) => {
		const view = useSidebarViewStore.getState();
		if (view.sessionSort !== "manual") {
			seedSessionOrders(false);
			view.setSessionSort("manual");
		}
		view.setSessionOrders({ [group]: entryGroupOrder(next, entries) });
	});
	const placeListEntry = useLatestCallback((place: SessionPlace) => {
		const view = useSidebarViewStore.getState();
		if (view.sessionSort !== "manual") {
			seedSessionOrders(false);
			view.setSessionSort("manual");
		}
		return placeSession(STANDALONE_SESSIONS_GROUP, listEntries, place);
	});
	const reorderListEntries = useLatestCallback((next: string[]) => reorderSessionGroup(STANDALONE_SESSIONS_GROUP, listEntries, next));
	const pendingPinOf = (mutation: { state: { variables: unknown } }) => (mutation.state.variables as WorkspaceSession | undefined)?.id ?? "";
	const pendingPins = useMutationState({ filters: { mutationKey: pinSessionMutationKey, status: "pending" }, select: pendingPinOf });
	const pendingUnpins = useMutationState({ filters: { mutationKey: unpinSessionMutationKey, status: "pending" }, select: pendingPinOf });
	const unsettledPinIds = [...pendingPins, ...pendingUnpins].sort().join("\n");
	useEffect(() => {
		const unsettled = new Set(unsettledPinIds.split("\n"));
		const changed: Record<string, GroupOrder> = {};
		const reconcile = (group: string, entries: readonly SidebarListEntry[], manual: boolean) => {
			const saved = sessionOrders[group];
			if (!saved && !manual) return;
			const settled = entries.filter((entry) => !unsettled.has(entry.session.id));
			const next = reconcileGroupOrder(saved ?? EMPTY_GROUP_ORDER, settled, manual);
			if (next !== saved) changed[group] = next;
		};
		reconcile(STANDALONE_SESSIONS_GROUP, listEntries, sessionSort === "manual");
		for (const { group, entries } of sharedGroups) reconcile(group, entries, sessionSort === "manual");
		for (const [owner, workers] of workersByProject) reconcile(owner, workers, orchestratorSort === "manual");
		if (Object.keys(changed).length > 0) useSidebarViewStore.getState().setSessionOrders(changed);
	}, [listEntries, orchestratorSort, sessionOrders, sessionSort, sharedGroups, unsettledPinIds, workersByProject]);
	const removeOrchestratorProject = useLatestCallback((project: BotWorkspace) => project.hostId
		? onRemoveRemoteProject(project.hostId, project.id)
		: onRemoveProject(project.id, project.kind === CLOUD_PROJECT_KIND));
	const openOrchestratorSettings = useLatestCallback((projectId: string, cloudOrgId?: string, hostId?: string) =>
		hostId ? onConfigureRemoteProject(hostId, projectId) : selection.goSettings(projectId, cloudOrgId));
	const handleListEntryKilled = useLatestCallback((killed: WorkspaceSession) => {
		for (const entries of [listEntries, ...sharedSections.map((section) => section.entries)]) {
			const index = entries.findIndex((entry) => entry.session.id === killed.id && entry.session.hostId === killed.hostId);
			if (index === -1) continue;
			if (entries[index]!.key !== activeListKey) return;
			const next = entries[index + 1] ?? entries[index - 1];
			if (next) openListEntry(next);
			else selection.goHome();
			return;
		}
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
	// Detailed rows name their project in the Sessions list.
	const projectByKey = useMemo(() => {
		const map = new Map<string, SessionRowProject>();
		for (const workspace of [...projectWorkspaces, ...remoteWorkspaces]) {
			map.set(sessionUiKey(workspace.id, workspace.hostId), {
				name: workspace.name,
				seed: workspace.path || workspace.id,
				avatarUrl: projectAvatars.get(projectAvatarKey(workspace)),
				botColor: isProjectBotWorkspace(workspace) ? workspace.identity?.color : undefined,
			});
		}
		return map;
	}, [projectAvatars, projectWorkspaces, remoteWorkspaces]);
	const rowDisplay = useMemo((): SessionRowDisplay => ({
		detailed: density === "detailed",
		projectOf: (session) => projectByKey.get(sessionUiKey(session.workspaceId, session.hostId)),
	}), [density, projectByKey]);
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
			data-topbar-offset={clearTopbar ? topbarOffset : undefined}
			className={cn(
				"sidebar-focusless",
				// Keep the transparent 1px border on every route so navigation
				// cannot change the content width. Match it with the left gutter.
				"pl-px border-transparent",
				// Prefer top/bottom over h-svh/inset-y so titlebar offset (`top-(--sidebar-chrome-offset)`)
				// clears chrome without fighting a second height constraint.
				!clearTopbar
					? "top-0 bottom-0"
					: "top-(--sidebar-chrome-offset) bottom-0 h-auto!",
			)}
		>
			<SidebarHeader className="gap-0 p-0 px-3 pt-2 group-data-[collapsible=icon]:px-1.5 group-data-[collapsible=icon]:pt-2">
				{!isIconRail && !isCollapsedRail ? (
					<div className="flex w-full shrink-0 items-center gap-0.5 pb-2" data-sidebar-nav-strip="">
						{!settingsPage ? (
							<>
								<SidebarStripButton active={selection.isAutomations} label={t("automations.title")} onClick={selection.goAutomations}>
									<CalendarClock aria-hidden="true" />
								</SidebarStripButton>
								<SidebarStripButton active={selection.isArtifacts} label={t("artifacts.title")} onClick={selection.goArtifacts}>
									<Package aria-hidden="true" />
								</SidebarStripButton>
								{threads.supported ? (
									<SidebarStripButton
										active={selection.isThreads}
										badge={threads.count > 0}
										label={threads.count > 0 ? `${t("threads.title")}, ${t("threads.unreadCount", { count: threads.count })}` : t("threads.title")}
										onClick={selection.goThreads}
									>
										<MessagesSquare aria-hidden="true" />
									</SidebarStripButton>
								) : null}
								<SidebarStripButton active={selection.isUsage} data-telemetry-id="sidebar.usage" label={t("usage.title")} onClick={selection.goUsage}>
									<Gauge aria-hidden="true" />
								</SidebarStripButton>
							</>
						) : null}
						<span className="flex-1" />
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
						{inlineSidebarToggle ? (
							<SidebarStripButton label={t("shell.collapseSidebar")} onClick={toggleSidebar} shortcut="toggle-sidebar">
								<PanelLeft aria-hidden="true" />
							</SidebarStripButton>
						) : null}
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
					{wrappedInSeason() ? (
						<SidebarMenuItem>
							<SidebarTopNavRow
								active={selection.isWrapped}
								icon={<WandSparkles aria-hidden="true" />}
								label="Wrapped"
								onClick={selection.goWrapped}
								onFocus={prefetchWrapped}
								onPointerDown={prefetchWrapped}
								onPointerEnter={prefetchWrapped}
								tooltip={isCollapsed ? "Wrapped" : undefined}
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
								tooltip={isCollapsed ? t("threads.title") : undefined}
								trailing={threads.count > 0 ? String(threads.count) : undefined}
								trailingLabel={threads.count > 0 ? t("threads.unreadCount", { count: threads.count }) : undefined}
								trailingTone="unread"
							/>
						</SidebarMenuItem>
					) : null}
					<SidebarMenuItem className="ml-0.5 flex" data-sidebar-rail-action="">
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
					</SidebarMenuItem>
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
				) : wrappedInSeason() ? (
					<SidebarMenu className="mb-2">
						<SidebarMenuItem>
							<SidebarTopNavRow
								active={selection.isWrapped}
								icon={<WandSparkles aria-hidden="true" />}
								label="Wrapped"
								onClick={selection.goWrapped}
								onFocus={prefetchWrapped}
								onPointerDown={prefetchWrapped}
								onPointerEnter={prefetchWrapped}
								trailing="2026"
							/>
						</SidebarMenuItem>
					</SidebarMenu>
				) : null}
				{/* At the collapsed rail the project list is hidden, so in V2 each
				    orchestrator stays reachable here as its face. Bounded and
				    scrolling, so many never push the rail past the window. */}
				{isCollapsedRail ? (
					<SidebarMenu className="scrollbar-none mb-3 max-h-[40vh] min-h-0 gap-0.5 overflow-y-auto" data-sidebar-orchestrators-rail="">
						<ProjectOrchestratorsRail
							workspaces={listedBots}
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
				aria-hidden={isCollapsedRail || undefined}
				inert={isCollapsedRail}
				data-sidebar-sections=""
				className="sidebar-v2-sections scrollbar-none gap-0 px-2 group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:px-1.5"
			>
				<SidebarGroup className="min-h-0 flex-1 p-0">
					{/* Tree (project-sidebar__tree) */}
					<SidebarGroupContent
						className="sidebar-sections-container grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] auto-rows-[auto] content-start group-data-[collapsible=icon]:flex group-data-[collapsible=icon]:flex-col"
					>
						<SidebarProjectFlow
							existingProjectPaths={existingProjectPaths}
							remoteHosts={remoteHosts}
							onCreateRemoteProject={onCreateRemoteProject}
							onInitializeRemoteProject={onInitializeRemoteProject}
							onCloneProject={onCloneProject}
							onCreateProject={onCreateProject}
							onInitializeProject={onInitializeProject}
							onOpenExistingProject={openExistingProject}
						/>
						<SidebarSectionsSplit
							extraSection={!workspaceError && !isIconRail && sharedSections.length > 0}
							orchestrators={!workspaceError && !isIconRail ? (
							<OrchestratorsSection
								expandedBots={expandedBots}
								toggleWorkers={toggleWorkers}
								workersByProject={workersByProject}
								onOpenEntry={openListEntry}
								onRemoveProject={removeOrchestratorProject}
								activeSessionId={selection.activeSessionId}
								standaloneWorkspace={standaloneWorkspace}
								onOpenSettings={openOrchestratorSettings}
								pinned={orchestratorLayout.pinned}
								places={orchestratorLayout.places}
								remoteHosts={remoteHosts}
								remoteProjects={remoteProjects}
								selection={selection}
							/>
							) : null}
						>
							{!isIconRail ? <SessionsSectionHeader dropOver={standaloneRootOver} headerRef={sessionsHeaderRef} onMarkAllRead={markAllRead} onSortChange={changeSessionSort} projects={projectWorkspaces} remoteProjects={remoteProjects} /> : null}
							{workspaceError ? (
								<div className="sidebar-expanded-chrome px-2.5 py-3 group-data-[collapsible=icon]:hidden">
									<p className="text-sm text-foreground">{t("shell.couldNotLoadOrchestrators")}</p>
									<p className="mt-1 text-caption text-passive">{workspaceError}</p>
								</div>
							) : null}
							{!workspaceError ? (
								<SectionBody open={sessionsOpen} className="min-h-0 flex-initial">
									<SidebarSectionScroller
										className={SECTION_LIST_SCROLLER_CLASS}
										testId="sidebar-sessions-scroller"
										wrapperClassName="flex flex-col flex-1"
									>
										<SessionListView
											activeKey={activeListKey}
											headerRef={sessionsHeaderRef}
											onKilled={handleListEntryKilled}
											onOpenEntry={openListEntry}
											onPlace={placeListEntry}
											onReorder={reorderListEntries}
											onRootOver={setStandaloneRootOver}
											entries={listEntries}
										/>
									</SidebarSectionScroller>
								</SectionBody>
							) : null}
							{!workspaceError && !isIconRail && sharedSections.length > 0 ? (
								<>
									<SidebarSectionHeader
										data-shared-header=""
										label={t("teams.sharedWithYou")}
										disclosure={{ open: sharedOpen, toggle: () => setSharedOpen(!sharedOpen) }}
									/>
									<SectionBody open={sharedOpen} className="min-h-0 flex-initial">
										<SidebarSectionScroller
											className={SECTION_LIST_SCROLLER_CLASS}
											testId="sidebar-shared-scroller"
											wrapperClassName="flex flex-col flex-1"
										>
											<SharedSessionsList
												activeKey={activeListKey}
												onKilled={handleListEntryKilled}
												onOpenEntry={openListEntry}
												onReorder={reorderSessionGroup}
												sections={sharedSections}
											/>
										</SidebarSectionScroller>
									</SectionBody>
								</>
							) : null}
						</SidebarSectionsSplit>
					</SidebarGroupContent>
				</SidebarGroup>
			</SidebarContent>
			</>
			)}

			{(footerBell || railBell) && <SidebarToastSlot rail={Boolean(railBell)} />}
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
						<div className={FOOTER_BOTTOM_ROW_CLASS}>
							<FooterAppMenu
								onOpenSettings={() => selection.goGlobalSettings()}
								onOpenUsage={selection.goUsage}
								tabIndex={isCollapsed ? -1 : 0}
							/>
							<FooterDevicesMenu onOpenDevicesPage={selection.goMobileDevices} tabIndex={isCollapsed ? -1 : 0} />
							{footerBell}
							<SidebarStripButton data-telemetry-id="sidebar.settings" label={t("shell.settings")} onClick={() => selection.goGlobalSettings()} shortcut="open-settings" tooltipSide="top">
								<Settings aria-hidden="true" />
							</SidebarStripButton>
						</div>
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
						<SidebarHarnessUpdateRail enabled={daemonStatus?.state === "ready"} tabIndex={isCollapsed ? 0 : -1} />
						<SidebarUpdateRail
							onRequestInstall={openUpdateInstallPrompt}
							status={updateStatus}
							tabIndex={isCollapsed ? 0 : -1}
						/>
						<CloudSignInRailButton tabIndex={isCollapsed ? 0 : -1} />
						<CloudAccountRailButton tabIndex={isCollapsed ? 0 : -1} />
						<FooterDevicesMenu
							onOpenDevicesPage={selection.goMobileDevices}
							rail
							tabIndex={isCollapsed ? 0 : -1}
						/>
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
						className={cn("pointer-events-none absolute inset-x-1.5 bottom-0 top-auto flex flex-col items-center justify-end opacity-0 transition-opacity duration-normal ease-out", railBell && "gap-1")}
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
		</SessionRowDisplayContext.Provider>
		</SessionRowMutationsContext.Provider>
	);
});

type Selection = ReturnType<typeof useSelection>;

function useProjectRowMenu({
	workspace, v2Bot, hasOrchestrator, busy, isProjectRestarting, openOrchestrator, openBoard,
	openSettings, isPinned, togglePinned, leaveOrgId, onNewFolder, onRemove,
}: {
	workspace: WorkspaceSummary;
	v2Bot: boolean;
	hasOrchestrator: boolean;
	busy: boolean;
	isProjectRestarting: boolean;
	openOrchestrator: () => void;
	openBoard: () => void;
	openSettings: () => void;
	isPinned: boolean;
	togglePinned?: () => void;
	leaveOrgId?: string;
	onNewFolder?: () => void;
	onRemove: () => void;
}) {
	const { t } = useTranslation();
	const [confirmOpen, setConfirmOpen] = useState(false);
	const isCloudProject = !workspace.hostId && workspace.kind === CLOUD_PROJECT_KIND;
	const isStandalone = workspace.id === STANDALONE_WORKSPACE_ID;
	const isAgent = workspace.standaloneAgent === true;
	const copyToClipboard = useCopyToClipboard();
	const requestNewTask = useUiStore((state) => state.requestNewTask);
	const openPullRequestCount = confirmOpen ? new Set(
		workspace.sessions.flatMap((session) => openPRs(session).map((pr) => pr.url)),
	).size : 0;
	// The shell's archive modal opens over the current page, scoped to this
	// project; nothing navigates. A store action, so the row takes no new prop.
	// Closing it returns focus to the ⋮ trigger or the right-clicked row.
	const openArchive = () => useUiStore.getState().openArchive({
		scope: "workers",
		projectId: workspace.id,
		cloudProject: workspace.hostId ? undefined : isCloudProject,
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
					onSelect: () => requestNewTask(workspace.id, workspace.hostId, { cloudProject: isCloudProject }),
					accelerator: "n",
				}]
				: []),
			...(!isStandalone && !isAgent && (!workspace.shared || hasOrchestrator)
				? [{
					kind: "item" as const,
					id: "orchestrator",
					icon: <OrchestratorIcon aria-hidden="true" />,
					label: hasOrchestrator || v2Bot ? t("shell.openOrchestrator") : t("shell.spawnOrchestratorLower"),
					disabled: busy,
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
					onSelect: openBoard,
					accelerator: "d",
				}]
				: []),
			...(onNewFolder
				? [{
					kind: "item" as const,
					id: "new-folder",
					icon: <FolderPlus aria-hidden="true" />,
					label: t("shell.newFolder"),
					onSelect: onNewFolder,
				}]
				: []),
			...(archivedCount > 0
				? [{
					kind: "item" as const,
					id: "archive",
					icon: <Archive aria-hidden="true" />,
					label: t("worker.archived"),
					count: archivedCount,
					ariaLabel: t("worker.archivedCount", { count: archivedCount }),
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
			...(togglePinned
				? [{
					kind: "item" as const,
					id: "pin",
					icon: isPinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />,
					label: isPinned ? t("shell.unpinProject") : t("shell.pinProject"),
					onSelect: togglePinned,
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
						onSelect: openSettings,
						accelerator: "s",
					},
					// A project shared from another organization is its organization's to delete.
					...(workspace.shared ? [] : [{
						kind: "item" as const,
						id: "remove",
						icon: <Trash2 aria-hidden="true" />,
						// A Cloud project is deleted for good; a local one only leaves the sidebar.
						label: v2Bot ? t("shell.delete") : isCloudProject ? t("shell.deleteCloudProjectTitle") : t("shell.removeProjectTitle"),
						destructive: true,
						onSelect: () => setConfirmOpen(true),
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
		onRemove();
	};

	const removeDialog = (
		<ConfirmDialog
			open={confirmOpen}
			onOpenChange={setConfirmOpen}
			title={v2Bot ? t("shell.deleteOrchestratorTitle") : isCloudProject ? t("shell.deleteCloudProjectTitle") : t("shell.removeProjectTitle")}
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
			confirmLabel={isCloudProject ? t("shell.deleteCloudProjectConfirm") : v2Bot ? t("shell.delete") : t("shell.remove")}
			initialFocus={v2Bot ? "cancel" : "confirm"}
			destructive
			onConfirm={handleConfirmRemove}
		/>
	);
	return { buildMenuEntries, removeDialog };
}

/** Builds a menu's rows when the open menu mounts them. */
function LazyMenuEntries({ build }: { build: () => MenuEntry[] }) {
	return <MenuEntries entries={build()} />;
}

/**
 * The global orchestrator's row, pinned above the per-project list: one
 * projectless orchestrator that coordinates work across every project.
 * Clicking ensures it exists (the spawn is idempotent) and opens it.
 */
function GlobalOrchestratorRow({
	detailed,
	active,
	busy,
	session,
	onOpen,
}: {
	detailed: boolean;
	active: boolean;
	/** The open request itself; the session's own activity never disables the row. */
	busy: boolean;
	/** The global orchestrator session, when one exists, for its activity and unread presence. */
	session?: WorkspaceSession;
	onOpen: () => void;
}) {
	const { t } = useTranslation();
	const label = t("shell.globalOrchestrator");
	const indicator = session ? getSessionRowIndicator(session) : null;
	const working = indicator === "working" || indicator === "fixing_ci";
	const lastMessage = useBotLastMessage(session?.id, session?.hostId, session?.cloud?.orgId, session?.cloud?.orchestratorV2).data;
	// Having the global chat open reads it, including anything that lands while
	// it is open; a preview's assistant replies are the same unread source as
	// project orchestrator rows, falling back to the session timestamp.
	useMarkBotChatRead(active ? session : undefined, lastMessage?.assistantMessageTimes);
	const readKey = session ? sessionReadKey(session) : "";
	const readUntil = useSessionReadStore((state) => (session ? (state.readAt[readKey] ?? state.baseline) : Number.POSITIVE_INFINITY));
	const updatedAt = session ? Date.parse(session.updatedAt) : Number.NaN;
	const sessionUnread = Boolean(session && Number.isFinite(updatedAt) && updatedAt > readUntil);
	const unreadCount = session
		? countUnreadAssistantMessages(lastMessage, readUntil, sessionUnread).count
		: 0;
	const unread = unreadCount > 0;
	const activityText = indicator
		? t(indicator === "attention" ? attentionLabelKey(session?.displayStatus) : ACTIVITY_LABEL_KEYS[indicator])
		: null;
	const statusLabel = [activityText, unread ? t("shell.orchestratorNewReply") : null].filter(Boolean).join(" · ");
	const accessibleLabel = statusLabel ? `${label} · ${statusLabel}` : label;
	return (
		<div className={cn("group/orch-global relative flex items-center", detailed ? "h-12" : "h-8")} data-global-orchestrator-row="">
			<Tooltip>
				<TooltipTrigger asChild>
					<Pressable
						aria-label={accessibleLabel}
						aria-busy={busy || undefined}
						className={cn(
							NAV_ROW_HIGHLIGHT_HOST_CLASS,
							"flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-lg pr-2 text-left text-sm outline-hidden focus-visible:ring-2 focus-visible:ring-sidebar-ring",
							active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
							detailed && DETAILED_ROW_REACH_CLASS,
							detailed ? "pl-2.5" : "pl-1.5",
						)}
						data-telemetry-id="sidebar.global_orchestrator"
						disabled={busy}
						onClick={onOpen}
						type="button"
					>
						<NavRowHighlight active={active} />
						<span aria-hidden="true" className={cn("relative z-1 grid shrink-0 place-items-center", detailed ? "size-7" : "size-5.5")}>
							{busy || working ? (
								<LoaderCircle className="size-icon-md animate-spin" />
							) : indicator === "input" || indicator === "attention" || indicator === "ready" || indicator === "review" || indicator === "merged" ? (
								<SessionMarkerIcon marker={indicator} />
							) : (
								<Globe className="size-icon-md" />
							)}
						</span>
						<span className="relative z-1 flex min-w-0 flex-1 flex-col">
							<span className="truncate">{label}</span>
							{detailed ? <span className="truncate text-caption text-passive">{activityText ?? t("shell.globalOrchestratorHint")}</span> : null}
						</span>
						{unread ? (
							<span className="relative z-1 shrink-0">
								<ReplyBadge reply="unread" surface="sidebar" />
							</span>
						) : null}
					</Pressable>
				</TooltipTrigger>
				<TooltipContent side="right">{t("shell.globalOrchestratorHint")}</TooltipContent>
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
	expandedBots,
	toggleWorkers,
	workersByProject,
	onOpenEntry,
	onRemoveProject,
	pinned,
	places,
	remoteHosts,
	remoteProjects,
	standaloneWorkspace,
	selection,
	activeSessionId,
	onOpenSettings,
}: {
	expandedBots: ReadonlyMap<string, boolean>;
	toggleWorkers: (key: string) => void;
	workersByProject: Map<string, SidebarListEntry[]>;
	onOpenEntry: (entry: SidebarListEntry) => void;
	onRemoveProject: (project: BotWorkspace) => void;
	pinned: readonly BotWorkspace[];
	places: readonly OrchestratorPlace[];
	remoteHosts: readonly RemoteHost[];
	/** Self-hosted machines' projects, which V2 lists beside this computer's. */
	remoteProjects: readonly { workspace: WorkspaceSummary; hostLabel: string }[];
	/** This computer's projectless sessions, kept out of the project lists: the global orchestrator lives here. */
	standaloneWorkspace?: WorkspaceSummary;
	selection: Pick<Selection, "activeRemoteHostId" | "activeRemoteSessionId">;
	activeSessionId?: string;
	onOpenSettings: (projectId: string, cloudOrgId?: string, hostId?: string) => void;
}) {
	const { t } = useTranslation();
	const density = useSidebarViewStore((state) => state.orchestratorDensity);
	const setDensity = useSidebarViewStore((state) => state.setOrchestratorDensity);
	const detailed = density === "detailed";
	const sort = useSidebarViewStore((state) => state.orchestratorSort);
	const orchestratorActivityAt = useSidebarViewStore((state) => state.orchestratorActivityAt);
	const openNewOrchestrator = useUiStore((state) => state.openNewOrchestrator);
	const touchOrchestrator = useSidebarViewStore((state) => state.touchOrchestrator);
	const setSort = useSidebarViewStore((state) => state.setOrchestratorSort);
	const setOrchestratorOrder = useSidebarViewStore((state) => state.setOrchestratorOrder);
	const pinnedIds = useSidebarViewStore((state) => state.pinnedOrchestratorIds);
	const setOrchestratorPinned = useSidebarViewStore((state) => state.setOrchestratorPinned);
	const setPinnedOrchestratorOrder = useSidebarViewStore((state) => state.setPinnedOrchestratorOrder);
	const pinnedOpen = useSidebarViewStore((state) => state.pinnedOpen);
	const setPinnedOpen = useSidebarViewStore((state) => state.setPinnedOpen);
	const pinnedKeys = useMemo(() => pinned.map((project) => sessionUiKey(project.id, project.hostId)), [pinned]);
	const listedIds = useMemo(() => places.flatMap((place) => place.ids), [places]);
	const placeIds = useMemo(() => places.map((place) => placeSortableId(place.key)), [places]);
	const setPlaceOrder = useSidebarViewStore((state) => state.setPlaceOrder);
	const labelled = orchestratorPlacesLabelled({ pinned, places });
	const placeOf = useMemo(
		() => new Map(places.flatMap((place) => place.ids.map((id) => [id, place.key] as const))),
		[places],
	);
	const sensors = useReorderSensors(ORCHESTRATOR_KEYBOARD_SENSOR_OPTIONS);
	const dragClickGuard = usePostDragClickGuard();
	const [listDragging, setListDragging] = useState(false);
	const shownProjects = useMemo(() => [...pinned, ...places.flatMap((place) => place.projects)], [pinned, places]);
	const projectFolders = useListedFolders(shownProjects);
	const listRef = useRef<HTMLDivElement>(null);
	const pinnedListRef = useRef<HTMLDivElement>(null);
	// The list the dragged row is in: Pinned, or the rest.
	const dragListRef = useRef<HTMLDivElement | null>(null);
	// The first and last orchestrator of the dragged row's place, that it moves among.
	const dragBlockRef = useRef<{ first: Element; last: Element } | null>(null);
	const draggedRowRef = useRef<{ top: number; bottom: number } | null>(null);
	const dragBlockRect = useCallback((): ClientRect | null => {
		const list = dragListRef.current?.getBoundingClientRect();
		const block = dragBlockRef.current;
		if (!list) return null;
		if (!block?.first.isConnected || !block.last.isConnected) return list;
		const top = getClientRect(block.first, { ignoreTransform: true }).top;
		const bottom = getClientRect(block.last, { ignoreTransform: true }).bottom;
		return { left: list.left, right: list.right, width: list.width, top, bottom, height: bottom - top };
	}, []);
	const restrictToOrchestratorList = useCallback<Modifier>((args) => {
		const transform = restrictToListBounds({ ...args, containerNodeRect: dragBlockRect() ?? args.containerNodeRect });
		draggedRowRef.current = args.activeNodeRect ? { top: args.activeNodeRect.top + transform.y, bottom: args.activeNodeRect.bottom + transform.y } : null;
		return transform;
	}, [dragBlockRect]);
	// Scroll only the Orchestrators list, toward the edge the dragged row is near, while its block continues past that edge.
	const autoScroll = useMemo<AutoScrollOptions>(() => ({
		activator: AutoScrollActivator.DraggableRect,
		canScroll: (element) => {
			const block = dragBlockRect();
			const row = draggedRowRef.current;
			if (!block || !row || element !== dragListRef.current?.closest("[data-sidebar-section-scroller]")) return false;
			const view = element.getBoundingClientRect();
			return row.top + row.bottom > view.top + view.bottom ? block.bottom > view.bottom + 1 : block.top < view.top - 1;
		},
	}), [dragBlockRect]);
	const hasStickyRows = listedIds.some((key) => Boolean(workersByProject.get(key)?.length || foldersOf(projectFolders, key)?.length));
	const hasStickyPins = pinnedOpen && pinnedKeys.some((key) => Boolean(workersByProject.get(key)?.length || foldersOf(projectFolders, key)?.length));
	const hasStuckRows = hasStickyRows || hasStickyPins;
	useLayoutEffect(() => {
		const scroller = (listRef.current ?? pinnedListRef.current)?.closest<HTMLElement>("[data-sidebar-section-scroller]");
		return hasStuckRows && scroller ? keepStuckOrchestratorRowsClear(scroller) : undefined;
	}, [hasStuckRows]);

	useEffect(() => {
		if (!listDragging) return;
		setSessionPreviewDragSuppressed(true);
		return () => {
			dragListRef.current = null;
			dragBlockRef.current = null;
			draggedRowRef.current = null;
			setSessionPreviewDragSuppressed(false);
		};
	}, [listDragging]);

	// Workers follow this section's sort, so Manual places them by the order they show now.
	const shownWorkerOrders = useCallback((keepSaved: boolean) => {
		const saved = useSidebarViewStore.getState().sessionOrders;
		const orders: Record<string, GroupOrder> = {};
		for (const [owner, workers] of workersByProject) {
			if (keepSaved && keepsGroupOrder(saved[owner], workers)) continue;
			orders[owner] = entryGroupOrder(workers.map((entry) => entry.key), workers);
		}
		return orders;
	}, [workersByProject]);

	const handleSortChange = useCallback((value: string) => {
		const next = value as SidebarOrchestratorSort;
		if (next === "manual") useSidebarViewStore.getState().setSessionOrders(shownWorkerOrders(true));
		const savedOrder = useSidebarViewStore.getState().orchestratorOrder;
		if (next === "manual" && !listedIds.some((id) => savedOrder.includes(id))) {
			setOrchestratorOrder(listedIds);
			return;
		}
		setSort(next);
	}, [listedIds, setOrchestratorOrder, setSort, shownWorkerOrders]);

	// A worker drag turns the section to Manual with everything else where it shows now.
	const reorderWorkers = useLatestCallback((owner: string, next: string[]) => {
		const view = useSidebarViewStore.getState();
		const manual = view.orchestratorSort === "manual";
		view.setSessionOrders({ ...(manual ? {} : shownWorkerOrders(false)), [owner]: entryGroupOrder(next, workersByProject.get(owner) ?? []) });
		if (!manual) setOrchestratorOrder([...pinnedKeys, ...listedIds]);
	});

	const placeWorker = useLatestCallback((owner: string, place: SessionPlace) => {
		const view = useSidebarViewStore.getState();
		if (view.orchestratorSort !== "manual") {
			view.setSessionOrders(shownWorkerOrders(false));
			setOrchestratorOrder([...pinnedKeys, ...listedIds]);
		}
		return placeSession(owner, workersByProject.get(owner) ?? [], place);
	});

	const onDragStart = useCallback(({ active }: DragStartEvent) => {
		if (isPlaceDrag(active)) {
			dragListRef.current = listRef.current;
			const groups = Array.from(listRef.current?.querySelectorAll("[data-orchestrator-place]") ?? []);
			const first = groups.at(0);
			const last = groups.at(-1);
			dragBlockRef.current = first && last ? { first, last } : null;
			setListDragging(true);
			return;
		}
		const activeId = String(active.id);
		const activePinned = pinnedIds.includes(activeId);
		const list = (activePinned ? pinnedListRef : listRef).current;
		dragListRef.current = list;
		const rows = list && !activePinned ? Array.from(list.querySelectorAll("[data-orchestrator-group]")) : [];
		const groups = rows.filter((_, index) => placeOf.get(listedIds[index]) === placeOf.get(activeId));
		const first = groups.at(0);
		const last = groups.at(-1);
		dragBlockRef.current = first && last ? { first, last } : null;
		setListDragging(true);
	}, [listedIds, pinnedIds, placeOf]);

	const dropOrder = useCallback<SortableDropOrder>((active, over) => {
		const activeId = String(active.id);
		const overId = String(over.id);
		if (isPlaceDrag(active)) return isPlaceDrag(over) ? { ids: placeIds, next: reorderById(placeIds, activeId, overId) } : null;
		const activePinned = pinnedIds.includes(activeId);
		if (pinnedIds.includes(overId) !== activePinned || placeOf.get(overId) !== placeOf.get(activeId)) return null;
		const ids = activePinned ? pinnedIds : [...pinnedKeys, ...listedIds];
		return { ids, next: reorderById(ids, activeId, overId) };
	}, [listedIds, pinnedIds, pinnedKeys, placeIds, placeOf]);

	// The new order lands in the same commit that ends the drag, so the first frame after a drop shows it.
	const onDragEnd = useCallback(({ active, over }: DragEndEvent) => {
		const activeId = String(active.id);
		dragClickGuard.markDragEnded(activeId);
		const next = over ? dropOrder(active, over)?.next : null;
		flushSync(() => {
			if (next && isPlaceDrag(active)) {
				const keys = next.map(placeKeyOf);
				setPlaceOrder([...keys, ...useSidebarViewStore.getState().placeOrder.filter((key) => !keys.includes(key))]);
			} else if (next && pinnedIds.includes(activeId)) setPinnedOrchestratorOrder(next);
			else if (next) {
				const view = useSidebarViewStore.getState();
				if (view.orchestratorSort !== "manual") view.setSessionOrders(shownWorkerOrders(false));
				setOrchestratorOrder(next);
			}
			setListDragging(false);
		});
	}, [dragClickGuard, dropOrder, pinnedIds, setOrchestratorOrder, setPinnedOrchestratorOrder, setPlaceOrder, shownWorkerOrders]);

	const onDragCancel = useCallback(() => setListDragging(false), []);
	const renderRow = (project: BotWorkspace, inPinned = false) => {
		const key = sessionUiKey(project.id, project.hostId);
		return (
			<SortableOrchestratorListRow
				detailed={detailed}
				expanded={expandedBots.get(key) === true}
				toggleWorkers={toggleWorkers}
				workers={workersByProject.get(key)}
				onOpenEntry={onOpenEntry}
				onPlaceWorker={placeWorker}
				onReorderWorkers={reorderWorkers}
				onRemoveProject={onRemoveProject}
				activeSessionId={project.hostId ? (selection.activeRemoteHostId === project.hostId ? selection.activeRemoteSessionId : undefined) : activeSessionId}
				consumeDragClick={dragClickGuard.consumeClick}
				grouped={labelled && !inPinned}
				hostLabel={project.hostId ? remoteProjects.find((item) => item.workspace === project)?.hostLabel : undefined}
				key={JSON.stringify([key, project.kind, project.cloudOrgId])}
				listIsDragging={listDragging}
				onActivity={touchOrchestrator}
				onOpenSettings={onOpenSettings}
				onPinnedChange={setOrchestratorPinned}
				optimisticActivityAt={orchestratorActivityAt[key]}
				pinned={inPinned}
				place={inPinned ? "pinned" : (placeOf.get(key) ?? "")}
				project={project}
			/>
		);
	};
	const rowsClass = cn("flex flex-col", detailed ? "gap-1.5" : "gap-0.5");
	// The global orchestrator is projectless, so it rides in the standalone
	// workspace's sessions; its row is active while its page is open.
	const globalOrchestrator = useMemo(
		() => (standaloneWorkspace ? newestActiveOrchestrator(standaloneWorkspace.sessions) : undefined),
		[standaloneWorkspace],
	);
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const [globalSpawning, setGlobalSpawning] = useState(false);
	// The open request owns navigation only while the route it started from
	// is still showing and this section is still mounted (the same check
	// useProjectOrchestratorAction applies): picking another session
	// meanwhile must not be overridden when the ensure lands.
	const routeKey = useRouterState({ select: (state) => state.location.pathname + state.location.searchStr });
	const routeRef = useRef(routeKey);
	routeRef.current = routeKey;
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	const openGlobalOrchestrator = useCallback(async () => {
		if (globalSpawning) return;
		const startRoute = routeRef.current;
		setGlobalSpawning(true);
		try {
			const sessionId = await spawnOrchestrator("", "sidebar");
			await queryClient.invalidateQueries({ queryKey: workspaceQueryKey });
			if (mountedRef.current && routeRef.current === startRoute) {
				void navigate(sessionNavigateTarget(undefined, sessionId));
			}
		} catch (err) {
			console.error("Failed to spawn global orchestrator:", err);
			showGlobalToast(t("shell.globalOrchestrator"), err instanceof Error ? err.message : t("shell.couldNotSpawn"), "error");
			void captureRendererException(err, { source: "orchestrator-open", operation: "open_global_orchestrator", surface: "sidebar" });
		} finally {
			setGlobalSpawning(false);
		}
	}, [globalSpawning, navigate, queryClient, showGlobalToast, t]);

	return (
		<div className="mb-2 flex min-h-0 flex-col overflow-hidden" data-orchestrators-section="">
			<DndContext
				autoScroll={autoScroll}
				collisionDetection={orchestratorCollisions}
				id={ORCHESTRATORS_DND_ID}
				modifiers={[restrictToOrchestratorList]}
				onDragCancel={onDragCancel}
				onDragEnd={onDragEnd}
				onDragStart={onDragStart}
				sensors={sensors}
			>
				<SortableDropLine order={dropOrder} />
				<SidebarSectionHeader label={t("shell.orchestrators")}>
					<Tooltip>
						<TooltipTrigger asChild>
							<Button aria-label={t("shell.addOrchestrator")} className={SECTION_HEADER_BUTTON_CLASS} onClick={openNewOrchestrator} size="none" type="button" variant="quiet">
								<Plus aria-hidden="true" />
							</Button>
						</TooltipTrigger>
						<TooltipContent>{t("shell.addOrchestrator")}</TooltipContent>
					</Tooltip>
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
							<SidebarSortRow data-orchestrators-sort="" onSortChange={handleSortChange} sort={sort} />
							<SidebarDensityRow orchestrators density={density} setDensity={setDensity} />
						</DropdownMenuContent>
					</DropdownMenu>
				</SidebarSectionHeader>
				<SidebarSectionScroller
					className={SECTION_LIST_SCROLLER_CLASS}
					testId="sidebar-orchestrators-scroller"
					wrapperClassName="flex flex-col grow"
				>
					<div className={rowsClass}>
						<GlobalOrchestratorRow
							active={Boolean(globalOrchestrator && globalOrchestrator.id === activeSessionId)}
							busy={globalSpawning}
							detailed={detailed}
							onOpen={() => void openGlobalOrchestrator()}
							session={globalOrchestrator}
						/>
						{pinned.length ? (
							<OrchestratorPlaceGroup
								consumeDragClick={dragClickGuard.consumeClick}
								detailed={detailed}
								fold={{ label: t("shell.pinned"), open: pinnedOpen, toggle: () => setPinnedOpen(!pinnedOpen) }}
								labelled
								place={PINNED_PLACE}
							>
								<SortableContext items={pinnedKeys} strategy={verticalListSortingStrategy}>
									<div className={rowsClass} data-pinned-orchestrators="" ref={pinnedListRef}>
										{pinned.map((project) => renderRow(project, true))}
									</div>
								</SortableContext>
							</OrchestratorPlaceGroup>
						) : null}
						<SortableContext items={placeIds} strategy={verticalListSortingStrategy}>
							<div className={rowsClass} ref={listRef}>
								{places.map((place) => (
									<OrchestratorPlaceGroup
										consumeDragClick={dragClickGuard.consumeClick}
										detailed={detailed}
										host={place.hostId ? remoteHosts.find((host) => host.hostId === place.hostId) : undefined}
										key={place.key}
										labelled={labelled}
										place={place}
									>
										<SortableContext items={place.ids} strategy={verticalListSortingStrategy}>
											{place.projects.map((project) => renderRow(project))}
										</SortableContext>
									</OrchestratorPlaceGroup>
								))}
							</div>
						</SortableContext>
					</div>
				</SidebarSectionScroller>
			</DndContext>
		</div>
	);
}

const PLACE_SORTABLE_DATA = { kind: "place" } as const;
const PLACE_LABEL_CLASS = "group/place-label flex h-7 shrink-0 items-center gap-1.5 pl-1.5 pr-1 pt-1 text-label text-passive hover:text-foreground has-focus-visible:text-foreground data-[state=open]:text-foreground has-data-[state=open]:text-foreground hover:**:data-person-avatar:text-foreground";

/** A group label's name, which folds the group; its caret shows on hover or keyboard focus. */
function PlaceLabelToggle({ label, collapsed, leading, ...props }: { label: string; collapsed: boolean; leading?: ReactNode } & Omit<ComponentProps<typeof Pressable>, "children" | "className">) {
	return (
		<Pressable
			{...props}
			aria-expanded={!collapsed}
			className="group/place-toggle flex h-full min-w-0 flex-1 items-center gap-1 rounded-sm text-left outline-hidden focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:**:data-person-avatar:text-foreground"
			data-orchestrator-place-toggle=""
			type="button"
		>
			{leading}
			<span className="min-w-0 truncate">{label}</span>
			<ChevronDown
				aria-hidden="true"
				className={cn("invisible size-icon-xs shrink-0 group-hover/place-label:visible group-focus-visible/place-toggle:visible", collapsed && "-rotate-90")}
			/>
		</Pressable>
	);
}

const PINNED_PLACE: OrchestratorPlace = { key: "pinned", kind: "local", projects: [], ids: [] };

function OrchestratorPlaceGroup({ place, host, detailed, labelled, consumeDragClick, fold, children }: {
	place: OrchestratorPlace;
	host?: RemoteHost;
	detailed: boolean;
	labelled: boolean;
	consumeDragClick: (id: string) => boolean;
	/** A group that is not a place (Pinned): its own name and fold, with no menu and no drag. */
	fold?: { label: string; open: boolean; toggle: () => void };
	children: ReactNode;
}) {
	const { t } = useTranslation();
	const listSettled = useShellMaybe()?.remoteHostsSettled === true;
	const retry = useHostRetry(host);
	const label = fold ? fold.label : place.kind === "local" ? t("remote.thisComputer") : place.kind === "cloud" ? t("shell.cloudProjectBadge") : (place.label ?? "");
	const remote = !fold && place.kind === "host";
	const away = remote && (host?.status !== "connected" || host.missedCheck !== undefined);
	const attempting = away && (retry.retrying || host?.status === "connecting" || host?.missedCheck !== undefined || (!host && !listSettled));
	const state = hostConnectionState(host, listSettled);
	const pending = isHostPending(state);
	const placeCollapsed = useSidebarViewStore((state) => labelled && !fold && state.collapsedPlaces.includes(place.key));
	const collapsed = fold ? !fold.open : placeCollapsed;
	const setPlaceCollapsed = useSidebarViewStore((state) => state.setPlaceCollapsed);
	const [menuOpen, setMenuOpen] = useState(false);
	const [menuFocused, setMenuFocused] = useState(false);
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState("");
	const cancelledRef = useRef(false);
	const renamingRef = useRef(false);
	const editorRef = useRef<HTMLInputElement>(null);
	const [removing, setRemoving] = useState(false);
	const [removeBusy, setRemoveBusy] = useState(false);
	const [removeError, setRemoveError] = useState("");
	const cloudBaseUrl = useSettings().settings?.cloudControlPlaneUrl ?? "";
	const actions = labelled && remote && host ? host : undefined;
	const placeId = placeSortableId(place.key);
	const sortable = useSortable({ animateLayoutChanges: noLayoutAnimation, data: PLACE_SORTABLE_DATA, disabled: !labelled || editing || Boolean(fold), id: placeId });
	const dragHandle = fold ? {} : { ...sortable.attributes, ...sortable.listeners, ref: sortable.setActivatorNodeRef };
	const beginRename = () => {
		renamingRef.current = true;
		cancelledRef.current = false;
		setMenuOpen(false);
		setDraft(label);
		setEditing(true);
	};
	const keepRenameFocus = (event: Event) => {
		if (!renamingRef.current) return;
		renamingRef.current = false;
		event.preventDefault();
		editorRef.current?.focus();
	};
	const commitRename = () => {
		setEditing(false);
		if (cancelledRef.current || !actions) return;
		void renameRemoteHost({ ...actions, label }, draft);
	};
	const remove = async () => {
		if (!actions) return;
		setRemoveBusy(true);
		setRemoveError("");
		try {
			await removeRemoteHost(actions, cloudBaseUrl);
			setRemoving(false);
		} catch (cause) {
			setRemoveError(cause instanceof Error ? cause.message : t("remote.removeHostFailed"));
		} finally {
			setRemoveBusy(false);
		}
	};
	const buildMenuEntries = (): MenuEntry[] => [
		{ kind: "item", id: "rename", icon: <Pencil aria-hidden="true" />, label: t("shell.rename"), onSelect: beginRename, accelerator: "r" },
		...(away && !attempting
			? [{ kind: "item" as const, id: "retry", icon: <RotateCw aria-hidden="true" />, label: t("remote.retry"), disabled: !retry.canRetry, onSelect: () => void retry.retry() }]
			: []),
		{ kind: "item", id: "settings", icon: <Settings2 aria-hidden="true" />, label: t("settings.remoteHosts"), onSelect: () => useUiStore.getState().openGlobalSettings("remoteHosts", { preserveProject: true }) },
		{ kind: "separator", id: "remove-sep" },
		{ kind: "item", id: "remove", icon: <Trash2 aria-hidden="true" />, label: t("remote.removeHost", { label }), destructive: true, onSelect: () => { setRemoveError(""); setRemoving(true); } },
	];
	const status = (
		<>
			{attempting ? <span className="shrink-0 text-muted-foreground" role="status">{hostStatusText(pending ? state : "connecting", "", t)}</span> : null}
			{away && !attempting ? (
				<>
					<Tooltip>
						<TooltipTrigger asChild>
							<span className={cn("inline-flex shrink-0 items-center gap-1", pending ? "text-muted-foreground" : "text-warning")} role="status" tabIndex={0}>
								{pending ? null : <WifiOff aria-hidden="true" className="size-icon-xs" />}
								{hostStatusText(state, "", t)}
							</span>
						</TooltipTrigger>
						<TooltipContent className="max-w-72">{offlineReason(host, t)}</TooltipContent>
					</Tooltip>
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								aria-label={t("remote.retryHost", { label })}
								className={`size-5 ${ROW_ACTION_BUTTON_CLASS}`}
								disabled={!retry.canRetry}
								onClick={() => void retry.retry()}
								size="none"
								type="button"
								variant="quiet"
							>
								<RotateCw aria-hidden="true" />
							</Button>
						</TooltipTrigger>
						<TooltipContent>{t("remote.retry")}</TooltipContent>
					</Tooltip>
				</>
			) : null}
		</>
	);
	const toggle = (
		<PlaceLabelToggle
			{...dragHandle}
			collapsed={collapsed}
			label={label}
			onClick={() => {
				if (consumeDragClick(placeId)) return;
				if (fold) fold.toggle();
				else setPlaceCollapsed(place.key, !collapsed);
			}}
		/>
	);
	const heading = actions ? (
		<ContextMenu>
			<ContextMenuTrigger asChild disabled={editing}>
				<div className={PLACE_LABEL_CLASS} data-orchestrator-place-label="">
					{editing ? (
						<input
							aria-label={t("shell.renameSession", { title: label })}
							autoFocus
							className="min-w-0 flex-1 appearance-none border-0 bg-transparent! p-0 text-label text-foreground outline-none ring-0 focus:outline-none focus:ring-0"
							data-orchestrator-place-editor=""
							maxLength={64}
							onBlur={commitRename}
							onChange={(event) => setDraft(event.target.value)}
							onFocus={(event) => event.currentTarget.select()}
							onKeyDown={(event) => {
								if (event.nativeEvent.isComposing) return;
								if (event.key === "Enter") {
									event.preventDefault();
									event.currentTarget.blur();
								} else if (event.key === "Escape") {
									event.preventDefault();
									cancelledRef.current = true;
									event.currentTarget.blur();
								}
							}}
							ref={editorRef}
							value={draft}
						/>
					) : toggle}
					{status}
					{editing ? null : (
						<DropdownMenu onOpenChange={setMenuOpen} open={menuOpen}>
							<span className={cn("flex shrink-0 opacity-0 group-hover/place-label:opacity-100", (menuOpen || menuFocused) && "opacity-100")}>
								<DropdownMenuTrigger asChild>
									<Button
										aria-label={t("remote.hostActions", { label })}
										// oxlint-disable-next-line shadcn/no-restyle -- the sidebar's row-action classes (ROW_ACTION_BUTTON_CLASS), as on this heading's Retry and every orchestrator row's ⋯ button
										className="size-5 sidebar-icon-action [&_svg]:size-icon-sm"
										data-orchestrator-place-menu=""
										onBlur={() => setMenuFocused(false)}
										onFocus={(event) => setMenuFocused(event.currentTarget.matches(":focus-visible"))}
										size="none"
										type="button"
										variant="quiet"
									>
										<MoreHorizontal aria-hidden="true" />
									</Button>
								</DropdownMenuTrigger>
							</span>
							<DropdownMenuContent align="end" className="min-w-44" onCloseAutoFocus={keepRenameFocus}>
								<MenuKitContext.Provider value={dropdownMenuKit}>
									<LazyMenuEntries build={buildMenuEntries} />
								</MenuKitContext.Provider>
							</DropdownMenuContent>
						</DropdownMenu>
					)}
				</div>
			</ContextMenuTrigger>
			<ContextMenuContent className="w-48" onCloseAutoFocus={keepRenameFocus}>
				<LazyMenuEntries build={buildMenuEntries} />
			</ContextMenuContent>
		</ContextMenu>
	) : labelled ? (
		<div className={PLACE_LABEL_CLASS} data-orchestrator-place-label="">
			{toggle}
			{status}
		</div>
	) : null;
	return (
		<div
			aria-label={labelled ? label : undefined}
			className={cn("flex flex-col", sortable.isDragging && "opacity-60")}
			data-orchestrator-place={fold ? "pinned" : place.kind}
			ref={sortable.setNodeRef}
			role={labelled ? "group" : undefined}
		>
			{heading}
			{actions ? (
				<ConfirmDialog
					busy={removeBusy}
					confirmLabel={t("shell.remove")}
					description={actions.hostId && cloudBaseUrl ? t("remote.removeAccountDescription", { label }) : t("remote.removeDescription")}
					destructive
					error={removeError || null}
					onConfirm={() => void remove()}
					onOpenChange={(open) => { if (!open && !removeBusy) setRemoving(false); }}
					open={removing}
					title={t("remote.removeTitle", { label })}
				/>
			) : null}
			<div className={cn("flex flex-col", detailed ? "gap-1.5" : "gap-0.5", away && !attempting && "opacity-75", collapsed && "hidden")}>{fold && collapsed ? null : children}</div>
		</div>
	);
}

/** A section's header: its name at the rows' text inset, with its buttons at the row's right end. */
const SECTION_HEADER_BUTTON_CLASS = `size-6! text-muted-foreground hover:text-foreground ${ROW_ACTION_BUTTON_CLASS}`;

function SidebarSectionHeader({ label, disclosure, dropOver = false, children, ref, ...props }: { label: string; disclosure?: { open: boolean; toggle: () => void }; dropOver?: boolean; children?: ReactNode; ref?: RefObject<HTMLDivElement | null> } & React.HTMLAttributes<HTMLDivElement>) {
	return (
		<div className={cn("flex h-9 shrink-0 items-center gap-0.5 pr-1 text-sm font-medium text-foreground", disclosure ? cn(NAV_ROW_HIGHLIGHT_HOST_CLASS, "isolate") : "pl-1.5")} ref={ref} {...props}>
			{disclosure ? <NavRowHighlight active={dropOver} /> : null}
			{dropOver ? <DropOutline /> : null}
			{disclosure ? (
				<Pressable
					aria-expanded={disclosure.open}
					className="relative z-[1] flex h-full min-w-0 flex-1 items-center gap-1 rounded-lg pl-1.5 focus-visible:ring-2 focus-visible:ring-sidebar-ring"
					onClick={disclosure.toggle}
					type="button"
				>
					<span className="truncate">{label}</span>
					<ChevronDown aria-hidden="true" className={cn("size-icon-xs shrink-0 text-muted-foreground group-hover/nav-row:text-foreground", !disclosure.open && "-rotate-90")} />
				</Pressable>
			) : <span className="min-w-0 flex-1 truncate">{label}</span>}
			<div className="relative z-[1] flex shrink-0 items-center gap-0.5">{children}</div>
		</div>
	);
}

/** The Sessions header: a new session, and the ⋯ menu of density and the archive. */
function SessionsSectionHeader({
	projects,
	remoteProjects,
	dropOver,
	headerRef,
	onMarkAllRead,
	onSortChange,
}: {
	projects: readonly WorkspaceSummary[];
	remoteProjects: readonly { workspace: WorkspaceSummary; hostLabel: string; connected: boolean }[];
	dropOver: boolean;
	headerRef: RefObject<HTMLDivElement | null>;
	onMarkAllRead: () => void;
	onSortChange: (sort: SidebarSessionSort) => void;
}) {
	const { t } = useTranslation();
	const sessionsOpen = useSidebarViewStore((state) => state.sessionsOpen);
	const setSessionsOpen = useSidebarViewStore((state) => state.setSessionsOpen);
	const requestNewTask = useUiStore((state) => state.requestNewTask);
	const navigate = useNavigate();
	const router = useRouter({ warn: false });
	const onOpenArchive = (hostId?: string) => useUiStore.getState().openArchive({ hostId, scope: "all", returnFocus: menuFocusReturnTarget() });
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
	return (
		<SidebarSectionHeader
			data-sessions-header=""
			ref={headerRef}
			label={t("shell.standaloneSessions")}
			disclosure={{ open: sessionsOpen, toggle: () => setSessionsOpen(!sessionsOpen) }}
			dropOver={dropOver}
		>
			{/* A new chat with the open orchestrator, else in the project last worked in
			    (Projectless when there is none); the chat page's picker changes it before the first message. */}
			<Tooltip>
				<TooltipTrigger asChild>
					<Button
						aria-label={t("shell.newChat")}
						className={SECTION_HEADER_BUTTON_CLASS}
						data-telemetry-id="sidebar.new_session"
						onClick={() => {
							if (router?.state?.location.pathname.startsWith("/orchestrators/")) {
								runAppShortcut({ id: "new-session" });
								return;
							}
							openNewTask({
								projectId: lastProjectId(projects.filter(takesNewSession)) ?? STANDALONE_WORKSPACE_ID,
								isNewChatRoute: router?.state ? isNewChatPathname(router.state.location.pathname) : isNewChatLocation(),
								localWorkspaces: projects,
								navigate,
								requestNewTask,
							});
						}}
						size="none"
						type="button"
						variant="quiet"
					>
						<Plus aria-hidden="true" />
					</Button>
				</TooltipTrigger>
				<TooltipContent>{t("shell.newChat")}</TooltipContent>
			</Tooltip>
			<SessionsViewMenu
				archiveHosts={archiveHosts}
				onMarkAllRead={onMarkAllRead}
				onOpenArchive={onOpenArchive}
				onSortChange={onSortChange}
			/>
		</SidebarSectionHeader>
	);
}

const noLayoutAnimation = () => false;

const SortableOrchestratorListRow = memo(function SortableOrchestratorListRow({ place, ...row }: Omit<ComponentProps<typeof OrchestratorListRow>, "reorder"> & { place: string }) {
	const { project, pinned } = row;
	const data = useMemo(() => ({ pinned, place }), [pinned, place]);
	const { attributes, isDragging, listeners, setActivatorNodeRef, setNodeRef } = useSortable({
		animateLayoutChanges: noLayoutAnimation,
		data,
		id: sessionUiKey(project.id, project.hostId),
	});
	const reorder = useMemo(
		() => ({ attributes, isDragging, listeners, setActivatorNodeRef, setNodeRef }),
		[attributes, isDragging, listeners, setActivatorNodeRef, setNodeRef],
	);
	return <OrchestratorListRow {...row} reorder={reorder} />;
});

/** One Orchestrators row: the project's icon and name, opening its orchestrator. */
const OrchestratorListRow = memo(function OrchestratorListRow({
	detailed,
	project,
	activeSessionId,
	optimisticActivityAt,
	onActivity,
	onOpenSettings,
	expanded,
	toggleWorkers,
	workers,
	onOpenEntry,
	onPlaceWorker,
	onReorderWorkers,
	onRemoveProject,
	pinned,
	onPinnedChange,
	consumeDragClick,
	listIsDragging = false,
	reorder,
	hostLabel,
	grouped = false,
}: {
	project: BotWorkspace;
	/** The self-hosted machine it runs on, when not this computer. */
	hostLabel?: string;
	grouped?: boolean;
	detailed: boolean;
	activeSessionId?: string;
	optimisticActivityAt?: number;
	onActivity: (projectKey: string, at: number) => void;
	onOpenSettings: (projectId: string, cloudOrgId?: string, hostId?: string) => void;
	expanded: boolean;
	toggleWorkers: (key: string) => void;
	workers?: SidebarListEntry[];
	onOpenEntry: (entry: SidebarListEntry) => void;
	/** Saves a dragged order of the workers under the orchestrator with this key. */
	onReorderWorkers: (projectKey: string, next: string[]) => void;
	/** Saves one worker's dragged place where the orchestrator's list has folders. */
	onPlaceWorker: (projectKey: string, place: SessionPlace) => ReturnType<PlaceSession>;
	onRemoveProject: (project: BotWorkspace) => void;
	pinned: boolean;
	onPinnedChange: (projectKey: string, pinned: boolean) => void;
	consumeDragClick?: (id: string) => boolean;
	listIsDragging?: boolean;
	reorder?: SessionReorder;
}) {
	const { t } = useTranslation();
	const { hostId, id: projectId, kind } = project;
	const folderScope = useMemo(() => folderScopeOf({ hostId, id: projectId, kind }), [hostId, kind, projectId]);
	const folders = useProjectFolders(folderScope);
	const setFolderDraft = useSidebarViewStore((state) => state.setFolderDraft);
	const namingFolder = useSidebarViewStore((state) => folderScope !== null && state.folderDraft?.scopeKey === folderScope.key);
	const hasList = Boolean(workers?.length || folders?.length || namingFolder);
	const groupRef = useRef<HTMLDivElement>(null);
	const setGroupNode = reorder?.setNodeRef;
	const setGroupRef = useCallback((node: HTMLDivElement | null) => {
		groupRef.current = node;
		setGroupNode?.(node);
	}, [setGroupNode]);
	const [rootDropOver, setRootDropOver] = useState(false);
	const workerDisplay = useMemo((): SessionRowDisplay => ({ detailed, nested: true }), [detailed]);
	const orchestrator = newestActiveOrchestrator(project.sessions);
	const lastMessage = useBotLastMessage(orchestrator?.id, project.hostId, orchestrator?.cloud?.orgId, orchestrator?.cloud?.orchestratorV2).data;
	const action = useProjectOrchestratorAction({
		projectId: project.id,
		project,
		orchestrator,
		source: "sidebar",
		hostId: project.hostId,
	});
	const bot = project.identity;
	const activeWorker = workers?.find((entry) => entry.session.id === activeSessionId);
	const navigate = useNavigate();
	const openBoard = () => void navigate(project.hostId
		? projectNavigateTarget(project.id, project.hostId)
		: { to: "/projects/$projectId", params: { projectId: project.id }, search: { cloud: project.kind === CLOUD_PROJECT_KIND } });
	const botViewActive = useProjectBotViewActive(project, true);
	const openBotView = useOpenProjectBotView(project);
	const queryClient = useQueryClient();
	const chatReadTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(chatReadTimerRef.current), []);
	const readChat = () => {
		clearTimeout(chatReadTimerRef.current);
		if (!orchestrator || botViewActive) return;
		if (project.hostId) {
			if (orchestrator.mode !== "chat") return;
			if (queryClient.getQueryState(conversationQueryKey(orchestrator.id, project.hostId))?.data !== undefined) refreshRemoteConversationOnce(queryClient, orchestrator.id, project.hostId);
			else void queryClient.prefetchInfiniteQuery(conversationQueryOptions(orchestrator.id, project.hostId));
			return;
		}
		if (queryClient.getQueryState(conversationQueryKey(orchestrator.id))?.isInvalidated) refreshLocalConversationOnce(queryClient, orchestrator.id);
		else void readChatAhead(queryClient, orchestrator.id, orchestrator);
	};
	const readChatWhenResting = () => {
		clearTimeout(chatReadTimerRef.current);
		chatReadTimerRef.current = setTimeout(readChat, CHAT_PREFETCH_REST_MS);
	};
	const sessionOpen = Boolean(orchestrator && orchestrator.id === activeSessionId);
	const active = botViewActive || sessionOpen;
	useMarkBotChatRead(sessionOpen ? orchestrator : undefined, lastMessage?.assistantMessageTimes);
	const readKey = orchestrator ? sessionReadKey(orchestrator) : "";
	const readHere = useSessionReadStore((state) => state.readAt[readKey] ?? state.baseline);
	const read = orchestrator && sharedReadState(orchestrator, readHere);
	const { count: unreadCount, capped: unreadCapped } = read
		? countUnreadAssistantMessages(lastMessage, read.readUntil, read.unread)
		: { count: 0, capped: false };
	const unreadBadgeText = unreadCount > 99 ? "99+" : unreadCapped ? `${unreadCount}+` : String(unreadCount);
	const rowIndicator = orchestrator ? getSessionRowIndicator(orchestrator) : null;
	const indicator = orchestrator && isSessionRowWorkingIndicator(rowIndicator) && orchestrator.provisionState !== "provisioning" ? getSessionRowMarker(orchestrator) : rowIndicator;
	const busy = action.isSpawning || action.isProvisioning || action.isProjectRestarting;
	// The face moves only while the one in its open chat types.
	const sharedFace = useBotFace(orchestrator ? botFaceKey(project.hostId, orchestrator.id) : undefined);
	const faceWorking = sharedFace === "working";
	const cloud = Boolean(orchestrator?.cloud) || project.kind === CLOUD_PROJECT_KIND;
	const openQuestion = useBotOpenQuestion(orchestrator?.id, project.hostId, indicator === "input" && !cloud).data ?? undefined;
	const bubbleChat = useBotChatStyle(projectBotViewId(project)) === "bubbles";
	const question = useMemo(() => (indicator === "input" && openQuestion ? questionPreview(openQuestion, bubbleChat) : undefined), [bubbleChat, indicator, openQuestion]);
	const rowKey = sessionUiKey(project.id, project.hostId);
	const previewAt = lastMessage?.at ? Date.parse(lastMessage.at) : 0;
	useEffect(() => {
		if (!Number.isFinite(previewAt) || previewAt <= 0) return;
		if (previewAt > (optimisticActivityAt ?? 0)) onActivity(rowKey, previewAt);
	}, [onActivity, optimisticActivityAt, previewAt, rowKey]);
	const activityAtMs = Math.max(
		orchestratorActivityTime(project, optimisticActivityAt),
		Number.isFinite(previewAt) ? previewAt : 0,
	);
	const displayTimeIso = activityAtMs > 0 ? new Date(activityAtMs).toISOString() : undefined;
	const activity = busy
		? t("shell.activityWorking")
		: !orchestrator
			? t("shell.orchestratorNotStarted")
			: indicator
				? t(indicator === "attention" ? attentionLabelKey(orchestrator.displayStatus) : ACTIVITY_LABEL_KEYS[indicator])
				: t("activity.idle");
	const detailText = busy || !orchestrator
		? activity
		: question?.prompt || lastMessage?.text?.trim() || (lastMessage?.attachmentsOnly
			? t("chat.unsent.attachmentsOnly")
			: indicator ? activity : t("shell.noMessagesYet"));
	const [menuOpen, setMenuOpen] = useState(false);
	const [contextMenuOpen, setContextMenuOpen] = useState(false);
	const dragging = Boolean(reorder?.isDragging || listIsDragging);
	const sticky = expanded && hasList;
	const showRowActions = !dragging && !contextMenuOpen;
	const preview = useSessionPreviewHover(Boolean(menuOpen || contextMenuOpen || dragging));
	const rowOpener = () => groupRef.current?.querySelector<HTMLElement>("[data-orchestrator-open]");
	const leaveSupported = useLeaveShareSupported();
	const { buildMenuEntries, removeDialog } = useProjectRowMenu({
		workspace: project,
		v2Bot: true,
		hasOrchestrator: Boolean(orchestrator),
		busy,
		isProjectRestarting: action.isProjectRestarting,
		openOrchestrator: openBotView,
		openBoard,
		openSettings: () => onOpenSettings(project.id, project.cloudOrgId, project.hostId),
		isPinned: pinned,
		togglePinned: () => onPinnedChange(rowKey, !pinned),
		onNewFolder: folderScope && folders ? () => {
			if (!expanded) toggleWorkers(rowKey);
			setFolderDraft({ scopeKey: folderScope.key, sessionKeys: [] });
		} : undefined,
		leaveOrgId: canLeaveSharedProject(project.shared) && leaveSupported ? project.cloudOrgId : undefined,
		onRemove: () => onRemoveProject(project),
	});
	const restingMarkClass = cn(
		showRowActions && "group-hover/orch-row:invisible",
		showRowActions && (detailed
			? "[[data-orchestrator-row]:has(>[data-orchestrator-menu]:focus-visible)>[data-orchestrator-meta]>&]:invisible"
			: "[[data-orchestrator-row]:has(>[data-orchestrator-menu]:focus-visible)>&]:invisible"),
		menuOpen && "invisible",
	);

	return (
		// Its own box, so the next orchestrator pushes a stuck row out.
		<div
			className={cn("flex flex-col [gap:inherit]", reorder?.isDragging && "opacity-60")}
			data-orchestrator-group=""
			ref={setGroupRef}
		>
		<ContextMenu
			onOpenChange={(open) => {
				setContextMenuOpen(open);
				if (open) preview.hide();
			}}
		>
			<HoverCard closeDelay={0} onOpenChange={(open) => !open && preview.hide()} open={preview.open} openDelay={0}>
				<ContextMenuTrigger asChild>
					<HoverCardTrigger asChild>
						{/* The whole row is the highlight's host, so the pointer on its menu
						    button keeps the row lit like the pointer on the row itself. */}
						<div
							className={cn(
								NAV_ROW_HIGHLIGHT_HOST_CLASS,
								"group/orch-row flex items-center gap-1 rounded-lg",
								detailed ? cn("h-12 pr-10", DETAILED_ROW_REACH_CLASS) : "h-8 pr-16",
								active || unreadCount > 0 ? "text-foreground" : "text-muted-foreground",
								// The highlight host clears its own fill on hover, so the backing is a pseudo-element.
								sticky && "sticky top-0 z-[2] rounded-none before:absolute before:inset-0 before:bg-sidebar before:content-['']",
								reorder?.isDragging && "cursor-grabbing",
							)}
							data-dragging={reorder?.isDragging ? "true" : undefined}
							data-orchestrator-row={project.id}
							data-preview-open={preview.open ? "" : undefined}
							data-unread={unreadCount > 0 ? "true" : undefined}
							onKeyDown={(event) => {
								if (event.key !== "ArrowRight" || !preview.open) return;
								const first = document.querySelector<HTMLElement>("[data-session-preview-card] button");
								if (!first) return;
								event.preventDefault();
								first.focus();
							}}
							ref={preview.rowRef}
							{...preview.triggerProps}
						>
							<NavRowHighlight active={active || rootDropOver} disabled={dragging} />
							{rootDropOver ? <DropOutline /> : null}
							<Pressable
								{...(reorder?.attributes ?? {})}
								aria-current={active ? "page" : undefined}
								aria-label={`${t("shell.openOrchestrator")} · ${[bot.name, hostLabel, cloud ? t("shell.cloudProjectBadge") : undefined].filter(Boolean).join(" · ")}`}
								className={cn(
									"flex h-full min-w-0 items-center gap-2.5 rounded-lg pl-2.5 text-left text-sm outline-hidden after:absolute after:inset-0 after:z-[1] after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-sidebar-ring",
									reorder?.isDragging && "!cursor-grabbing",
								)}
								data-orchestrator-open=""
								data-telemetry-id="sidebar.orchestrator_row"
								{...(reorder?.listeners ?? {})}
								onPointerDown={(event) => {
									reorder?.listeners?.onPointerDown?.(event);
									readChat();
									if (!cloud) liftSidebarBot(event, { projectId: project.id, hostId: project.hostId });
								}}
								onMouseEnter={readChatWhenResting}
								onMouseMove={readChatWhenResting}
								onMouseLeave={() => clearTimeout(chatReadTimerRef.current)}
								onFocus={readChat}
								onClick={() => {
									if (consumeDragClick?.(rowKey)) return;
									preview.hide();
									if (orchestrator && question?.inTimeline) requestChatItemFocus(sessionUiKey(orchestrator.id, project.hostId), question.id);
									openBotView();
								}}
								ref={reorder?.setActivatorNodeRef}
								type="button"
							>
								<BotMascot sidebar working={faceWorking} color={bot.color} size="md" className="relative z-[1] shrink-0" />
								<span className="z-[1] flex min-w-0 flex-col">
									<span className={cn("flex min-w-0 items-center gap-1.5", detailed && "pb-4")}>
										<span className={cn("truncate", unreadCount > 0 && "font-medium")}>{bot.name}</span>
										{cloud && !grouped ? <CloudMark /> : null}
										{hostLabel && !grouped ? <HostPill capped={false} label={hostLabel} /> : null}
									</span>
									{detailed ? (
										<span className={cn("absolute bottom-1.5 left-13 right-10 truncate text-caption", unreadCount > 0 ? "text-foreground" : "text-passive")} data-orchestrator-detail="">
											{detailText}
										</span>
									) : null}
								</span>
							</Pressable>
							{hasList ? (
								<Pressable
									aria-expanded={expanded}
									aria-label={`${t("inspector.workers")} · ${bot.name} (${workers?.length ?? 0})`}
									className={cn("relative z-[1] flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring", detailed && "mb-4")}
									onClick={() => {
										preview.hide();
										toggleWorkers(rowKey);
									}}
									type="button"
								>
									<ChevronDown aria-hidden="true" className={cn("size-icon-xs", !expanded && "-rotate-90")} />
								</Pressable>
							) : null}
							<span
								className={cn("pointer-events-none absolute inset-y-1.5 right-2 z-[1] flex", detailed ? "flex-col items-end" : "items-center gap-1", !detailed && restingMarkClass)}
								data-orchestrator-meta=""
							>
								{pinned ? (
									<Pin aria-hidden="true" className={cn("size-icon-sm my-0.5 shrink-0 text-muted-foreground", detailed && restingMarkClass)} data-orchestrator-pin-mark="" />
								) : displayTimeIso ? (
									<time
										className={cn(
											"flex h-5 min-w-0 shrink-0 items-center whitespace-nowrap font-sans text-caption tabular-nums text-muted-foreground",
											detailed && restingMarkClass,
										)}
										data-session-message-age=""
										dateTime={displayTimeIso}
										title={t("shell.lastMessageAt", { time: formatTimeCompact(displayTimeIso) })}
									>
										{formatTimeTerse(displayTimeIso)}
									</time>
								) : null}
								{busy ? (
									<LoaderCircle aria-hidden="true" className="size-icon-sm shrink-0 animate-spin text-status-working" />
								) : orchestrator && indicator ? (
									<SessionStatusDot indicator={indicator} session={orchestrator} />
								) : unreadCount > 0 ? (
									<span
										className={cn(
											"inline-flex h-3 min-w-3 shrink-0 items-center justify-center rounded-full bg-primary px-0.5 text-glyph font-medium leading-none tabular-nums text-primary-foreground",
											detailed && "mb-0.5 mt-auto",
										)}
										data-unread-count=""
									>
										{unreadBadgeText}
									</span>
								) : null}
							</span>
							<DropdownMenu
								onOpenChange={(open) => {
									setMenuOpen(open);
									if (open) preview.hide();
								}}
							>
								<DropdownMenuTrigger asChild>
									<Button
										aria-label={t("shell.orchestratorActions", { name: bot.name })}
										className={cn(
											"absolute right-1.5 top-1.5 z-[1] size-5 opacity-0",
											showRowActions && "group-hover/orch-row:opacity-100 focus-visible:opacity-100",
											menuOpen && "opacity-100",
											ROW_ACTION_BUTTON_CLASS,
										)}
										data-orchestrator-menu=""
										size="none"
										type="button"
										variant="quiet"
									>
										<MoreHorizontal aria-hidden="true" />
									</Button>
								</DropdownMenuTrigger>
								<DropdownMenuContent align="end" className="min-w-44" onCloseAutoFocus={keepFocusWhileNamingFolder}>
									<MenuKitContext.Provider value={dropdownMenuKit}>
										<LazyMenuEntries build={buildMenuEntries} />
									</MenuKitContext.Provider>
								</DropdownMenuContent>
							</DropdownMenu>
						</div>
					</HoverCardTrigger>
				</ContextMenuTrigger>
				{preview.open ? (
					<HoverCardContent
						align="start"
						animation="none"
						className="max-h-(--radix-hover-card-content-available-height) w-72 overflow-y-auto p-0"
						collisionPadding={8}
						onBlur={(event) => {
							const to = event.relatedTarget;
							if (to && !event.currentTarget.contains(to) && !rowOpener()?.closest("[data-orchestrator-row]")?.contains(to)) preview.hide();
						}}
						// With focus inside, the key handler below closes it, so one Escape is enough while a row's tooltip shows.
						onEscapeKeyDown={(event) => {
							if (document.activeElement?.closest("[data-session-preview-card]")) event.preventDefault();
						}}
						onKeyDown={(event) => {
							moveInPreviewCard(event, rowOpener());
							if (event.key === "Escape") preview.hide();
						}}
						side="right"
						sideOffset={12}
						{...preview.contentProps}
					>
						<OrchestratorPreviewCard
							onLeave={preview.hide}
							activity={activity}
							bot={bot}
							hostLabel={hostLabel}
							orchestrator={orchestrator}
							project={project}
							question={question}
							working={faceWorking}
						/>
					</HoverCardContent>
				) : null}
			</HoverCard>
			{contextMenuOpen ? (
				<ContextMenuContent className="w-48" onCloseAutoFocus={keepFocusWhileNamingFolder}>
					<LazyMenuEntries build={buildMenuEntries} />
				</ContextMenuContent>
			) : null}
		</ContextMenu>
		{removeDialog}
		{expanded && hasList ? (
			<WorkerLabelContext.Provider value>
			<SessionRowDisplayContext.Provider value={workerDisplay}>
			<FolderScopeContext.Provider value={folderScope}>
			<div className={cn(detailed && "-mt-1.5")} data-orchestrator-workers-window={detailed ? "detailed" : "compact"}>
				<OrchestratorSessions
					activeKey={activeWorker?.key}
					detailed={detailed}
					folderScope={folderScope}
					hiddenHostId={grouped ? project.hostId : undefined}
					onKilled={(session) => { if (session.id === activeSessionId) openBotView(); }}
					dndId={`sidebar-workers-${rowKey}`}
					onOpenEntry={onOpenEntry}
					onPlace={(place) => onPlaceWorker(rowKey, place)}
					onReorder={(next) => onReorderWorkers(rowKey, next)}
					onRootOver={setRootDropOver}
					projectRef={groupRef}
					workers={workers ?? NO_WORKERS}
				/>
			</div>
			</FolderScopeContext.Provider>
			</SessionRowDisplayContext.Provider>
			</WorkerLabelContext.Provider>
		) : null}
		</div>
	);
});

const NO_WORKERS: readonly SidebarListEntry[] = [];
const NO_FOLDERS: readonly ListedFolder[] = [];
/** A worker created this recently when the sidebar first lists it is new: it shows above its list's folders and flashes. */
const NEW_WORKER_MS = 2 * 60_000;
/** How long after a new worker shows up a collapsed folder it was spawned into still opens. */
const NEW_WORKER_REVEAL_MS = 10_000;
const listedWorkerKeys = new Set<string>();
const revealedWorkerKeys = new Set<string>();

/** A worker an orchestrator's list with folders shows above them: one waiting on the user, or a new one in no folder. */
function liftsAboveFolders(entry: SidebarListEntry, filed: boolean, newWorkers: ReadonlyMap<string, NewWorker>): boolean {
	return getSessionRowIndicator(entry.session) === "input" || (!filed && newWorkers.has(entry.key));
}

/** An expanded orchestrator's sessions: pinned ones (in a Pinned folder once it has folders), then its folders, then the rest. */
function OrchestratorSessions({ folderScope, workers, activeKey, detailed, dndId, hiddenHostId, onKilled, onOpenEntry, onPlace, onReorder, onRootOver, projectRef }: {
	folderScope: FolderScope | null;
	dndId: string;
	onPlace: PlaceSession;
	onReorder: (next: string[]) => void;
	workers: readonly SidebarListEntry[];
	activeKey?: string;
	detailed: boolean;
	/** Sessions on this host leave out its name, which their group already shows. */
	hiddenHostId?: string;
	onKilled: (session: WorkspaceSession) => void;
	onOpenEntry: (entry: SidebarListEntry) => void;
	onRootOver: (over: boolean) => void;
	projectRef: RefObject<HTMLElement | null>;
}) {
	const folders = useProjectFolders(folderScope) ?? NO_FOLDERS;
	const namingFolder = useSidebarViewStore((state) => folderScope !== null && state.folderDraft?.scopeKey === folderScope.key);
	const hasFolderRows = folders.length > 0 || namingFolder;
	const pinnedFolder = usePinnedFolder(folderScope && folders.length > 0 ? folderScope.key : null);
	const newWorkers = useSidebarViewStore((state) => state.newWorkers);
	const arranged = useMemo(
		() => arrangeProjectSessions(workers, folders, pinnedFolder !== null, folders.length > 0 ? (entry, filed) => liftsAboveFolders(entry, filed, newWorkers) : undefined),
		[folders, newWorkers, pinnedFolder, workers],
	);
	const sessionOf = useLatestCallback((key: string) => workers.find((entry) => entry.key === key)?.session);
	if (!hasFolderRows) {
		return (
			<div className="sidebar-tree" data-orchestrator-workers={detailed ? "detailed" : "compact"}>
				<SessionReorderList dndId={dndId} entries={workers} onReorder={onReorder}>
					{(entry, consumeDragClick) => (
						<ListSessionRow
							active={entry.key === activeKey}
							consumeDragClick={consumeDragClick}
							entry={entry}
							hideHost={Boolean(hiddenHostId) && entry.hostId === hiddenHostId}
							key={entry.key}
							onKilled={onKilled}
							onOpenEntry={onOpenEntry}
							tree
						/>
					)}
				</SessionReorderList>
			</div>
		);
	}
	const renderRow = (entry: SidebarListEntry, consumeDragClick?: (key: string) => boolean) => {
		const row = { active: entry.key === activeKey, entry, hideHost: Boolean(hiddenHostId) && entry.hostId === hiddenHostId, onKilled, onOpenEntry, tree: true };
		return consumeDragClick ? <ListSessionRow consumeDragClick={consumeDragClick} key={entry.key} {...row} /> : <StaticSessionRow key={entry.key} {...row} />;
	};
	const list = (dragging: boolean, dropId: string | null, consumeDragClick?: (id: string) => boolean) => (
		<div className="sidebar-tree" data-orchestrator-workers={detailed ? "detailed" : "compact"} data-tree-folders={hasFolderRows ? (detailed ? "detailed" : "compact") : undefined}>
			<FlatSessionList dragging={dragging}>
				{folderScope && pinnedFolder && arranged.pinned.length > 0 ? (
					<ProjectFolder
						activeKey={activeKey}
						builtIn
						detailed={detailed}
						dropOver={dropId === pinnedFolder.id}
						entries={arranged.pinned}
						folder={pinnedFolder}
						scope={folderScope}
					>
						{pinnedFolder.collapsed ? null : arranged.pinned.map((entry) => renderRow(entry, consumeDragClick))}
					</ProjectFolder>
				) : arranged.pinned.map((entry) => renderRow(entry, consumeDragClick))}
				{arranged.lifted.map((entry) => renderRow(entry, consumeDragClick))}
				{folderScope ? arranged.folders.map(({ folder, entries }) => (
					<ProjectFolder
						activeKey={activeKey}
						consumeDragClick={consumeDragClick}
						detailed={detailed}
						dropOver={dropId === folder.id}
						entries={entries}
						folder={folder}
						key={folder.id}
						scope={folderScope}
					>
						{folder.collapsed ? null : entries.map((entry) => renderRow(entry, consumeDragClick))}
					</ProjectFolder>
				)) : null}
				{folderScope ? <FolderDraftRow detailed={detailed} folders={folders} projectRef={projectRef} scope={folderScope} /> : null}
				{arranged.rest.map((entry) => renderRow(entry, consumeDragClick))}
			</FlatSessionList>
		</div>
	);
	return folderScope && pinnedFolder
		? <ProjectFolderDrag arranged={arranged} folders={folders} onPlace={onPlace} onRootOver={onRootOver} pinnedFolderId={pinnedFolder.id} projectRef={projectRef} scope={folderScope} sessionOf={sessionOf}>{list}</ProjectFolderDrag>
		: list(false, null);
}

/** A list's Pinned folder, derived from its pins: null for a list without folders, which keeps its pins on top. */
function usePinnedFolder(scopeKey: string | null): ListedFolder | null {
	const { t } = useTranslation();
	const collapsed = useSidebarViewStore((state) => scopeKey !== null && state.collapsedFolders.has(pinnedFolderId(scopeKey)));
	const name = t("shell.pinned");
	return useMemo(() => (scopeKey === null ? null : { id: pinnedFolderId(scopeKey), name, sessionKeys: [], collapsed }), [collapsed, name, scopeKey]);
}

function ProjectFolder({ activeKey, entries, folder, ...row }: { activeKey?: string; entries: readonly SidebarListEntry[] } & Omit<ComponentProps<typeof SidebarFolderRow>, "containsActive" | "count" | "signal">) {
	const { t } = useTranslation();
	const signalKey = useSessionReadStore((state) => (folder.collapsed ? folderSignalEntry(entries, state)?.key : undefined));
	const session = entries.find((entry) => entry.key === signalKey)?.session;
	let waiting = 0;
	let working: FolderSignal["working"] = null;
	if (folder.collapsed) {
		for (const entry of entries) {
			const indicator = getSessionRowIndicator(entry.session);
			if (indicator === "input") waiting += 1;
			else if (indicator === "working" || (indicator === "fixing_ci" && !working)) working = indicator;
		}
	}
	let signal: FolderSignal | null = null;
	if (waiting > 0 || working) {
		signal = {
			waiting,
			working,
			marker: null,
			urgent: waiting > 0,
			label: [waiting > 0 ? t("shell.folderWaiting", { count: waiting }) : "", working ? t(ACTIVITY_LABEL_KEYS[working]) : ""].filter(Boolean).join(", "),
		};
	} else if (session) {
		const indicator = getSessionRowIndicator(session);
		signal = {
			waiting: 0,
			working: null,
			marker: { indicator, session },
			urgent: !indicator || isUrgentMarker(isSessionRowWorkingIndicator(indicator) ? null : indicator),
			label: indicator ? t(indicator === "attention" ? attentionLabelKey(session.displayStatus) : ACTIVITY_LABEL_KEYS[indicator]) : t("threads.unread"),
		};
	}
	return <SidebarFolderRow containsActive={entries.some((entry) => entry.key === activeKey)} count={entries.length} folder={folder} signal={signal} {...row} />;
}

/** The hidden session a collapsed folder speaks for: the one that asks the most of the user. */
function folderSignalEntry(entries: readonly SidebarListEntry[], read: Parameters<typeof isSessionUnread>[1]): SidebarListEntry | undefined {
	const order = ["input", "attention", "ready", "review", "unread", "fixing_ci", "working"];
	let best: SidebarListEntry | undefined;
	let bestRank = order.length;
	for (const entry of entries) {
		const indicator = getSessionRowIndicator(entry.session);
		const rank = order.indexOf(indicator ?? (isSessionUnread(entry.session, read) ? "unread" : ""));
		if (rank < 0 || rank >= bestRank) continue;
		best = entry;
		bestRank = rank;
	}
	return best;
}

// Uncapped where the line is sized by its own content, since half of that truncates the name.
function HostPill({ label, capped = true }: { label: string; capped?: boolean }) {
	return (
		<Badge variant="outline" className={cn("h-4 min-w-0 shrink justify-start px-1.5 text-caption", capped && "max-w-1/2")}>
			<span className="truncate">{label}</span>
		</Badge>
	);
}

/** Arrow keys and Tab step through a hover card's buttons; past its ends, or with the left arrow or Escape, focus goes back to the row. */
function moveInPreviewCard(event: ReactKeyboardEvent<HTMLElement>, row: HTMLElement | null | undefined) {
	const tab = event.key === "Tab";
	const back = event.key === "ArrowUp" || (tab && event.shiftKey);
	if (!tab && !["ArrowUp", "ArrowDown", "ArrowLeft", "Escape"].includes(event.key)) return;
	const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button"));
	const next = event.key === "ArrowLeft" || event.key === "Escape" ? undefined : buttons[buttons.indexOf(event.target as HTMLElement) + (back ? -1 : 1)];
	(next ?? row)?.focus();
	// Tab past the last one goes on from the row.
	if (next || !tab || back) event.preventDefault();
}

/**
 * An orchestrator row's hover card: the bot's face and name, what it is doing,
 * where it runs and which agent runs it, its own open question, then what its
 * workers need from the user. That list is read only while the card is open.
 */
function OrchestratorPreviewCard({
	project,
	bot,
	working,
	orchestrator,
	activity,
	hostLabel,
	question,
	onLeave,
}: {
	project: WorkspaceSummary;
	bot: { name: string; color: string };
	working: boolean;
	orchestrator?: WorkspaceSession;
	activity: string;
	/** The connected machine it runs on, when not this computer. */
	hostLabel?: string;
	/** The question its chat waits on, read before the card opens. */
	question?: QuestionPreview;
	/** Closes the card, once a row opened something. */
	onLeave: () => void;
}) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const cloud = Boolean(orchestrator?.cloud) || project.kind === CLOUD_PROJECT_KIND;
	const { hostId } = project;
	const target = useMemo(() => ({ hostId, cloudOrgId: cloud ? project.cloudOrgId ?? orchestrator?.cloud?.orgId : undefined }), [cloud, hostId, orchestrator?.cloud?.orgId, project.cloudOrgId]);
	const needsYou = useNeedsYou(project.id, target, project.sessions, !project.shared);
	const homeKey = orchestrator ? sessionUiKey(orchestrator.id, hostId) : undefined;
	const openPanel = () => {
		const page = projectBotTarget(project);
		void navigate({ ...page, search: { ...page.search, panel: true } });
	};
	// As in the overview card: a chat opens beside its orchestrator's, a terminal on its own page.
	const openItem = (item: NeedsYouItem, options?: SessionOpenOptions) => {
		const worker = project.sessions.find((session) => session.id === item.sessionId);
		if (item.activityId) requestSessionSearchReveal(sessionUiKey(item.sessionId, hostId), { messageId: item.activityId, text: "", docked: true });
		if (homeKey && worker && opensInPanel(worker) && !options?.mainView) {
			useUiStore.getState().setInspectorView(homeKey, sessionTabView(worker.id));
			openPanel();
		} else {
			void navigate(sessionNavigateTarget(worker?.cloud ? worker.workspaceId : undefined, item.sessionId, hostId ?? LOCAL_HOST));
		}
		onLeave();
	};
	const openItemPR = (url: string, event?: { metaKey: boolean; ctrlKey: boolean }) => {
		if (!homeKey || opensInMainView(event)) void aoBridge.app.openExternal(url).catch(() => undefined);
		else {
			openPR(homeKey, url);
			openPanel();
		}
		onLeave();
	};
	return (
		<div className="flex flex-col gap-3 p-3" data-orchestrator-preview="">
			<div className="flex min-w-0 items-center gap-2.5">
				<BotMascot color={bot.color} size="md" working={working} />
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="truncate text-sm text-foreground" data-orchestrator-preview-name="">{bot.name}</span>
					<span className="flex min-w-0 items-center gap-3 text-caption text-muted-foreground">
						<span className="shrink-0" data-orchestrator-preview-activity="">{activity}</span>
						<span className={cn("inline-flex items-center gap-1", hostLabel && !cloud ? "min-w-0" : "shrink-0")} data-orchestrator-preview-where={cloud ? "cloud" : hostLabel ? "host" : "local"}>
							{cloud ? <CloudMark /> : <Laptop aria-hidden="true" className="size-icon-xs shrink-0" />}
							{cloud ? t("shell.cloudProjectBadge") : hostLabel ? <span className="truncate">{hostLabel}</span> : t("shell.orchestratorPreview.thisComputer")}
						</span>
						{orchestrator ? (
							<span className="inline-flex min-w-0 items-center gap-1" data-orchestrator-preview-agent={orchestrator.provider}>
								<AgentAvatar className="size-icon-xs! shrink-0" decorative provider={orchestrator.provider} />
								<span className="truncate">{agentLabel(orchestrator.provider)}</span>
							</span>
						) : null}
					</span>
				</div>
			</div>
			{question ? <OrchestratorPreviewQuestion question={question} /> : null}
			{needsYou.length > 0 ? (
				<div className="-mx-2">
					<NeedsYouSection items={needsYou} onOpen={openItem} onOpenPR={openItemPR} tooltipSide="right" />
				</div>
			) : null}
		</div>
	);
}

type QuestionPreview = { id: string; prompt?: string; total: number; inTimeline: boolean };

/** `inTimeline` follows ChatWorkspace's `questionInChat`: only a Bubbles chat draws a form question as a card; the rest go to the dock. */
function questionPreview({ activity, harness }: BotOpenQuestion, bubbleChat: boolean): QuestionPreview {
	const questions = cardQuestions(activity, harness, "show");
	return {
		id: activity.id,
		prompt: questions?.[0]?.prompt ?? activity.detail?.message ?? activity.summary,
		total: questions?.length ?? 0,
		inTimeline: bubbleChat && Boolean(cardQuestions(activity, harness)),
	};
}

function OrchestratorPreviewQuestion({ question }: { question: QuestionPreview }) {
	const { t } = useTranslation();
	return (
		<div className="flex min-w-0 flex-col" data-orchestrator-preview-question={question.id}>
			<span className="flex items-center justify-between gap-3 pb-1 text-caption text-passive">
				<span className="truncate">{t("inspector.workersReason.question")}</span>
				{question.total > 1 ? <span className="shrink-0 tabular-nums">{t("bots.question.pager", { current: 1, total: question.total })}</span> : null}
			</span>
			{question.prompt ? <span className="line-clamp-3 break-words text-sm text-foreground" data-orchestrator-preview-question-prompt="">{question.prompt}</span> : null}
		</div>
	);
}

/** One row of the flat list: a listed worker and where opening it goes. */
type SidebarListEntry = {
	/** The session's `sessionUiKey`: keyboard order uses it. */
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

/** A session list as its sort shows it: pins first, then the rest, each part in the dragged order under Manual with new sessions on top. */
function orderListEntries(entries: SidebarListEntry[], sort: SidebarSessionSort, order: GroupOrder | undefined): SidebarListEntry[] {
	const recent = entries.sort(compareListEntries);
	if (sort === "recent") return recent;
	const pinned = recent.filter((entry) => isPinnedWorker(entry.session));
	const rest = recent.filter((entry) => !isPinnedWorker(entry.session));
	if (sort === "name") return [...pinned, ...rest.sort((a, b) => a.session.title.localeCompare(b.session.title))];
	if (!order) return recent;
	const keyOf = (entry: SidebarListEntry) => entry.key;
	return [...applyOrder(pinned, keyOf, order.pinned, "start"), ...applyOrder(rest, keyOf, order.rest, "start")];
}

/** A list's shown order, split by each session's pin now. */
function entryGroupOrder(keys: readonly string[], entries: readonly SidebarListEntry[]): GroupOrder {
	const pinned = new Set(entries.filter((entry) => isPinnedWorker(entry.session)).map((entry) => entry.key));
	return { pinned: keys.filter((key) => pinned.has(key)), rest: keys.filter((key) => !pinned.has(key)) };
}

/** Moves one session in its group's saved order. */
function placeSession(group: string, entries: readonly SidebarListEntry[], place: SessionPlace): ReturnType<PlaceSession> {
	const part = place.pinned ? "pinned" : "rest";
	const saved = () => useSidebarViewStore.getState().sessionOrders[group] ?? EMPTY_GROUP_ORDER;
	const save = (order: GroupOrder) => useSidebarViewStore.getState().setSessionOrders({ [group]: order });
	const before = coverGroupOrder(saved(), entryGroupOrder(entries.map((entry) => entry.key), entries));
	save(placeInGroupOrder(before, place));
	return (stays) => {
		const slot = slotAmong(before[part], place.key, stays);
		const order = saved();
		save(slot ? placeInGroupOrder(order, { ...place, ...slot }) : { ...order, [part]: order[part].filter((key) => key !== place.key) });
	};
}

/** Forgets each listed session's slot in the pin part it left and, under Manual, saves new sessions on top of their part as they show. */
function reconcileGroupOrder(order: GroupOrder, entries: readonly SidebarListEntry[], placeNew: boolean): GroupOrder {
	const listed = new Set(entries.map((entry) => entry.key));
	const pinnedNow = new Set(entries.filter((entry) => isPinnedWorker(entry.session)).map((entry) => entry.key));
	let pinned = order.pinned.filter((key) => !listed.has(key) || pinnedNow.has(key));
	let rest = order.rest.filter((key) => !listed.has(key) || !pinnedNow.has(key));
	if (placeNew) {
		const placed = new Set([...pinned, ...rest]);
		const fresh = entries.filter((entry) => !placed.has(entry.key)).map((entry) => entry.key);
		pinned = [...fresh.filter((key) => pinnedNow.has(key)), ...pinned];
		rest = [...fresh.filter((key) => !pinnedNow.has(key)), ...rest];
	}
	const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((key, index) => key === b[index]);
	return same(pinned, order.pinned) && same(rest, order.rest) ? order : { pinned, rest };
}

/** Whether a saved Manual order still places any of the list, so choosing Manual brings it back instead of seeding a new one. */
function keepsGroupOrder(order: GroupOrder | undefined, entries: readonly SidebarListEntry[]): boolean {
	return Boolean(order && entries.some((entry) => order.pinned.includes(entry.key) || order.rest.includes(entry.key)));
}

/** The project a Detailed row names on its second line. */
type SessionRowProject = { name: string; seed: string; avatarUrl?: string; botColor?: string };

/** How the Sessions list draws its rows, set from the ⋯ menu. */
type SessionRowDisplay = {
	detailed: boolean;
	/** The row's project. */
	projectOf?: (session: WorkspaceSession) => SessionRowProject | undefined;
	/** Listed under its orchestrator, so the second line leads with the latest message instead of the branch. */
	nested?: boolean;
};
const SessionRowDisplayContext = createContext<SessionRowDisplay>({ detailed: false });

function SidebarStripButton({
	label,
	active = false,
	shortcut,
	tooltipSide = "bottom",
	badge = false,
	children,
	...props
}: Omit<React.ComponentProps<typeof Button>, "children"> & {
	label: string;
	active?: boolean;
	shortcut?: AppShortcutId;
	tooltipSide?: "top" | "bottom";
	/** A small dot for unread things behind the button. */
	badge?: boolean;
	children: ReactNode;
}) {
	return (
		<Tooltip>
			<TooltipTrigger asChild onFocus={openOnKeyboardFocusOnly}>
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
			<TooltipContent shortcut={shortcut} side={tooltipSide}>{label}</TooltipContent>
		</Tooltip>
	);
}

/** Radix closes a menu on select; view choices keep it open. */
function keepMenuOpen(event: Event) {
	event.preventDefault();
}

function SidebarSortRow({ sort, onSortChange, ...props }: {
	sort: SidebarOrchestratorSort;
	onSortChange: (sort: SidebarOrchestratorSort) => void;
} & Record<`data-${string}`, string>) {
	const { t } = useTranslation();
	const sortLabel: Record<SidebarOrchestratorSort, string> = {
		recent: t("shell.sortRecent"),
		name: t("shell.sortName"),
		manual: t("shell.sortManual"),
	};
	return (
		<DropdownMenuSegmentedRow {...props} label={t("shell.sortBy")} onValueChange={(value) => onSortChange(value as SidebarOrchestratorSort)} value={sort}>
			{(["recent", "name", "manual"] as const).map((value) => (
				<DropdownMenuSegment key={value} onSelect={keepMenuOpen} value={value}>
					{sortLabel[value]}
				</DropdownMenuSegment>
			))}
		</DropdownMenuSegmentedRow>
	);
}

function SidebarDensityRow({ density, setDensity, orchestrators = false }: {
	density: SidebarDensity;
	setDensity: (density: SidebarDensity) => void;
	orchestrators?: boolean;
}) {
	const { t } = useTranslation();
	const densityLabel: Record<SidebarDensity, string> = {
		compact: t("shell.densityCompact"),
		detailed: t("shell.densityDetailed"),
	};
	const values: SidebarDensity[] = orchestrators ? ["detailed", "compact"] : ["compact", "detailed"];
	return (
		<DropdownMenuSegmentedRow data-sessions-density={orchestrators ? undefined : ""} label={t("shell.density")} onValueChange={(value) => setDensity(value as SidebarDensity)} value={density}>
			{values.map((value) => (
				<DropdownMenuSegment key={value} onSelect={keepMenuOpen} value={value}>
					{densityLabel[value]}
				</DropdownMenuSegment>
			))}
		</DropdownMenuSegmentedRow>
	);
}

/** The Sessions ⋯ menu: Sort by, Density, mark all read, and the archive. */
function SessionsViewMenu({
	archiveHosts,
	onMarkAllRead,
	onOpenArchive,
	onSortChange,
}: {
	/** Connected computers, each with its own archive beside this computer's. */
	archiveHosts: readonly { hostId: string; label: string }[];
	onMarkAllRead: () => void;
	onOpenArchive: (hostId?: string) => void;
	onSortChange: (sort: SidebarSessionSort) => void;
}) {
	const { t } = useTranslation();
	const sort = useSidebarViewStore((state) => state.sessionSort);
	const density = useSidebarViewStore((state) => state.density);
	const setDensity = useSidebarViewStore((state) => state.setDensity);
	const takesFolders = useProjectFolders(STANDALONE_FOLDER_SCOPE) !== undefined;
	const newFolder = () => {
		const { setSessionsOpen, setFolderDraft } = useSidebarViewStore.getState();
		setSessionsOpen(true);
		setFolderDraft({ scopeKey: STANDALONE_FOLDER_SCOPE.key, sessionKeys: [] });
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
				{/* Each view choice is a label over a segmented track, and choosing keeps
				    the menu open, so the list can be tried both ways without reopening it. */}
				<SidebarSortRow data-sessions-sort="" onSortChange={onSortChange} sort={sort} />
				<SidebarDensityRow density={density} setDensity={setDensity} />
				<DropdownMenuSeparator />
				{takesFolders ? <DropdownMenuItem onSelect={newFolder}>{t("shell.newFolder")}</DropdownMenuItem> : null}
				<DropdownMenuItem onSelect={onMarkAllRead}>{t("shell.markAllRead")}</DropdownMenuItem>
				{archiveHosts.length > 0 ? (
					<DropdownMenuSub>
						<DropdownMenuSubTrigger>{t("column.archive")}</DropdownMenuSubTrigger>
						<DropdownMenuSubContent data-sessions-archive-hosts="">
							<DropdownMenuItem onSelect={() => onOpenArchive()}>{t("remote.thisComputer")}</DropdownMenuItem>
							{archiveHosts.map((host) => (
								<DropdownMenuItem key={host.hostId} onSelect={() => onOpenArchive(host.hostId)}>{host.label}</DropdownMenuItem>
							))}
						</DropdownMenuSubContent>
					</DropdownMenuSub>
				) : (
					<DropdownMenuItem onSelect={() => onOpenArchive()}>{t("column.archive")}</DropdownMenuItem>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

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
	const openNewOrchestrator = useUiStore((state) => state.openNewOrchestrator);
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
					label={t("shell.orchestrators")}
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
						avatarUrl={avatars.get(projectAvatarKey(workspace))}
						connected={connected}
						hostLabel={hostLabel}
						onOpen={() => workspace.hostId && onOpenRemoteProject(workspace.hostId, workspace.id)}
						onOpenOrchestrator={openOrchestrator}
						workspace={workspace}
					/>
				))}
				{count > 0 ? <DropdownMenuSeparator /> : null}
				<DropdownMenuItem onSelect={openNewOrchestrator}>
					<Plus aria-hidden="true" />
					{t("projectBots.create.title")}
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
		</>
	);
}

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
	const bot = isProjectBotWorkspace(workspace) ? workspace.identity : undefined;
	const openBotView = useOpenProjectBotView(workspace);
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
		<DropdownMenuItem onSelect={() => {
			if (bot && connected && !busy) openBotView();
			else if (opensOrchestrator) onOpenOrchestrator(workspace);
			else onOpen();
		}}>
			{bot ? (
				<BotMascot color={bot.color} size="xs" />
			) : (
				<ProjectIcon avatarUrl={avatarUrl} className="size-icon-md" expanded={false} name={workspace.name} seed={workspace.path || workspace.id} />
			)}
			<span className="min-w-0 flex-1 truncate">{bot?.name ?? workspace.name}</span>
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

/** A session list without the sub-menu's indent and rail. */
function FlatSessionList({ dragging = false, testId, ref, children }: { dragging?: boolean; testId?: string; ref?: RefObject<HTMLUListElement | null>; children: ReactNode }) {
	return <SidebarMenuSub className={cn(FLAT_LIST_CLASS, dragging && "pointer-events-none")} data-testid={testId} ref={ref}>{children}</SidebarMenuSub>;
}

const STANDALONE_FOLDER_SCOPE: FolderScope = { key: sessionUiKey(STANDALONE_WORKSPACE_ID), projectId: STANDALONE_WORKSPACE_ID };

/** Only this computer's own standalone sessions go in its folders: not another computer's, a Cloud agent or a project's worker. */
function isStandaloneFolderEntry(entry: SidebarListEntry) {
	return !entry.hostId && !entry.cloud && entry.routeProjectId === STANDALONE_WORKSPACE_ID;
}

const SESSION_LIST_MEASURING = { droppable: { strategy: MeasuringStrategy.BeforeDragging } };
const SESSION_LIST_MODIFIERS = [restrictToListBounds];

/** A session list whose rows drag to reorder it, pins among pins and the rest among the rest. */
function SessionReorderList({
	dndId,
	entries,
	testId,
	onReorder,
	children: renderRow,
}: {
	dndId: string;
	entries: readonly SidebarListEntry[];
	testId?: string;
	onReorder: (next: string[]) => void;
	children: (entry: SidebarListEntry, consumeDragClick: (key: string) => boolean) => ReactNode;
}) {
	const sensors = useReorderSensors();
	const dragClickGuard = usePostDragClickGuard();
	const ids = useMemo(() => entries.map((entry) => entry.key), [entries]);
	const pinned = useMemo(() => new Set(entries.filter((entry) => isPinnedWorker(entry.session)).map((entry) => entry.key)), [entries]);
	const listRef = useRef<HTMLUListElement>(null);
	const draggingRef = useRef(false);
	const endDrag = useCallback(() => {
		if (!draggingRef.current) return;
		draggingRef.current = false;
		setSessionPreviewDragSuppressed(false);
		delete listRef.current?.dataset.listDragging;
	}, []);
	useEffect(() => endDrag, [endDrag]);
	const onDragStart = useCallback(() => {
		draggingRef.current = true;
		setSessionPreviewDragSuppressed(true);
		if (listRef.current) listRef.current.dataset.listDragging = "true";
	}, []);
	const dropOrder = useCallback<SortableDropOrder>((active, over) => {
		const activeId = String(active.id);
		const overId = String(over.id);
		if (pinned.has(activeId) !== pinned.has(overId)) return null;
		return { ids, next: reorderById(ids, activeId, overId) };
	}, [ids, pinned]);
	// The new order lands in the same commit that ends the drag, so the first frame after a drop shows it.
	const onDragEnd = useCallback(({ active, over }: DragEndEvent) => {
		dragClickGuard.markDragEnded(String(active.id));
		endDrag();
		const next = over ? dropOrder(active, over)?.next : null;
		if (next) flushSync(() => onReorder(next));
	}, [dragClickGuard, dropOrder, endDrag, onReorder]);
	return (
		<DndContext
			collisionDetection={closestCenter}
			id={dndId}
			measuring={SESSION_LIST_MEASURING}
			modifiers={SESSION_LIST_MODIFIERS}
			onDragCancel={endDrag}
			onDragEnd={onDragEnd}
			onDragStart={onDragStart}
			sensors={sensors}
		>
			<SortableDropLine order={dropOrder} />
			<SortableContext items={ids} strategy={verticalListSortingStrategy}>
				<FlatSessionList ref={listRef} testId={testId}>
					{entries.map((entry) => renderRow(entry, dragClickGuard.consumeClick))}
				</FlatSessionList>
			</SortableContext>
		</DndContext>
	);
}

function SessionListView({
	entries,
	activeKey,
	onOpenEntry,
	onKilled,
	onRootOver,
	headerRef,
	onPlace,
	onReorder,
}: {
	entries: readonly SidebarListEntry[];
	activeKey?: string;
	onOpenEntry: (entry: SidebarListEntry) => void;
	onKilled: (session: WorkspaceSession) => void;
	onRootOver: (over: boolean) => void;
	headerRef: RefObject<HTMLDivElement | null>;
	onPlace: PlaceSession;
	onReorder: (next: string[]) => void;
}) {
	const { t } = useTranslation();
	const startingTitle = useUiStore((state) => state.startingStandaloneTitle);
	const { detailed } = useContext(SessionRowDisplayContext);
	const listRef = useRef<HTMLDivElement>(null);
	const folders = useProjectFolders(STANDALONE_FOLDER_SCOPE) ?? NO_FOLDERS;
	const namingFolder = useSidebarViewStore((state) => state.folderDraft?.scopeKey === STANDALONE_FOLDER_SCOPE.key);
	const hasFolderRows = folders.length > 0 || namingFolder;
	const pinnedFolder = usePinnedFolder(folders.length > 0 ? STANDALONE_FOLDER_SCOPE.key : null);
	const arranged = useMemo(() => arrangeProjectSessions(entries, folders, pinnedFolder !== null), [entries, folders, pinnedFolder]);
	const sessionOf = useLatestCallback((key: string) => entries.find((entry) => entry.key === key)?.session);
	const canFile = useLatestCallback((key: string) => entries.some((entry) => entry.key === key && isStandaloneFolderEntry(entry)));
	const renderRow = (entry: SidebarListEntry, consumeDragClick?: (key: string) => boolean, tree = false) => {
		const row = { active: entry.key === activeKey, entry, onKilled, onOpenEntry, tree };
		return (
			<FolderScopeContext.Provider key={entry.key} value={isStandaloneFolderEntry(entry) ? STANDALONE_FOLDER_SCOPE : null}>
				{consumeDragClick ? <ListSessionRow consumeDragClick={consumeDragClick} {...row} /> : <StaticSessionRow {...row} />}
			</FolderScopeContext.Provider>
		);
	};
	const list = (dragging: boolean, dropId: string | null, consumeDragClick?: (id: string) => boolean) => (
		<div
			className={cn(hasFolderRows && "sidebar-tree")}
			data-standalone-folders={hasFolderRows ? "" : undefined}
			data-tree-folders={hasFolderRows ? (detailed ? "detailed" : "compact") : undefined}
			ref={listRef}
		>
			<FlatSessionList dragging={dragging} testId="session-list-flat">
				{pinnedFolder && arranged.pinned.length > 0 ? (
					<ProjectFolder
						activeKey={activeKey}
						builtIn
						detailed={detailed}
						dropOver={dropId === pinnedFolder.id}
						entries={arranged.pinned}
						flat
						folder={pinnedFolder}
						scope={STANDALONE_FOLDER_SCOPE}
					>
						{pinnedFolder.collapsed ? null : arranged.pinned.map((entry) => renderRow(entry, consumeDragClick, true))}
					</ProjectFolder>
				) : arranged.pinned.map((entry) => renderRow(entry, consumeDragClick))}
				{arranged.folders.map(({ folder, entries: filed }) => (
					<ProjectFolder
						activeKey={activeKey}
						consumeDragClick={consumeDragClick}
						detailed={detailed}
						dropOver={dropId === folder.id}
						entries={filed}
						flat
						folder={folder}
						key={folder.id}
						scope={STANDALONE_FOLDER_SCOPE}
					>
						{folder.collapsed ? null : filed.map((entry) => renderRow(entry, consumeDragClick, true))}
					</ProjectFolder>
				))}
				<FolderDraftRow detailed={detailed} flat folders={folders} projectRef={listRef} scope={STANDALONE_FOLDER_SCOPE} />
				{arranged.rest.map((entry) => renderRow(entry, consumeDragClick))}
			</FlatSessionList>
		</div>
	);
	return (
		<FolderHomeContext.Provider value={headerRef}>
			<div className="flex flex-col pb-1" data-sidebar-session-list="">
				{startingTitle ? (
					<div className={SECTION_ROW_CLASS} role="status">
						<SessionActivityGlyph state="working" />
						<span className="truncate">{startingTitle}</span>
					</div>
				) : null}
				{entries.length === 0 && !startingTitle && !hasFolderRows ? (
					<p className="px-2.5 py-1.5 text-sm text-passive" data-sidebar-sessions-empty="">{t("shell.noSessions")}</p>
				) : !hasFolderRows ? (
					<SessionReorderList dndId="sidebar-sessions" entries={entries} onReorder={onReorder} testId="session-list-flat">
						{(entry, consumeDragClick) => (
							<FolderScopeContext.Provider key={entry.key} value={isStandaloneFolderEntry(entry) ? STANDALONE_FOLDER_SCOPE : null}>
								<ListSessionRow active={entry.key === activeKey} consumeDragClick={consumeDragClick} entry={entry} onKilled={onKilled} onOpenEntry={onOpenEntry} />
							</FolderScopeContext.Provider>
						)}
					</SessionReorderList>
				) : pinnedFolder ? (
					<ProjectFolderDrag arranged={arranged} canFile={canFile} folders={folders} onPlace={onPlace} onRootOver={onRootOver} pinnedFolderId={pinnedFolder.id} projectRef={listRef} scope={STANDALONE_FOLDER_SCOPE} sessionOf={sessionOf}>{list}</ProjectFolderDrag>
				) : list(false, null)}
			</div>
		</FolderHomeContext.Provider>
	);
}

/** Who shared sessions with this person: a person by name, a teammate by id, a team, or someone unnamed. */
type Sharer = { key: string; name?: string; avatarUrl?: string; userId?: string; team?: string };
type SharedGroup = { sharer: Sharer; group: string; entries: SidebarListEntry[] };
type SharedSection = SharedGroup & { label: string; named: boolean };

/**
 * Who shared a session that is not this person's own: someone in another
 * organization, through a share, or someone else in theirs who started it, as
 * the Artifacts page counts it. Undefined for the person's own sessions.
 */
function sessionSharer(session: WorkspaceSession, workspace: WorkspaceSummary, cloudUserId: string | undefined): Sharer | undefined {
	const cloud = session.cloud;
	if (!cloud) return undefined;
	if (workspace.shared || cloud.shared) {
		const share = workspace.shared;
		const source = share?.sessions?.[session.id] ?? share?.wholeProject ?? share;
		if (source?.byName) return { key: `name:${source.byName}`, name: source.byName, avatarUrl: source.byAvatarUrl };
		const team = source?.viaTeamName ?? cloud.sharedVia;
		return team ? { key: `team:${team}`, team } : { key: "someone" };
	}
	const creator = cloud.createdByUserId;
	return creator && cloudUserId && creator !== cloudUserId ? { key: `user:${creator}`, userId: creator } : undefined;
}

/** Each sharer's name and photo, and the groups in the Standalone sessions sort: by name, or the latest activity first. */
function labelSharedGroups(groups: readonly SharedGroup[], members: readonly CloudCpOrgMember[] | undefined, sort: SidebarSessionSort, someone: string): SharedSection[] {
	const teammates = new Map((members ?? []).map((member) => [member.userId, member]));
	const sections = groups.map(({ sharer, ...group }): SharedSection => {
		const teammate = sharer.userId ? teammates.get(sharer.userId) : undefined;
		const name = sharer.name ?? sharer.team ?? (teammate?.displayName || teammate?.email);
		return { ...group, sharer: teammate?.avatarUrl ? { ...sharer, avatarUrl: teammate.avatarUrl } : sharer, label: name || someone, named: Boolean(name) };
	});
	if (sort === "name") return sections.sort((a, b) => a.label.localeCompare(b.label));
	const latest = (section: SharedSection) => Math.max(...section.entries.map((entry) => sessionLastMessageTimestamp(entry.session)));
	return sections.sort((a, b) => latest(b) - latest(a));
}

/** The Shared with you list: each sharer's sessions under their name, which folds them. */
function SharedSessionsList({ sections, activeKey, onOpenEntry, onKilled, onReorder }: {
	sections: readonly SharedSection[];
	activeKey?: string;
	onOpenEntry: (entry: SidebarListEntry) => void;
	onKilled: (session: WorkspaceSession) => void;
	onReorder: (group: string, entries: readonly SidebarListEntry[], next: string[]) => void;
}) {
	const { t } = useTranslation();
	const collapsedSharers = useSidebarViewStore((state) => state.collapsedSharers);
	const setSharerCollapsed = useSidebarViewStore((state) => state.setSharerCollapsed);
	return (
		<div className="flex flex-col pb-1" data-sidebar-shared-list="">
			{sections.map(({ sharer, label, named, group, entries }, index) => {
				const collapsed = collapsedSharers.includes(sharer.key);
				return (
					<div aria-label={t("teams.sharedBy", { name: label })} className="flex flex-col" data-shared-sharer={sharer.key} key={sharer.key} role="group">
						<div className={PLACE_LABEL_CLASS} data-orchestrator-place-label="">
							<PlaceLabelToggle
								collapsed={collapsed}
								label={label}
								leading={!named ? null : sharer.team ? <TeamTile name={label} size="xs" /> : <PersonAvatar avatarUrl={sharer.avatarUrl} name={label} size="xs" />}
								onClick={() => setSharerCollapsed(sharer.key, !collapsed)}
							/>
						</div>
						{collapsed ? null : (
							<SessionReorderList dndId={`sidebar-shared-${index}`} entries={entries} onReorder={(next) => onReorder(group, entries, next)}>
								{(entry, consumeDragClick) => (
									<ListSessionRow active={entry.key === activeKey} consumeDragClick={consumeDragClick} entry={entry} key={entry.key} onKilled={onKilled} onOpenEntry={onOpenEntry} />
								)}
							</SessionReorderList>
						)}
					</div>
				);
			})}
		</div>
	);
}

/** A row that drags, of a SessionReorderList or a list with folders. */
const ListSessionRow = memo(function ListSessionRow({
	entry,
	active,
	onOpenEntry,
	onKilled,
	consumeDragClick,
	tree = false,
	hideHost = false,
}: {
	entry: SidebarListEntry;
	active: boolean;
	onOpenEntry: (entry: SidebarListEntry) => void;
	onKilled: (session: WorkspaceSession) => void;
	consumeDragClick: (key: string) => boolean;
	tree?: boolean;
	hideHost?: boolean;
}) {
	const { attributes, isDragging, listeners, setActivatorNodeRef, setNodeRef } = useSortable({
		animateLayoutChanges: noLayoutAnimation,
		id: entry.key,
	});
	const reorder = useMemo(
		() => ({ attributes, isDragging, listeners, setActivatorNodeRef, setNodeRef, consumeDragClick: () => consumeDragClick(entry.key) }),
		[attributes, consumeDragClick, entry.key, isDragging, listeners, setActivatorNodeRef, setNodeRef],
	);
	const open = useCallback(() => onOpenEntry(entry), [entry, onOpenEntry]);
	const flash = useSidebarViewStore((state) => state.flashingWorkers.has(entry.key));
	return (
		<SessionRow
			active={active}
			cloud={entry.cloud}
			flash={flash}
			hostLabel={hideHost ? undefined : entry.hostLabel}
			indented={false}
			onKilled={onKilled}
			onOpen={open}
			reorder={reorder}
			session={entry.session}
			tree={tree}
		/>
	);
});

/** A row that does not drag, while a list's first folder is being named. */
const StaticSessionRow = memo(function StaticSessionRow({ entry, active, onOpenEntry, onKilled, tree = false, hideHost = false }: {
	entry: SidebarListEntry;
	active: boolean;
	onOpenEntry: (entry: SidebarListEntry) => void;
	onKilled: (session: WorkspaceSession) => void;
	tree?: boolean;
	hideHost?: boolean;
}) {
	const open = useCallback(() => onOpenEntry(entry), [entry, onOpenEntry]);
	const flash = useSidebarViewStore((state) => state.flashingWorkers.has(entry.key));
	return (
		<SessionRow
			active={active}
			cloud={entry.cloud}
			flash={flash}
			hostLabel={hideHost ? undefined : entry.hostLabel}
			indented={false}
			onKilled={onKilled}
			onOpen={open}
			session={entry.session}
			tree={tree}
		/>
	);
});

/**
 * A Detailed row's second line: the session's PRs (else the project, or the branch; a worker under
 * its orchestrator shows its latest message before the branch), then where the
 * session runs when that is not this computer (the cloud, or a remote machine
 * by name), and the agent's logo at the right end.
 */
function SessionRowDetail({ session, project, cloud, hostLabel, nested = false }: {
	session: WorkspaceSession;
	project?: SessionRowProject;
	cloud: boolean;
	nested?: boolean;
	/** Listed under its group label, which already says where it belongs. */
	hostLabel?: string;
}) {
	const { t } = useTranslation();
	const prLine = sessionPRLine(session.prs ?? []);
	let label: string;
	if (prLine?.key === "shell.prLine.allMerged") label = t(prLine.key, { total: prLine.total });
	else if (prLine) {
		const line = t(prLine.key, { number: prLine.number });
		label = prLine.total > 1 ? t("shell.prLine.withCount", { line, total: prLine.total }) : line;
	} else if (nested) label = session.latestMessage || sessionBranchPresentation(session).branch || "";
	else label = project?.name ?? session.branch ?? session.latestMessage ?? t("remote.standalone");
	return (
		<span className="flex h-4 min-w-0 items-center gap-1.5 text-caption text-muted-foreground" data-session-detail="">
			{project?.botColor ? (
				<BotMascot color={project.botColor} size="xs" className="size-icon-sm" />
			) : project ? (
				<ProjectIcon avatarUrl={project.avatarUrl} className="size-icon-sm shrink-0" expanded={false} name={project.name} seed={project.seed} />
			) : null}
			<span className="min-w-0 shrink truncate" data-session-detail-text="" title={label === session.latestMessage ? label : undefined}>
				{label}
			</span>
			{cloud ? (
				<span className="inline-flex shrink-0" data-session-where="cloud" title={t("shell.runsInCloud")}>
					<CloudMark />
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
// something to fix, green is ready, purple is merged. A review is yours to do but nothing is wrong, so it stays quiet.
const ACTIVITY_LABEL_TONE = {
	working: "text-status-working",
	fixing_ci: "text-status-validating",
	input: "text-status-in-review",
	attention: "text-destructive",
	ready: "text-status-ready",
	review: "text-muted-foreground",
	merged: "text-status-merged",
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

type SessionReorder = Pick<SortableRow, "isDragging" | "listeners" | "setActivatorNodeRef" | "setNodeRef"> & {
	attributes?: SortableRow["attributes"];
	/** True for the click a drop of this row leaves behind, which must not open it. */
	consumeDragClick?: () => boolean;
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
	flash = false,
	onKilled,
	onOpen,
	reorder,
}: {
	session: WorkspaceSession;
	active: boolean;
	/** A new worker's row takes the chat's jump-to-message flash once. */
	flash?: boolean;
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
	/** Present only for rows inside a reorderable session list. */
	reorder?: SessionReorder;
}) {
	const { t } = useTranslation();
	const display = useContext(SessionRowDisplayContext);
	const detailed = display.detailed;
	const detailedRowClass = tree ? "h-12 p-1.5" : "h-12 py-0 pl-1.5 pr-2";
	const titleLineClass = cn("flex min-w-0 items-center gap-1.5", tree ? "h-4.5 leading-4.5" : "h-5");
	const project = display.projectOf?.(session);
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
	const canPreload = !session.cloud && !active && !listIsDragging && !reorder?.isDragging;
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
		clearTimeout(menuPrefetchTimerRef.current);
		prefetchEditorHandoffState(queryClient, session);
		if (!active) warmSessionArtifactPreviews(session, queryClient, session.hostId, { speculative: true });
	};
	const prefetchConversation = () => {
		if (!canPreload || (!session.hostId && !hasTrustedApiBaseUrl())) return;
		prefetchSessionCard(queryClient, session);
		if (!canPrefetch) return;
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
		if (!canPrefetch || session.needsResume || (!session.hostId && !hasTrustedApiBaseUrl()) || !canResumeAgent(session)) return;
		void resumeAgentOnOpen(session.id, session.hostId)
			.catch(() => {})
			.finally(() => {
				void refreshWorkspaces();
				void queryClient.invalidateQueries({ queryKey: conversationQueryKey(session.id, session.hostId) });
			});
	};
	// A session shared from another organization is the sharer's to name.
	const renamable = !session.cloud?.shared;
	const [archiveOpen, setArchiveOpen] = useState(false);
	const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
	const beginRename = useCallback(() => {
		if (!renamable) return;
		// The editor replaces the row, unmounting a context menu that is still
		// open. Radix reports that close from an effect the unmount skips, so
		// contextMenuOpen would stay true and keep the preview off for good.
		setContextMenuOpen(false);
		setActionsMenuOpen(false);
		rename.begin();
	}, [rename.begin, renamable]);
	const titleLine = (
		<>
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
				{naming ? <span aria-hidden="true" className="sidebar-title-shimmer" ref={observeWorkingRow}><span><span><span className="session-title-track">{session.title}</span></span></span></span> : null}
			</span>
			{hostLabel && !detailed ? <HostPill label={hostLabel} /> : null}
			{cloud && !detailed ? <CloudMark /> : null}
			</>
	);

	if (rename.isEditing) {
		const input = (
			<input
				aria-label={t("shell.renameSession", { title: session.title })}
				autoFocus
				className={cn(
					"relative z-1 h-full min-w-0 flex-1 appearance-none border-0 bg-transparent! p-0 text-sm text-foreground outline-none ring-0 focus:outline-none focus:ring-0",
					!detailed && (session.lastInteractionAt ?? session.lastUserMessageAt) && "pr-[36px]",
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
		);

		return (
			<SidebarMenuSubItem className={cn(tree ? "sidebar-tree-item" : indented && "pl-0.5", detailed && "my-0.5")}>
				<div
					className={cn(
						"group/nav-row relative flex w-full items-center gap-1.5 rounded-lg",
						detailed ? detailedRowClass : cn("h-8 py-0 pr-1", tree ? "pl-0.5" : "pl-1"),
						active && "text-foreground",
					)}
					data-chat-flash={flash ? "" : undefined}
					data-session-row={sessionUiKey(session.id, session.hostId)}
				>
					<NavRowHighlight active={active} />
					{detailed ? (
						<span className="relative z-1 flex min-w-0 flex-1 flex-col gap-0.5">
							<span className={titleLineClass}>
								{input}
							</span>
							<SessionRowDetail cloud={cloud} hostLabel={hostLabel} nested={display.nested} project={project} session={session} />
						</span>
					) : (
						<>
							<SessionStatusDot indicator={indicator} session={session} />
							{input}
							<SessionMessageAge session={session} />
						</>
					)}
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
					className={cn(tree ? "sidebar-tree-item" : indented && "pl-0.5", detailed && "my-0.5", reorder?.isDragging && "opacity-60")}
					data-dragging={reorder?.isDragging ? "true" : undefined}
					ref={rowNodeRef}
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
					data-chat-flash={flash ? "" : undefined}
					data-session-row={sessionUiKey(session.id, session.hostId)}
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
							{...(reorder?.attributes ?? {})}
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
								"items-center",
								detailed ? detailedRowClass : "h-8 py-0",
								tree && TREE_ROW_HIT_CLASS,
								SESSION_BUTTON_REACH_CLASS,
								// In the tree the pill starts after the arm, so the dot keeps the
								// reference's 8px inset from the pill's edge.
								// The compact mark's own box pads it 6px; 4px more keeps it off the
								// highlight's edge, about as far as the row's buttons sit from the other.
								!detailed && (tree ? "pl-0.5" : "pl-1"),
								!detailed && ((session.isPinned || (session.lastInteractionAt ?? session.lastUserMessageAt)) ? "pr-[36px]" : "pr-2.5"),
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
							onPointerDown={(event) => {
								reorder?.listeners?.onPointerDown?.(event);
								// A press comes before the click, so even a quick one opens on a card already read.
								prefetchConversation();
								// Pulled out past the sidebar's side, a local session goes onto a chat as its chip.
								if (!session.hostId && !session.cloud) liftSidebarSession(event, session);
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
								if (event.detail > 1 || reorder?.consumeDragClick?.()) return;
								if (suppressTouchOpenRef.current) {
									suppressTouchOpenRef.current = false;
									return;
								}
								if (focusShownSessionPane(session)) return;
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
											titleLineClass,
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
									<SessionRowDetail cloud={cloud} hostLabel={hostLabel} nested={display.nested} project={project} session={session} />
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
				<ContextMenuContent className="w-48" onCloseAutoFocus={keepFocusWhileNamingFolder}>
					{/* Archiving is the owner workspace's; a guest's archive would always be refused. */}
					<SessionRowMenuItems onArchive={session.cloud?.shared ? undefined : () => setArchiveOpen(true)} onRename={beginRename} session={session} />
				</ContextMenuContent>
			) : null}
		</ContextMenu>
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
	const workerLabels = useWorkerLabels();
	const mutations = useContext(SessionRowMutationsContext);
	const { detailed } = useContext(SessionRowDisplayContext);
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
			aria-label={pinned ? t(workerLabels ? "worker.unpin" : "shell.unpinSession") : t(workerLabels ? "worker.pin" : "shell.pinSession")}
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
			className={cn("pointer-events-none absolute right-0 z-chrome", detailed ? "top-1 h-control-sm" : "inset-y-0")}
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
											aria-label={t(workerLabels ? "worker.archive" : "shell.archiveSession")}
											className={SESSION_ACTION_CLASS}
											disabled={isKilling}
											onClick={handleArchive}
											type="button"
										>
											<Archive aria-hidden="true" />
										</Button>
									</span>
								</TooltipTrigger>
								<TooltipContent side="top" shortcut={active ? "archive-session" : undefined}>{t(workerLabels ? "worker.archive" : "shell.archiveSession")}</TooltipContent>
							</Tooltip>
						}
					/>
				)}
				{/* A detailed row's last slot is the row menu (pin, rename and the
				    rest), the same entries as right-clicking it. */}
				{detailed && onRename ? (
					<DropdownMenu modal={false} onOpenChange={setMenuOpen} open={menuOpen}>
						<DropdownMenuTrigger asChild>
							<Button
								size="icon-xs"
								variant="quiet"
								data-telemetry-id="sidebar.session_more"
								aria-label={t(workerLabels ? "worker.actions" : "shell.sessionActions")}
								className={SESSION_ACTION_CLASS}
								onClick={(event) => event.stopPropagation()}
								type="button"
							>
								<MoreHorizontal aria-hidden="true" />
							</Button>
						</DropdownMenuTrigger>
						{menuOpen ? (
							<DropdownMenuContent align="end" className="w-48" onClick={(event) => event.stopPropagation()} onCloseAutoFocus={keepFocusWhileNamingFolder}>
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

function FooterAppMenu({
	onOpenSettings,
	onOpenUsage,
	tabIndex,
}: {
	onOpenSettings: () => void;
	onOpenUsage: () => void;
	tabIndex: number;
}) {
	const { t } = useTranslation();
	const { configured, session, status, signIn } = useCloudSession();
	// Dev + loopback CP: open the local email/password dialog instead of WorkOS.
	const { available: localAuthAvailable } = useCloudLocalAuth();
	const openLocalSignIn = useLocalSignInDialogStore((s) => s.openDialog);
	const { requestSignOut, signOutDialog } = useConfirmedCloudSignOut();
	const signedIn = configured && status === "authenticated";
	const canSignIn = configured && status === "unauthenticated";
	const label = signedIn ? t("shell.signedInAs", { email: session?.user.email ?? "Orchestrator Cloud" }) : canSignIn ? t("shell.signIn") : t("shell.settings");

	return (
		<span className="inline-flex min-w-0 flex-1">
		<DropdownMenu>
			<Tooltip>
				<TooltipTrigger asChild>
					<DropdownMenuTrigger asChild>
						<Button
							aria-label={label}
							className="relative w-full min-w-0 justify-start [&_svg]:size-icon-md"
							data-testid="footer-app-menu"
							size="sm"
							tabIndex={tabIndex}
							type="button"
							variant="quiet"
						>
							{signedIn ? (
								<>
									<AccountAvatar size="sm" user={session?.user} />
									<span className="truncate">{accountName(session?.user)}</span>
								</>
							) : canSignIn ? t("shell.signIn") : <User aria-hidden="true" />}
						</Button>
					</DropdownMenuTrigger>
				</TooltipTrigger>
				<TooltipContent side="top">{signedIn ? accountName(session?.user) : label}</TooltipContent>
			</Tooltip>
			<DropdownMenuContent side="top" align="end" sideOffset={8} collisionPadding={8} className="w-56" data-footer-app-menu="">
				{signedIn ? (
					<>
						<CloudAccountMenuHeader />
						<DropdownMenuSeparator />
					</>
				) : null}
				{canSignIn ? (
					<>
						<DropdownMenuItem onSelect={() => (localAuthAvailable ? openLocalSignIn() : signIn())}>
							<LogIn aria-hidden="true" />
							{t("shell.signIn")}
						</DropdownMenuItem>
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
				{signedIn ? (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuItem onSelect={requestSignOut} variant="destructive">
							<LogOut aria-hidden="true" />
							{t("shell.signOut")}
						</DropdownMenuItem>
					</>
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

function SidebarProjectFlow({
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
	useNewOrchestratorEntry(true);
	// Try Cloud (an in-app nudge) opens the same flow on its Cloud step.
	const createCloudProjectNonce = useUiStore((state) => state.createCloudProjectNonce);
	const cloudSourceSignal = useMemo(() => (createCloudProjectNonce > 0 ? { source: "cloud" as const, nonce: createCloudProjectNonce } : null), [createCloudProjectNonce]);
	const folderDropRequest = useUiStore((state) =>
		state.folderDropRequest && state.folderDropRequest.nonce !== state.folderDropHandledNonce ? state.folderDropRequest : null);
	const consumeFolderDropRequest = useUiStore((state) => state.consumeFolderDropRequest);
	const requestNewTask = useUiStore((state) => state.requestNewTask);
	const [hostId, setHostId] = useState<string>();
	const host = remoteHosts?.find((candidate) => candidate.hostId === hostId);
	return (
		<CreateProjectFlow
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
			sourceSignal={cloudSourceSignal}
		/>
	);
}
