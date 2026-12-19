import { recordArtifactOpened } from "../lib/opened-artifacts";
import { Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ChevronLeft, Code2, Eye, FolderOpen, Maximize2, MessageSquarePlus, SquareTerminal, ZoomIn, ZoomOut } from "@/components/app-icons";
import { isInlineArtifactUrl } from "../../shared/agent-page-url";
import type { OpenArtifactsTargetId } from "../../shared/editor-handoff";
import { useOpenSessionArtifacts } from "../hooks/useEditorHandoff";
import { cloudArtifactFileUrl, useCloudArtifactAccess, usePinnedArtifactUrl } from "../hooks/useCloudArtifacts";
import { useHostServesMediaVersions, useRestoreArtifactVersion, type CloudArtifactVersions } from "../hooks/useArtifactVersions";
import { useArtifactFileChanges } from "../hooks/useArtifactFileChanges";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudMeUserId } from "../hooks/useCloudMeUserId";
import { useFileAnnotation } from "../hooks/useFileAnnotation";
import { CloudArtifactAccessError, sessionArtifactFileQueryOptions, type ArtifactSave } from "../hooks/useSessionWorkspaceFiles";
import { cloudSessionsQueryKey } from "../hooks/useWorkspaceQuery";
import type { ArtifactMenuAction, ArtifactMenuActions } from "../lib/artifact-menu";
import { commitArtifactFramesInside, moveElement, parkArtifactFramesInside } from "../lib/artifact-frame-cache";
import { ArtifactScrollMemory, ArtifactScrollMemoryContext, useArtifactScrollRestore } from "../lib/artifact-scroll-memory";
import { ArtifactZoomContext, ArtifactZoomController, MAX_ARTIFACT_ZOOM, MIN_ARTIFACT_ZOOM, ZOOM_CONTROLS_REVEAL_PX, applyZoomShortcut, useArtifactZoomState, useArtifactZoomTarget, wheelZoomFactor, zoomShortcut } from "../lib/artifact-zoom";
import { useArtifactFrameEscape } from "../lib/artifact-escape";
import { MAX_ARTIFACT_TEXT_BYTES } from "../lib/artifact-text-limit";
import { aoBridge } from "../lib/bridge";
import { fileMediaKind } from "../lib/file-media";
import { isMacPlatform, isWindowsPlatform } from "../lib/platform";
import { artifactChangeError, artifactKey, canChangeSessionArtifacts, findHostShareLink, type ArtifactRow } from "../lib/artifacts";
import { isArchivedSession } from "../lib/standalone-archive";
import { LOCAL_HOST, sessionUiKey } from "../lib/hosts";
import { mediaPlaybackKey } from "../lib/media-playback";
import { cn } from "../lib/utils";
import { useUiStore, type RememberedArtifactsView, type ScrollPosition } from "../stores/ui-store";
import type { SessionArtifact, WorkspaceSession } from "../types/workspace";
import { AppBrowserLinkContext } from "./AppLink";
import { ArtifactActionsMenu, openCloudArtifactsFolder } from "./ArtifactActionsMenu";
import { artifactAtPath, deliverableArtifacts } from "../../../../packages/shared/artifacts/deliverables";
import { ShareArtifactButton, useHostShareLinks, useReconciledShareLinks, useShareAvailable } from "./ShareArtifactPopover";
import { ArtifactCommentsButton, ArtifactCommentsWorkspace, artifactCommentsKind } from "./artifact-comments/ArtifactComments";
import { ARTIFACT_VIEW_IN_CHAT_EVENT, LocalArtifactCommentsBar, LocalArtifactCommentsButton } from "./artifact-comments/LocalArtifactComments";
import { useArtifactCommentQueue, useQueuedArtifactAnnotation } from "../hooks/useArtifactCommentQueue";
import { artifactCommentsKey, useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { LocalArtifactPageComments } from "./artifact-comments/LocalArtifactPageComments";
import { sharedArtifactLinkId } from "../../../../packages/shared/artifacts/shared-artifact-link";
import { ArtifactGalleryCard } from "./ArtifactGalleryCard";
import { ArtifactFindScope } from "./ArtifactFindScope";
import { ArtifactFileView } from "./ArtifactFileView";
import { CloudArtifactFrame } from "./CloudArtifactFrame";
import { ArtifactHistoryMenu, ArtifactVersionPreview } from "./ArtifactHistory";
import { ArtifactPageFrame } from "./ArtifactPageFrame";
import { Button } from "./ui/button";
import { CloseButton } from "./ui/close-button";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator } from "./ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { BrowserIcon } from "./icons";
import { formatBytes } from "./ReadOnlyFileView";
import { FileAnnotationComposer, PanelMessage, RetryButton } from "./WorkspaceDiffView";
import { GridSpacer, useVirtualGridRows } from "../hooks/useVirtualGridRows";

export type ArtifactOpenRequest = { feedback?: boolean; key: number; path: string };

// How long a failed open or copy stays in the header.
const ERROR_CLEAR_MS = 5_000;

/** The session's artifacts, newest first. */
function sortedArtifacts(artifacts: SessionArtifact[]): SessionArtifact[] {
	return [...artifacts].sort(
		(a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || a.path.localeCompare(b.path),
	);
}

/** Whether an HTML file is too large for its source to be read as text. */
function htmlSourceTooLarge(artifact: SessionArtifact | undefined): boolean {
	return artifact?.kind === "html" && (artifact.size ?? 0) > MAX_ARTIFACT_TEXT_BYTES;
}

/** What the view shows when it mounts. */
type InitialArtifactsView = {
	path: string | null;
	awaited: boolean;
	htmlSource: boolean;
	previewVersion: number | null;
	zoom?: number;
	scroll?: ScrollPosition;
	requestKey?: number;
	/** The file was kept unlisted because the list was still loading: it shows once listed, or goes when the list settles without it. */
	untilListed?: boolean;
};

/**
 * The view as the session last left it, so the tab and the session come back
 * as they were: the same file, page or source, version, zoom and scroll. An
 * open request made while the view was away (a Summary or chat link) wins. A
 * file renamed meanwhile is found by the path it had; one deleted meanwhile
 * leaves the list showing, unless the list is still loading.
 */
export function initialArtifactsView(
	memory: RememberedArtifactsView | undefined,
	request: ArtifactOpenRequest | null | undefined,
	files: readonly SessionArtifact[] | undefined,
	listPending: boolean,
): InitialArtifactsView {
	if (request && request.key !== memory?.requestKey) {
		return { path: request.path, awaited: true, htmlSource: false, previewVersion: null, requestKey: request.key };
	}
	const list: InitialArtifactsView = { path: null, awaited: false, htmlSource: false, previewVersion: null, requestKey: memory?.requestKey };
	if (!memory) return list;
	if (memory.path === null) return { ...list, scroll: memory.scroll };
	const listed = artifactAtPath(files, memory.path);
	if (!listed && !memory.awaited && !listPending) return list;
	const renamed = listed !== undefined && listed.path !== memory.path;
	return {
		path: listed?.path ?? memory.path,
		awaited: Boolean(memory.awaited) && !listed,
		// A page whose source is too large to read comes back as its page:
		// its source would show only that it is too large.
		htmlSource: Boolean(memory.htmlSource) && !htmlSourceTooLarge(listed),
		// A saved version belongs to the path it was saved under.
		previewVersion: renamed ? null : memory.previewVersion ?? null,
		zoom: memory.zoom,
		scroll: memory.scroll,
		requestKey: memory.requestKey,
		untilListed: !listed && !memory.awaited,
	};
}

function fileManagerName(): string {
	return isMacPlatform() ? "Finder" : isWindowsPlatform() ? "File Explorer" : "File Manager";
}

function terminalName(): string {
	return isWindowsPlatform() ? "Command Prompt" : "Terminal";
}

/** Opens the session's artifact directory in the file manager or a terminal. */
function OpenArtifactsFolderButtons({ sessionId }: { sessionId: string }) {
	const { t } = useTranslation();
	const open = useOpenSessionArtifacts();
	const resetOpen = open.reset;
	useEffect(() => {
		if (!open.error) return;
		const timer = setTimeout(resetOpen, ERROR_CLEAR_MS);
		return () => clearTimeout(timer);
	}, [open.error, resetOpen]);
	const targets: { id: OpenArtifactsTargetId; label: string; icon: typeof FolderOpen }[] = [
		{ id: "file-manager", label: t("editor.openInTarget", { name: fileManagerName() }), icon: FolderOpen },
		{ id: "terminal", label: t("editor.openInTarget", { name: terminalName() }), icon: SquareTerminal },
	];
	return (
		<>
			{open.error ? (
				<span className="min-w-0 truncate text-caption text-destructive" role="alert" title={open.error.message}>
					{open.error.message}
				</span>
			) : null}
			{targets.map(({ id, label, icon: Icon }) => (
				<Tooltip key={id}>
					<TooltipTrigger asChild>
						<Button
							aria-label={label}
							disabled={open.isPending}
							onClick={() => open.mutate({ sessionId, targetId: id })}
							size="icon-sm"
							type="button"
							variant="ghost"
						>
							<Icon aria-hidden="true" className="size-icon-sm" />
						</Button>
					</TooltipTrigger>
					<TooltipContent side="bottom">{label}</TooltipContent>
				</Tooltip>
			))}
		</>
	);
}

/** A cloud session's artifacts copied to its folder under ~/.ao and opened there. */
function OpenCloudArtifactsFolderButton({ orgId, sessionId }: { orgId: string; sessionId: string }) {
	const { t } = useTranslation();
	const { client, baseUrl } = useCloudCp();
	const open = useMutation({ mutationFn: () => openCloudArtifactsFolder(client, baseUrl, orgId, sessionId) });
	const resetOpen = open.reset;
	useEffect(() => {
		if (!open.error) return;
		const timer = setTimeout(resetOpen, ERROR_CLEAR_MS);
		return () => clearTimeout(timer);
	}, [open.error, resetOpen]);
	const label = t("editor.openInTarget", { name: fileManagerName() });
	return (
		<>
			{open.error ? (
				<span className="min-w-0 truncate text-caption text-destructive" role="alert" title={open.error.message}>
					{open.error.message}
				</span>
			) : null}
			<Tooltip>
				<TooltipTrigger asChild>
					<Button aria-label={label} disabled={open.isPending} onClick={() => open.mutate()} size="icon-sm" type="button" variant="ghost">
						<FolderOpen aria-hidden="true" className="size-icon-sm" />
					</Button>
				</TooltipTrigger>
				<TooltipContent side="bottom">{label}</TooltipContent>
			</Tooltip>
		</>
	);
}

// The zoom toolbar fades out this long after the last zoom or pointer visit.
const ZOOM_CONTROLS_IDLE_MS = 1_500;

/**
 * The open artifact's zoom, floating over the bottom of the preview: out, the
 * level (which resets to fit), and in. Shown while the artifact can zoom, and
 * only while in use: it appears when a file opens, on any zoom (pinch, its
 * buttons or the shortcuts), when the pointer nears the bottom edge (over a
 * local framed page, the page reports that through the controller), and when
 * the pointer reaches its own spot, then fades out once idle. Hover or
 * keyboard focus keeps it up.
 */
function ArtifactZoomControls({ controller }: { controller: ArtifactZoomController }) {
	const { t } = useTranslation();
	const { available, zoom } = useArtifactZoomState(controller);
	const toolbarRef = useRef<HTMLDivElement>(null);
	const hideTimer = useRef<number | undefined>(undefined);
	const [shown, setShown] = useState(true);
	const [held, setHeld] = useState(false);
	const reveal = useCallback(() => {
		setShown(true);
		window.clearTimeout(hideTimer.current);
		hideTimer.current = window.setTimeout(() => setShown(false), ZOOM_CONTROLS_IDLE_MS);
	}, []);
	useEffect(() => () => window.clearTimeout(hideTimer.current), []);
	useEffect(() => {
		if (available) reveal();
	}, [available, reveal, zoom]);
	useEffect(() => {
		const area = toolbarRef.current?.parentElement;
		if (!available || !area) return;
		const onPointerMove = (event: PointerEvent) => {
			if (area.getBoundingClientRect().bottom - event.clientY <= ZOOM_CONTROLS_REVEAL_PX) reveal();
		};
		area.addEventListener("pointermove", onPointerMove);
		const unsubscribe = controller.onReveal(reveal);
		return () => {
			area.removeEventListener("pointermove", onPointerMove);
			unsubscribe();
		};
	}, [available, controller, reveal]);
	if (!available) return null;
	const visible = shown || held;
	const release = () => {
		setHeld(false);
		reveal();
	};
	const controls = [
		{ label: t("artifacts.zoomOut"), icon: ZoomOut, disabled: zoom <= MIN_ARTIFACT_ZOOM, onClick: () => controller.step(-1) },
		{ label: t("artifacts.zoomIn"), icon: ZoomIn, disabled: zoom >= MAX_ARTIFACT_ZOOM, onClick: () => controller.step(1) },
	];
	const button = ({ label, icon: Icon, disabled, onClick }: (typeof controls)[number]) => (
		<Tooltip key={label}>
			<TooltipTrigger asChild>
				<Button aria-label={label} disabled={disabled} onClick={onClick} size="icon-sm" type="button" variant="quiet">
					<Icon aria-hidden="true" className="size-icon-sm" />
				</Button>
			</TooltipTrigger>
			<TooltipContent side="top">{label}</TooltipContent>
		</Tooltip>
	);
	return (
		<div
			aria-label={t("artifacts.zoom")}
			className={cn(
				"absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-px rounded-lg border border-(--color-border-overlay) bg-overlay p-0.5 text-popover-foreground shadow-(--shadow-popover)",
				"transition-opacity duration-(--duration-normal) ease-out motion-reduce:transition-none",
				// Hidden, it still takes the pointer: hovering where it sits brings it
				// back, even over a framed page whose own pointer moves never reach here.
				!visible && "opacity-0",
			)}
			data-state={visible ? "visible" : "hidden"}
			onBlur={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget as Node | null)) release();
			}}
			onFocus={() => setHeld(true)}
			onPointerEnter={() => setHeld(true)}
			onPointerLeave={release}
			ref={toolbarRef}
			role="group"
		>
			{button(controls[0])}
			<Tooltip>
				<TooltipTrigger asChild>
					<Button aria-label={t("artifacts.resetZoom")} className="min-w-10 px-1 tabular-nums" onClick={() => controller.reset()} size="sm" type="button" variant="quiet">
						{Math.round(zoom * 100)}%
					</Button>
				</TooltipTrigger>
				<TooltipContent side="top">{t("artifacts.resetZoom")}</TooltipContent>
			</Tooltip>
			{button(controls[1])}
		</div>
	);
}

/**
 * The open file's view actions, in its name menu ahead of the file actions:
 * an HTML artifact's page or source, the file view's display modes and
 * actions (Edit, Add feedback), Open in AO Browser, and History. The menu
 * mounts this each time it opens, so it reads the file view's current actions.
 * The file actions always follow, so every group ends with a separator.
 */
function ArtifactViewMenuItems({ fileActions, history, onOpenInAOBrowser, page }: {
	fileActions: ArtifactMenuActions;
	history: ReactNode;
	onOpenInAOBrowser?: () => void;
	page?: { showingSource: boolean; onShowSource: (source: boolean) => void };
}) {
	const { t } = useTranslation();
	const actions = fileActions.current;
	const modes = actions.filter((action) => action.mode);
	const others = actions.filter((action) => !action.mode);
	const groups: { key: string; node: ReactNode }[] = [];
	if (page) {
		groups.push({ key: "page", node: (
			<DropdownMenuRadioGroup onValueChange={(value) => page.onShowSource(value === "source")} value={page.showingSource ? "source" : "page"}>
				<DropdownMenuRadioItem value="page"><Eye aria-hidden="true" />{t("files.rendered")}</DropdownMenuRadioItem>
				<DropdownMenuRadioItem value="source"><Code2 aria-hidden="true" />{t("chat.render.viewSource")}</DropdownMenuRadioItem>
			</DropdownMenuRadioGroup>
		) });
	}
	if (modes.length > 1) {
		groups.push({ key: "modes", node: (
			<DropdownMenuRadioGroup
				onValueChange={(value) => modes.find((mode) => mode.id === value)?.onSelect()}
				value={modes.find((mode) => mode.mode?.checked)?.id ?? ""}
			>
				{modes.map((mode) => (
					<DropdownMenuRadioItem disabled={mode.disabled} key={mode.id} value={mode.id}>{mode.icon}{mode.label}</DropdownMenuRadioItem>
				))}
			</DropdownMenuRadioGroup>
		) });
	}
	if (others.length > 0 || onOpenInAOBrowser) {
		groups.push({ key: "actions", node: (
			<>
				{others.map((action: ArtifactMenuAction) => (
					<DropdownMenuItem disabled={action.disabled} key={action.id} onSelect={action.onSelect}>{action.icon}{action.label}</DropdownMenuItem>
				))}
				{onOpenInAOBrowser ? (
					<DropdownMenuItem onSelect={onOpenInAOBrowser}><BrowserIcon aria-hidden="true" />{t("inspector.openInAOBrowser")}</DropdownMenuItem>
				) : null}
			</>
		) });
	}
	if (history) groups.push({ key: "history", node: history });
	// Each group ends with a separator from the file actions after it, so a menu
	// with none of these starts straight at the file actions.
	return groups.map(({ key, node }) => (
		<Fragment key={key}>
			{node}
			<DropdownMenuSeparator />
		</Fragment>
	));
}

const VIEWER_FRAME_CLASS = "flex h-full min-h-0 flex-1 flex-col outline-none";

const MODAL_ESCAPE_OWNERS = "[data-artifact-comment-ui], .cm-search, .cm-tooltip-autocomplete";
const BACKDROP_DRAG_THRESHOLD_PX = 4;

function isArtifactModalPortalTarget(target: EventTarget | null): boolean {
	return target instanceof Element && Boolean(target.closest("[data-artifact-comment-ui], [data-radix-popper-content-wrapper], [role='menu'], [role='dialog'], [role='alertdialog'], [data-slot='dialog-overlay']"));
}

function ArtifactModalOverlay({ onDismiss }: { onDismiss: () => void }) {
	const startRef = useRef<{ dragging: boolean; id: number; inTopbar: boolean; x: number; y: number } | null>(null);
	useEffect(() => () => {
		if (startRef.current?.dragging && startRef.current.inTopbar) aoBridge.window.dragEnd();
		startRef.current = null;
	}, []);
	return (
		<div
			aria-hidden="true"
			className="dialog-overlay dialog-overlay-no-drag animate-overlay-in motion-reduce:animate-none"
			data-slot="dialog-overlay"
			data-state="open"
			onPointerCancel={() => {
				if (startRef.current?.dragging && startRef.current.inTopbar) aoBridge.window.dragEnd();
				startRef.current = null;
			}}
			onPointerDown={(event) => {
				if (event.button !== 0 || document.querySelector('[role="menu"][data-state="open"]')) {
					startRef.current = null;
					return;
				}
				const topbar = document.querySelector<HTMLElement>('[data-testid="session-topbar-host"], [data-slot="inspector-container"] .session-inspector__topbar');
				const topbarBottom = topbar?.getBoundingClientRect().bottom || 48;
				startRef.current = { dragging: false, id: event.pointerId, inTopbar: event.clientY <= topbarBottom, x: event.clientX, y: event.clientY };
				try {
					event.currentTarget.setPointerCapture?.(event.pointerId);
				} catch {
					// Synthetic events in tests have no active pointer to capture.
				}
			}}
			onPointerMove={(event) => {
				const start = startRef.current;
				if (!start || start.id !== event.pointerId) return;
				if (!start.dragging) {
					if (Math.hypot(event.clientX - start.x, event.clientY - start.y) <= BACKDROP_DRAG_THRESHOLD_PX) return;
					start.dragging = true;
					if (start.inTopbar) {
						aoBridge.window.dragStart();
						aoBridge.window.dragMove();
					}
					return;
				}
				if (start.inTopbar) aoBridge.window.dragMove();
			}}
			onPointerUp={(event) => {
				const start = startRef.current;
				startRef.current = null;
				try {
					event.currentTarget.releasePointerCapture?.(event.pointerId);
				} catch {
					// Ignore if capture was not acquired.
				}
				if (!start || start.id !== event.pointerId) return;
				if (start.dragging) {
					if (start.inTopbar) aoBridge.window.dragEnd();
					return;
				}
				if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > BACKDROP_DRAG_THRESHOLD_PX) return;
				onDismiss();
			}}
		/>
	);
}

function ArtifactViewerFrame({
	children,
	fullscreen,
	label,
	onEngagedChange,
	onExitFullscreen,
	onKeyDown,
}: {
	children: ReactNode;
	fullscreen: boolean;
	label: string;
	onEngagedChange?: (engaged: boolean) => void;
	onExitFullscreen: () => void;
	onKeyDown?: (event: KeyboardEvent) => void;
}) {
	const [frame] = useState(() => {
		const element = document.createElement("div");
		element.tabIndex = -1;
		element.className = VIEWER_FRAME_CLASS;
		return element;
	});
	const slotRef = useRef<HTMLDivElement>(null);
	const modalSlotRef = useRef<HTMLDivElement | null>(null);
	const switchedRef = useRef(false);
	const setModalSlot = useCallback((node: HTMLDivElement | null) => {
		modalSlotRef.current = node;
		if (node) {
			moveElement(node, frame);
			commitArtifactFramesInside(frame);
		} else if (slotRef.current) {
			moveElement(slotRef.current, frame);
			commitArtifactFramesInside(frame);
		}
	}, [frame]);
	useLayoutEffect(() => () => {
		parkArtifactFramesInside(frame);
		frame.remove();
	}, [frame]);
	useEffect(() => {
		if (!onKeyDown) return;
		frame.addEventListener("keydown", onKeyDown);
		return () => frame.removeEventListener("keydown", onKeyDown);
	}, [frame, onKeyDown]);
	useEffect(() => {
		if (!onEngagedChange) return;
		let hovered = false;
		try {
			hovered = frame.matches(":hover");
		} catch {
			// A DOM without :hover support starts unhovered.
		}
		let reported: boolean | undefined;
		const update = () => {
			const engaged = hovered || frame.contains(document.activeElement);
			if (engaged === reported) return;
			reported = engaged;
			onEngagedChange(engaged);
		};
		const enter = () => { hovered = true; update(); };
		const leave = () => { hovered = false; update(); };
		const later = () => window.setTimeout(update, 0);
		frame.addEventListener("pointerenter", enter);
		frame.addEventListener("pointerleave", leave);
		frame.addEventListener("focusin", update);
		frame.addEventListener("focusout", later);
		window.addEventListener("blur", later);
		update();
		return () => {
			frame.removeEventListener("pointerenter", enter);
			frame.removeEventListener("pointerleave", leave);
			frame.removeEventListener("focusin", update);
			frame.removeEventListener("focusout", later);
			window.removeEventListener("blur", later);
			onEngagedChange(false);
		};
	}, [frame, onEngagedChange]);
	useLayoutEffect(() => {
		if (fullscreen) {
			if (modalSlotRef.current) {
				moveElement(modalSlotRef.current, frame);
				commitArtifactFramesInside(frame);
			}
		} else if (slotRef.current) {
			moveElement(slotRef.current, frame);
			commitArtifactFramesInside(frame);
		}
		if (switchedRef.current || fullscreen) frame.focus({ preventScroll: true });
		switchedRef.current = true;
	}, [frame, fullscreen]);
	useArtifactFrameEscape(fullscreen, () => frame, onExitFullscreen);
	return (
		<>
			<div className="h-full min-h-0" ref={slotRef} role="tabpanel">
				{createPortal(children, frame)}
			</div>
			<Dialog modal={false} open={fullscreen} onOpenChange={(open) => { if (!open) onExitFullscreen(); }}>
				{fullscreen ? (
					<DialogContent
						aria-describedby={undefined}
						aria-modal="true"
						onCloseAutoFocus={(event) => {
							event.preventDefault();
							frame.focus({ preventScroll: true });
						}}
						onEscapeKeyDown={(event) => {
							if (event.target instanceof Element && event.target.closest(MODAL_ESCAPE_OWNERS)) event.preventDefault();
						}}
						onFocusOutside={(event) => {
							event.preventDefault();
							if (!isArtifactModalPortalTarget(event.target)) {
								frame.focus({ preventScroll: true });
							}
						}}
						onInteractOutside={(event) => {
							if (isArtifactModalPortalTarget(event.target)) event.preventDefault();
						}}
						onOpenAutoFocus={(event) => {
							event.preventDefault();
							frame.focus({ preventScroll: true });
						}}
						onPointerDownOutside={(event) => {
							if (isArtifactModalPortalTarget(event.target)) event.preventDefault();
						}}
						overlay={<ArtifactModalOverlay onDismiss={onExitFullscreen} />}
						showCloseButton={false}
						size="artifact"
					>
						<DialogTitle className="sr-only">{label}</DialogTitle>
						<div className="flex min-h-0 flex-1 flex-col" ref={setModalSlot} />
					</DialogContent>
				) : null}
			</Dialog>
		</>
	);
}

/**
 * The open artifact's content: the live file, or a saved version in its place
 * while a saved version is being previewed. The live file stays mounted underneath, so
 * an edit in progress survives a look at an earlier version.
 */
function ArtifactViewerBody({
	active,
	artifact,
	artifactRoot,
	cloud = false,
	cloudVersions,
	commentButton = false,
	onAccessRefused,
	feedbackRequestKey,
	initialEditing,
	htmlSource,
	hostId,
	onFeedbackRequestConsumed,
	onPreviewVersion,
	previewVersion,
	readOnly,
	noFeedback = false,
	published = false,
	save,
	sendMessage,
	sessionId,
	toolbarHost,
	onEditingChange,
	menuActions,
	zoomController,
}: {
	/** False while the view is hidden: a video pauses then. */
	active: boolean;
	artifact: SessionArtifact;
	/** A cloud file's access prefix, which relative links resolve against. */
	artifactRoot?: string;
	/** Reads the file through the cloud bridge. */
	cloud?: boolean;
	/** A cloud file's versions, kept by the control plane. */
	cloudVersions?: CloudArtifactVersions;
	/** The header shows the local Comments button, so selecting the file's text comments only in comment mode. */
	commentButton?: boolean;
	/** Saves an edit to the control plane, for a cloud file. */
	save?: ArtifactSave;
	/** Takes a fresh access link for a cloud file whose link was refused. */
	onAccessRefused?: () => void;
	feedbackRequestKey?: number;
	initialEditing?: boolean;
	htmlSource: boolean;
	hostId?: string;
	onFeedbackRequestConsumed?: (key: number) => void;
	onPreviewVersion: (version: number | null) => void;
	previewVersion: number | null;
	readOnly: boolean;
	/** Offers no feedback to the worker, as for an archived session's files. */
	noFeedback?: boolean;
	/** The file has a published link: its comments are the published ones, so the local comments are off. */
	published?: boolean;
	/** Sends feedback to a cloud session's worker. */
	sendMessage?: (message: string) => Promise<void>;
	sessionId: string;
	toolbarHost: HTMLElement | null;
	onEditingChange?: (editing: boolean) => void;
	/** The view's zoom, applied by whichever of the file or its page is showing. */
	zoomController: ArtifactZoomController;
	/** The header's file menu, which the shown file view fills with its actions. */
	menuActions: ArtifactMenuActions;
}) {
	const restore = useRestoreArtifactVersion({ cloud: cloudVersions, hostId, path: artifact.path, rawUrl: artifact.rawUrl, sessionId });
	const previewing = previewVersion !== null;
	const media = fileMediaKind(artifact.path);
	// Another host's page has no inline origin here; it is framed from its proxy's artifact origin, sandboxed.
	const remotePage = artifact.kind === "html" && hostId && hostId !== LOCAL_HOST ? artifact.rawUrl : undefined;
	const page = remotePage ?? (artifact.kind === "html" && artifact.inlineUrl && isInlineArtifactUrl(artifact.inlineUrl) ? artifact.inlineUrl : undefined);
	const showingPage = Boolean(page) && !htmlSource && !previewing;
	// An error from one version's restore does not belong to the next one looked at.
	const resetRestore = restore.reset;
	useEffect(() => resetRestore(), [previewVersion, resetRestore]);
	const artifactOrigin = useMemo(() => {
		try {
			return artifact.rawUrl ? new URL(artifact.rawUrl).origin : undefined;
		} catch {
			return undefined;
		}
	}, [artifact.rawUrl]);
	return (
		<div className="flex h-full min-h-0">
			<div className="relative min-h-0 min-w-0 flex-1">
				{/* A hidden video or audio file would go on playing under the version shown. */}
				{previewing && media ? null : <div className={cn("h-full", (previewing || showingPage) && "hidden")}>
					<ArtifactZoomContext.Provider value={previewing || showingPage ? null : zoomController}>
					<ArtifactFileView
						active={active}
						artifactName={artifact.name}
						initialEditing={initialEditing}
						artifactRoot={artifactRoot}
						cloud={cloud}
						onAccessRefused={onAccessRefused}
						feedbackRequestKey={showingPage ? undefined : feedbackRequestKey}
						hostId={hostId}
						onFeedbackRequestConsumed={onFeedbackRequestConsumed}
						path={artifact.path}
						rawUrl={artifact.rawUrl}
						readOnly={readOnly}
						noFeedback={noFeedback}
						published={published}
						commentsElsewhere={showingPage}
						commentButton={commentButton && !previewing && !htmlSource}
						save={save}
						sendMessage={sendMessage}
						sessionId={sessionId}
						toolbarHost={previewing || showingPage ? null : toolbarHost}
						menuActions={previewing || showingPage ? undefined : menuActions}
						onEditingChange={onEditingChange}
					/>
					</ArtifactZoomContext.Provider>
				</div>}
				{showingPage && page && noFeedback ? (
					<ArtifactZoomContext.Provider value={zoomController}>
						{remotePage ? (
							<HostArtifactPageFrame cacheGroup={`host:${hostId}:${sessionId}:${artifact.path}`} cacheKey={`host:${hostId}:${sessionId}:${artifact.path}:${artifact.updatedAt}`} hostId={hostId} key={`${page}:${artifact.updatedAt}`} path={artifact.path} sessionId={sessionId} title={artifact.name} url={page} />
						) : (
							<ArtifactPageFrame key={`${page}:${artifact.updatedAt}`} owner={{ sessionId, path: artifact.path }} revision={artifact.updatedAt} src={page} title={artifact.name} />
						)}
					</ArtifactZoomContext.Provider>
				) : showingPage && page ? (
					<ArtifactZoomContext.Provider value={zoomController}>
						<ArtifactPageFeedback
							active={active}
							feedbackRequestKey={feedbackRequestKey}
							hostId={hostId}
							menuActions={menuActions}
							name={artifact.name}
							onFeedbackRequestConsumed={onFeedbackRequestConsumed}
							path={artifact.path}
							published={published}
							sendMessage={sendMessage}
							sessionId={sessionId}
						>
							{remotePage ? (
								<HostArtifactPageFrame cacheGroup={`host:${hostId}:${sessionId}:${artifact.path}`} cacheKey={`host:${hostId}:${sessionId}:${artifact.path}:${artifact.updatedAt}`} hostId={hostId} key={`${page}:${artifact.updatedAt}`} path={artifact.path} sessionId={sessionId} title={artifact.name} url={page} />
							) : (
								<ArtifactPageFrame key={`${page}:${artifact.updatedAt}`} owner={{ sessionId, path: artifact.path }} revision={artifact.updatedAt} src={page} title={artifact.name} />
							)}
						</ArtifactPageFeedback>
					</ArtifactZoomContext.Provider>
				) : null}
				{previewing ? (
					<ArtifactVersionPreview
						active={active}
						artifactOrigin={artifactOrigin}
						cloud={cloudVersions}
						hostId={hostId}
						onBack={() => onPreviewVersion(null)}
						onRestore={readOnly ? undefined : () => {
							if (previewVersion !== null) restore.mutate({ version: previewVersion }, { onSuccess: () => onPreviewVersion(null) });
						}}
						path={artifact.path}
						rawUrl={artifact.rawUrl}
						restoreError={restore.isError ? restore.error.message : undefined}
						restoring={restore.isPending}
						sessionId={sessionId}
						version={previewVersion}
					/>
				) : null}
			</div>
		</div>
	);
}

/**
 * A rendered page with whole-file feedback for its worker, for an HTML
 * artifact shown as its page. The framed page is in another origin, so
 * feedback is on the file, not a selection in it.
 */
function ArtifactPageFeedback({
	active = true,
	children,
	feedbackRequestKey,
	hostId,
	menuActions,
	name,
	onFeedbackRequestConsumed,
	path,
	published = false,
	noFeedback = false,
	sendMessage,
	sessionId,
}: {
	/** False while the view is hidden: it then holds no chat focus, so the chat sends none of its comments. */
	active?: boolean;
	children: ReactNode;
	feedbackRequestKey?: number;
	hostId?: string;
	/** The header's file menu, which takes the feedback action. */
	menuActions: ArtifactMenuActions;
	name: string;
	onFeedbackRequestConsumed?: (key: number) => void;
	path: string;
	/** The page has a published link: its comments are the published ones, and feedback here goes straight to the agent. */
	published?: boolean;
	/** Offers no feedback to the worker, as for an archived session's files. */
	noFeedback?: boolean;
	/** Sends feedback to the worker; without it feedback goes through the daemon. */
	sendMessage?: (message: string) => Promise<void>;
	sessionId: string;
}) {
	const { t } = useTranslation();
	const boxes = useFileAnnotation(sessionId, { hostId, source: name, sendMessage });
	// An unpublished page's comments, on its elements or the whole file, wait with the file's others until sent.
	const local = !published && !noFeedback;
	const queue = useArtifactCommentQueue({ focused: active && local, hostId, name, path, sendMessage, sessionId });
	const annotation = useQueuedArtifactAnnotation(boxes, queue, local);
	const pageRef = useRef<HTMLDivElement>(null);
	// Comment mode ends with the page.
	const queueKey = queue.key;
	useEffect(() => () => {
		if (useArtifactCommentsStore.getState().pickingFor === queueKey) useArtifactCommentsStore.getState().setPicking(null);
	}, [queueKey]);
	const begin = annotation.begin;
	useEffect(() => {
		if (feedbackRequestKey === undefined) return;
		if (!noFeedback) begin({ path, side: "file", surface: "focused" });
		onFeedbackRequestConsumed?.(feedbackRequestKey);
	}, [feedbackRequestKey, onFeedbackRequestConsumed, path]);
	const feedbackLabel = t("files.addFeedback");
	useLayoutEffect(() => {
		if (noFeedback) return;
		menuActions.current = [{ id: "feedback", label: feedbackLabel, icon: <MessageSquarePlus aria-hidden="true" />, onSelect: () => begin({ path, side: "file", surface: "focused" }) }];
		return () => { menuActions.current = []; };
	}, [begin, feedbackLabel, menuActions, noFeedback, path]);
	const target = annotation.targets.find((item) => item.surface !== "review" && item.path === path && item.side === "file" && item.line == null && item.quote == null && item.element == null);
	return (
		<div className="relative flex h-full min-h-0 flex-col">
			{target && !noFeedback ? <div data-artifact-comment-ui=""><FileAnnotationComposer annotation={annotation} target={target} /></div> : null}
			<div className="relative min-h-0 flex-1 overflow-hidden" ref={pageRef}>{children}</div>
			{local ? <LocalArtifactPageComments annotation={annotation} path={path} queue={queue} wrapperRef={pageRef} /> : null}
			{local ? <LocalArtifactCommentsBar queue={queue} /> : null}
		</div>
	);
}

/**
 * A remote host's HTML artifact, framed from its loopback proxy's artifact origin in an opaque
 * sandbox, as a Cloud page is. The frame zooms itself, from the viewer's buttons and shortcuts.
 */
function HostArtifactPageFrame({ cacheGroup, cacheKey, hostId, path, sessionId, title, url }: { cacheGroup: string; cacheKey: string; hostId?: string; path: string; sessionId: string; title: string; url: string }) {
	const { zoom } = useArtifactZoomTarget();
	return <CloudArtifactFrame cacheGroup={cacheGroup} cacheKey={cacheKey} owner={{ sessionId, path, hostId }} source="host" title={title} url={url} zoom={zoom} />;
}

/** A cloud session's HTML artifact, framed from the control plane. */
function CloudHtmlArtifactView({
	active,
	artifact,
	feedbackRequestKey,
	menuActions,
	onAccessRefused,
	onFeedbackRequestConsumed,
	onNavigate,
	published = false,
	noFeedback = false,
	sendMessage,
	sessionId,
	url,
}: {
	/** False while the view is hidden. */
	active: boolean;
	artifact: SessionArtifact;
	feedbackRequestKey?: number;
	/** The header's file menu, which takes the feedback action. */
	menuActions: ArtifactMenuActions;
	onAccessRefused: () => void;
	onFeedbackRequestConsumed?: (key: number) => void;
	/** Called with the path of another file the page opened. */
	onNavigate: (path: string) => void;
	/** The page has a published link, so its comments are the published ones. */
	published?: boolean;
	/** Offers no feedback to the worker, as for an archived session's files. */
	noFeedback?: boolean;
	sendMessage: (message: string) => Promise<void>;
	sessionId: string;
	url: string;
}) {
	// The page is in the control plane's opaque origin, so the frame itself
	// zooms: from the viewer's buttons and shortcuts, not a pinch inside it.
	const { zoom } = useArtifactZoomTarget();
	return (
		<ArtifactPageFeedback
			active={active}
			feedbackRequestKey={feedbackRequestKey}
			menuActions={menuActions}
			noFeedback={noFeedback}
			name={artifact.name}
			onFeedbackRequestConsumed={onFeedbackRequestConsumed}
			path={artifact.path}
			published={published}
			sendMessage={sendMessage}
			sessionId={sessionId}
		>
			<CloudArtifactFrame cacheGroup={`cloud:${sessionId}:${artifact.path}`} cacheKey={`cloud:${sessionId}:${artifact.path}:${artifact.updatedAt}`} onAccessRefused={onAccessRefused} onNavigate={onNavigate} owner={{ sessionId, path: artifact.path, cloud: true }} title={artifact.name} url={url} zoom={zoom} />
		</ArtifactPageFeedback>
	);
}

/**
 * The inspector's Artifacts view (its own inspector tab): every file in
 * the session's artifact directory. Files open in place of the gallery,
 * with isolated inline HTML previews and an optional full-screen view.
 */
export function SessionArtifactsView({
	active = true,
	hostId,
	onRequestConsumed,
	request,
	session,
}: {
	/** False while the inspector is closed or on another tab: a video pauses then. */
	active?: boolean;
	hostId?: string;
	onRequestConsumed?: (key: number) => void;
	request?: ArtifactOpenRequest | null;
	session: WorkspaceSession;
}) {
	const { t } = useTranslation();
	const openInBrowser = useContext(AppBrowserLinkContext);
	const cloud = Boolean(session.cloud);
	const remote = !cloud && Boolean(hostId && hostId !== LOCAL_HOST);
	const cloudAccess = useCloudArtifactAccess(session, cloud && (session.artifactFiles?.length ?? 0) > 0);
	const cloudRoot = cloudAccess.data;
	// A cloud file's URL comes from the session's short-lived access prefix.
	const artifacts = useMemo(
		() =>
			sortedArtifacts(session.artifactFiles ?? []).map((artifact) =>
				cloud && cloudRoot ? { ...artifact, rawUrl: cloudArtifactFileUrl(cloudRoot, artifact.path, artifact.updatedAt) } : artifact,
			),
		[cloud, cloudRoot, session.artifactFiles],
	);
	// The grid lists deliverables only. `artifacts` stays whole, so a link to any
	// other file of the session still opens below.
	const listedArtifacts = useMemo(() => deliverableArtifacts(artifacts), [artifacts]);
	const livePreviewPaths = useMemo(() => new Set(
		listedArtifacts.filter((artifact) =>
			(artifact.kind === "html" && (cloud || (artifact.rawUrl && (artifact.inlineUrl || remote))))
			|| (/\.pdf$/i.test(artifact.path) && (cloud || artifact.rawUrl))
			|| (!cloud && fileMediaKind(artifact.path) === "video" && Boolean(artifact.rawUrl)),
		).slice(0, 4).map((artifact) => artifact.path),
	), [listedArtifacts, cloud, remote]);
	const uiKey = sessionUiKey(session.id, hostId);
	// The view is keyed per session and mounts again with each return to the
	// tab or the session, so it starts as it was left, from the first frame.
	const [initial] = useState(() => initialArtifactsView(
		useUiStore.getState().inspectorSessions[uiKey]?.artifactsView,
		request,
		session.artifactFiles,
		Boolean(session.artifactFilesPending),
	));
	const [selectedPath, setSelectedPath] = useState<string | null>(initial.path);
	// A file a request opened before the session listed it, until the list has
	// it. Only that file gets the not-listed-yet note: one that leaves the list
	// later (deleted here or by the agent) is gone, not on its way.
	const [awaitedPath, setAwaitedPath] = useState<string | null>(initial.awaited ? initial.path : null);
	const [editingPath, setEditingPath] = useState<string | null>(null);
	// Share hides while the open file is being edited.
	const [editingFile, setEditingFile] = useState(false);
	const [htmlSourcePath, setHtmlSourcePath] = useState<string | null>(initial.htmlSource ? initial.path : null);
	const [toolbarHost, setToolbarHost] = useState<HTMLElement | null>(null);
	const [fullscreen, setFullscreen] = useState(false);
	const [previewVersion, setPreviewVersion] = useState<number | null>(initial.previewVersion);
	// Comments show the published page in place of the local file, and close with the file.
	const [commentsOpen, setCommentsOpen] = useState(false);
	// The published link whose page has appeared: until then the local file
	// stays in view while the page loads, unseen, over it.
	const [commentsShownFor, setCommentsShownFor] = useState<string | null>(null);
	const [publishedOutdated, setPublishedOutdated] = useState(false);
	const shareAvailable = useShareAvailable();
	const [zoomController] = useState(() => new ArtifactZoomController(initial.zoom));
	const [scrollMemory] = useState(() => new ArtifactScrollMemory(initial.scroll));
	// The open request this view last acted on; a return to the view does not act on it again.
	const handledRequestKey = useRef(initial.requestKey);
	// The shown file view's actions, which its name menu lists.
	const fileMenuActions = useRef<ArtifactMenuAction[]>([]);
	const [content, setContent] = useState<HTMLDivElement | null>(null);
	const [listPanel, setListPanel] = useState<HTMLDivElement | null>(null);
	// Who each published card's link opens for, so it is marked as on the Artifacts page.
	const shareAccess = useReconciledShareLinks();
	// A remote host's daemon lists no links: this computer's records mark its files.
	const hostShareLinks = useHostShareLinks();
	const { client: cloudClient } = useCloudCp(cloud);
	// Only the person who started a cloud session shares its files.
	const cloudUserId = useCloudMeUserId(cloud);
	const cloudOwner = Boolean(cloudUserId) && session.cloud?.createdByUserId === cloudUserId;
	const cloudOrgId = session.cloud?.orgId;
	// Another member's cloud session files open view only: no edit, restore,
	// delete or copy of them (the control plane refuses the changes too).
	const owner = canChangeSessionArtifacts(session.cloud, cloudUserId);
	// An archived session's files are view only too: they can still be
	// previewed, shared, downloaded or deleted, but not edited, restored to an
	// older version, or sent to a worker that is no longer running.
	const archived = isArchivedSession(session);
	const queryClient = useQueryClient();
	// A cloud session's artifacts are edited and versioned in the control plane,
	// which hands a save to the session's worker.
	const cloudVersions = useMemo<CloudArtifactVersions | undefined>(
		() => (cloudOrgId ? { client: cloudClient, orgId: cloudOrgId } : undefined),
		[cloudClient, cloudOrgId],
	);
	const saveCloudArtifact = useCallback<ArtifactSave>(async ({ content, expectedFileFingerprint, path }) => {
		if (!cloudOrgId) throw new Error(t("files.saveError"));
		const { artifact } = await cloudClient.saveSessionArtifact(cloudOrgId, session.id, { path, content, expectedSha256: expectedFileFingerprint })
			.catch((error: unknown) => { throw artifactChangeError(error, t("artifacts.viewOnly")); });
		// The file's link changes with it, so the list's refresh reads it again.
		await queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
		return { fileFingerprint: artifact.sha256, size: artifact.size };
	}, [cloudClient, cloudOrgId, queryClient, session.id, t]);
	// A cloud session's worker gets feedback from the control plane, not the daemon.
	const sendCloudFeedback = useCallback(async (message: string) => {
		if (!cloudOrgId) throw new Error(t("files.feedbackError"));
		await cloudClient.sendSessionMessage(cloudOrgId, session.id, { text: message });
	}, [cloudClient, cloudOrgId, session.id, t]);

	// History and comments are per file: opening another one starts on its live
	// content, comments closed. The
	// view never changes session (it is keyed per session), so these reset only
	// when the reader moves on, never as it mounts with the view it was left at.
	const shownFile = useRef(selectedPath);
	useEffect(() => {
		if (shownFile.current === selectedPath) return;
		shownFile.current = selectedPath;
		setPreviewVersion(null);
		setCommentsOpen(false);
		setCommentsShownFor(null);
		setPublishedOutdated(false);
	}, [selectedPath]);
	// Every file, and each look at its page, source or a version, opens at fit and at its top.
	const shownView = useRef(`${selectedPath}\n${htmlSourcePath}\n${previewVersion}`);
	useEffect(() => {
		const view = `${selectedPath}\n${htmlSourcePath}\n${previewVersion}`;
		if (shownView.current === view) return;
		shownView.current = view;
		zoomController.reset();
		scrollMemory.clear();
	}, [htmlSourcePath, previewVersion, scrollMemory, selectedPath, zoomController]);
	// Remembered as the view goes, for the next time it is shown. A layout
	// effect's cleanup runs before the file views' own effects let go of the
	// zoom, so it still reads the zoom they were showing.
	const leftAs = useRef({ selectedPath, awaitedPath, htmlSourcePath, previewVersion });
	useLayoutEffect(() => {
		leftAs.current = { selectedPath, awaitedPath, htmlSourcePath, previewVersion };
	});
	useLayoutEffect(() => () => {
		const { selectedPath: path, awaitedPath: awaited, htmlSourcePath: source, previewVersion: version } = leftAs.current;
		const zoom = zoomController.getZoom();
		const scroll = scrollMemory.current();
		useUiStore.getState().setArtifactsView(uiKey, {
			path,
			...(path !== null && awaited === path ? { awaited: true } : {}),
			...(path !== null && source === path ? { htmlSource: true } : {}),
			...(path !== null && version !== null ? { previewVersion: version } : {}),
			...(path !== null && zoom !== 1 ? { zoom } : {}),
			...(scroll ? { scroll } : {}),
			...(handledRequestKey.current !== undefined ? { requestKey: handledRequestKey.current } : {}),
		});
	}, [scrollMemory, uiKey, zoomController]);
	const onViewerKeyDown = useCallback((event: KeyboardEvent) => {
		const action = zoomShortcut(event, isMacPlatform());
		if (!action || event.defaultPrevented || !zoomController.hasTarget()) return;
		// Ahead of the app menu's own zoom, which would scale the whole window.
		// In the desktop app main claims the chord first while the viewer is
		// engaged (below); this covers the same keys anywhere else.
		event.preventDefault();
		applyZoomShortcut(zoomController, action);
	}, [zoomController]);
	// While a viewer that can zoom is under the pointer or holds focus (also
	// inside a framed page, whose keys never reach this view), main claims
	// Cmd+=/-/0 ahead of the app menu and sends them here.
	const viewerEngaged = useRef(false);
	const reportEngaged = useCallback(() => {
		aoBridge.artifactZoom.setEngaged(viewerEngaged.current && zoomController.hasTarget());
	}, [zoomController]);
	const onViewerEngagedChange = useCallback((engaged: boolean) => {
		viewerEngaged.current = engaged;
		reportEngaged();
	}, [reportEngaged]);
	useEffect(() => {
		const unsubscribe = zoomController.subscribe(reportEngaged);
		const stopShortcuts = aoBridge.artifactZoom.onShortcut((action) => {
			if (zoomController.hasTarget()) applyZoomShortcut(zoomController, action);
		});
		return () => {
			unsubscribe();
			stopShortcuts();
			aoBridge.artifactZoom.setEngaged(false);
		};
	}, [reportEngaged, zoomController]);
	const exitFullscreen = useMemo(() => () => setFullscreen(false), []);
	// View in chat, from the sent-comments notice, needs the chat beside the viewer.
	useEffect(() => {
		if (!fullscreen) return;
		window.addEventListener(ARTIFACT_VIEW_IN_CHAT_EVENT, exitFullscreen);
		return () => window.removeEventListener(ARTIFACT_VIEW_IN_CHAT_EVENT, exitFullscreen);
	}, [exitFullscreen, fullscreen]);
	// A file left open whose session's list was still loading on return, until the list settles.
	const untilListed = useRef(Boolean(initial.untilListed));
	useEffect(() => {
		if (!request || request.key === handledRequestKey.current) return;
		handledRequestKey.current = request.key;
		// The requested file replaces one left open, so a list that settles in
		// the same render does not let go of the request in its place.
		untilListed.current = false;
		setEditingPath(null);
		setHtmlSourcePath(null);
		setSelectedPath(request.path);
		setAwaitedPath(request.path);
	}, [request]);

	// A file renamed while it is open, or opened by a link from before its
	// rename, is found by the path it had.
	const listed = selectedPath === null ? undefined : artifactAtPath(artifacts, selectedPath);
	// The awaited file is listed once the lookup finds it, under its own path
	// or, renamed since the link was written, under a new one.
	if (awaitedPath !== null && listed) setAwaitedPath(null);
	useEffect(() => {
		if (listed && listed.path !== selectedPath) setSelectedPath(listed.path);
	}, [listed, selectedPath]);
	// A Source view brought back before the list had its file is checked
	// once the file is listed, as initialArtifactsView checks one listed at
	// mount: a page whose source is too large to read comes back as its page.
	// Only the restored choice is dropped; any made since is kept.
	const restoredSourceUnchecked = useRef(initial.htmlSource);
	useEffect(() => {
		if (!restoredSourceUnchecked.current || !listed) return;
		restoredSourceUnchecked.current = false;
		if (htmlSourceTooLarge(listed)) setHtmlSourcePath((current) => (current === initial.path ? null : current));
	}, [initial.path, listed]);
	// A file left open whose session's list was still loading on return: once
	// the list is in without it, it was deleted meanwhile, and the list stays,
	// even if a file by that name comes back later.
	const listPending = Boolean(session.artifactFilesPending);
	useEffect(() => {
		if (!untilListed.current || (!listed && listPending)) return;
		untilListed.current = false;
		if (!listed && selectedPath !== null && selectedPath !== awaitedPath) setSelectedPath(null);
	}, [awaitedPath, listPending, listed, selectedPath]);
	// An open cloud file keeps the URL it opened with while the access prefix
	// is refreshed, so the refresh does not reload it.
	const pinned = usePinnedArtifactUrl(cloud ? cloudRoot : undefined, cloud ? listed?.path : undefined, listed?.updatedAt);
	const selected = listed && cloud ? { ...listed, rawUrl: pinned.url } : listed;
	const artifactRow = (artifact: SessionArtifact): ArtifactRow => {
		const hostLink = hostId ? findHostShareLink(hostShareLinks, hostId, session.id, artifact) : undefined;
		const shareUrl = artifact.shareUrl ?? hostLink?.url;
		const access = shareUrl ? shareAccess.get(shareUrl) ?? hostLink?.access : undefined;
		return {
			...artifact,
			sessionId: session.id,
			sessionTitle: session.title ?? "",
			cloud: session.cloud,
			hostId,
			...(shareUrl ? { shareUrl } : {}),
			...(access ? { shareAccess: access } : {}),
		};
	};
	const openArtifact = (artifact: Pick<SessionArtifact, "path">) => {
		setEditingPath(null);
		setHtmlSourcePath(null);
		setSelectedPath(artifact.path);
	};
	// Each file shown counts as an open, for the composer's and palette's Recently opened.
	useEffect(() => {
		if (selectedPath) recordArtifactOpened(artifactKey({ sessionId: session.id, path: selectedPath, hostId: hostId && hostId !== LOCAL_HOST ? hostId : undefined }));
	}, [selectedPath, session.id, hostId]);
	// Follow a requested file before it appears in the list too: the stream's
	// ready event rereads files written before the view opened, and later file
	// changes refresh the list so the pending path can resolve.
	useArtifactFileChanges(session, Boolean(selected || (awaitedPath !== null && selectedPath === awaitedPath)) && !hostId);
	// Versions are read back as text or, from a daemon that can, by the media
	// viewers, so a cloud media file and any other binary file, such as an
	// archive, get no History. This shares the viewer's cached read of the file, which for a
	// cloud file also shows when its access link was refused.
	const selectedFile = useQuery({
		...sessionArtifactFileQueryOptions(session.id, selected?.path ?? "", selected?.rawUrl, t("files.error.loadArtifact"), cloud),
		// A cloud page is framed, not read, until its source is shown.
		enabled: Boolean(selected) && (!cloud || (Boolean(selected?.rawUrl) && (selected?.kind !== "html" || htmlSourcePath === selected?.path))),
	});
	const hostServesMediaVersions = useHostServesMediaVersions({
		enabled: Boolean(hostId && !cloud && selected && fileMediaKind(selected.path)),
		hostId,
		path: selected?.path ?? "",
		sessionId: session.id,
	});
	const refetchAccess = cloudAccess.refetch;
	const repin = pinned.repin;
	const accessRefused = useCallback(() => {
		void refetchAccess();
		repin();
	}, [refetchAccess, repin]);
	// A page that opens another file of its session selects it, so the header
	// names the file shown.
	const followFrame = useCallback((path: string) => {
		const artifact = artifactAtPath(session.artifactFiles, path);
		if (artifact) setSelectedPath(artifact.path);
	}, [session.artifactFiles]);
	const readRefused = selectedFile.error instanceof CloudArtifactAccessError;
	useEffect(() => {
		if (readRefused) accessRefused();
	}, [readRefused, accessRefused]);
	useEffect(() => {
		if (!selected) setFullscreen(false);
	}, [selected]);
	// A trackpad pinch arrives as a wheel event with ctrlKey: it zooms the
	// artifact, never the app. A page's own pinch comes through its frame.
	useEffect(() => {
		if (!content) return;
		const onWheel = (event: WheelEvent) => {
			if (!event.ctrlKey) return;
			event.preventDefault();
			if (zoomController.hasTarget()) zoomController.zoomBy(wheelZoomFactor(event), { clientX: event.clientX, clientY: event.clientY });
		};
		content.addEventListener("wheel", onWheel, { passive: false });
		return () => content.removeEventListener("wheel", onWheel);
	}, [content, zoomController]);
	const hasHtmlPreview = Boolean(selected && selected.kind === "html" && (cloud || (remote ? Boolean(selected.rawUrl) : selected.inlineUrl && isInlineArtifactUrl(selected.inlineUrl))));
	const showingHtmlSource = selected !== undefined && htmlSourcePath === selected.path;
	// A page scrolls inside its frame, which reports and restores its own
	// scroll; the file view, a PDF and the list scroll here. A saved version is
	// a passing look and opens at its top.
	const showingPage = hasHtmlPreview && !showingHtmlSource && previewVersion === null;
	useArtifactScrollRestore(content, scrollMemory, Boolean(selected) && !showingPage && previewVersion === null);
	useArtifactScrollRestore(listPanel, scrollMemory, selectedPath === null);
	// Only the cards in view and near it are built; the list itself scrolls.
	const grid = useVirtualGridRows(listedArtifacts.length);
	if (selected) {
		const browserUrl = openInBrowser && !cloud && previewVersion === null ? selected.previewUrl : undefined;
		// Comments: a published Markdown or HTML file, for whoever sees its Publish button (its owner).
		const shareOwner = !editingFile && !session.cloud?.shared && (!session.cloud || cloudOwner);
		const publishedUrl = cloud || !hostId ? selected.shareUrl : findHostShareLink(hostShareLinks, hostId, session.id, selected)?.url;
		const commentsKind = artifactCommentsKind(selected.path);
		const commentsSlug = shareOwner && shareAvailable && commentsKind && publishedUrl ? sharedArtifactLinkId(publishedUrl) : null;
		const showingComments = commentsOpen && commentsSlug !== null && commentsKind !== null && previewVersion === null && !showingHtmlSource;
		const commentsCover = showingComments && commentsShownFor === commentsSlug;
		// Not published: the button that turns comment mode on, which selecting the file's text then needs.
		const localCommentButton = !commentsSlug && commentsKind !== null && !archived && !editingFile && previewVersion === null && !showingHtmlSource;
		return (
			<ArtifactViewerFrame fullscreen={fullscreen} label={selected.name} onEngagedChange={onViewerEngagedChange} onExitFullscreen={exitFullscreen} onKeyDown={onViewerKeyDown}>
				{/* One header row: back, the file's name menu (its view and file actions), an edit's Save, Share, and full screen. */}
				<div className="flex min-h-9 shrink-0 items-center gap-1 border-b border-border bg-background px-1">
					{fullscreen ? null : (
						<Button
							aria-label={t("artifacts.back")}
							onClick={() => setSelectedPath(null)}
							size="icon-sm"
							type="button"
							variant="ghost"
						>
							<ChevronLeft aria-hidden="true" className="size-icon-sm" />
						</Button>
					)}
					<ArtifactActionsMenu artifact={selected} viewingHistoricalVersion={previewVersion !== null} downloadUrl={listed?.rawUrl} className="w-fit min-w-0 max-w-full shrink justify-start" hostId={hostId} key={selected.path} session={session}>
						<ArtifactViewMenuItems
							fileActions={fileMenuActions}
							history={(fileMediaKind(selected.path) ? session.cloud || (hostId && !hostServesMediaVersions) : selectedFile.data?.binary) ? null : (
								<ArtifactHistoryMenu cloud={cloudVersions} fallbackHarness={session.provider} hostId={hostId} onSelect={setPreviewVersion} path={selected.path} selectedVersion={previewVersion} sessionId={session.id} />
							)}
							onOpenInAOBrowser={browserUrl ? () => { setFullscreen(false); openInBrowser?.(browserUrl); } : undefined}
							page={hasHtmlPreview && previewVersion === null ? { showingSource: showingHtmlSource, onShowSource: (source) => setHtmlSourcePath(source ? selected.path : null) } : undefined}
						/>
					</ArtifactActionsMenu>
					{/* The name sizes to its text; the rest of the row stays empty. */}
					<div aria-hidden="true" className="min-w-0 flex-1" />
					<div className={cn("flex shrink-0 items-center gap-0.5", fullscreen && "gap-1")}>
						<div className="flex shrink-0 items-center" ref={setToolbarHost} />
						{/* The artifact's public link. Only the person who started a cloud
						    session publishes its files. */}
						{editingFile || session.cloud?.shared ? null : session.cloud ? (!cloudOwner ? null : (
							<ShareArtifactButton
								file={{ source: "cloud", orgId: session.cloud.orgId, sessionId: session.id, path: selected.path, projectId: "", ...(selected.id ? { artifactId: selected.id } : {}), ...(selected.sha256 ? { fingerprint: selected.sha256 } : {}) }}
								name={selected.name}
								published={Boolean(selected.shareUrl)}
								revision={listed?.updatedAt}
								onOutdatedChange={setPublishedOutdated}
							/>
						)) : !hostId ? (
							<ShareArtifactButton
								file={{ sessionId: session.id, path: selected.path, projectId: session.workspaceId, ...(selected.id ? { artifactId: selected.id } : {}) }}
								name={selected.name}
								published={Boolean(selected.shareUrl)}
								revision={listed?.updatedAt}
								onOutdatedChange={setPublishedOutdated}
							/>
						) : (
							// Downloaded from the host through its proxy, then uploaded from here.
							<ShareArtifactButton
								file={{ source: "host", hostId, sessionId: session.id, path: selected.path, projectId: session.workspaceId, ...(selected.id ? { artifactId: selected.id } : {}) }}
								name={selected.name}
								published={Boolean(findHostShareLink(hostShareLinks, hostId, session.id, selected))}
								revision={listed?.updatedAt}
								onOutdatedChange={setPublishedOutdated}
							/>
						)}
						{commentsSlug ? (
							<ArtifactCommentsButton
								onToggle={() => {
									setPreviewVersion(null);
									setHtmlSourcePath(null);
									setCommentsOpen(!showingComments);
									setCommentsShownFor(null);
								}}
								open={showingComments}
								slug={commentsSlug}
							/>
						) : localCommentButton ? (
							// Not published: comments wait here, for this session's agent, until sent.
							<LocalArtifactCommentsButton queueKey={artifactCommentsKey(session.id, selected.path, hostId)} />
						) : null}
						{fullscreen ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<CloseButton
										aria-label={t("common.close")}
										onClick={exitFullscreen}
										size="icon-sm"
									/>
								</TooltipTrigger>
								<TooltipContent side="bottom">{t("common.close")}</TooltipContent>
							</Tooltip>
						) : (
							<Tooltip>
								<TooltipTrigger asChild>
									<Button
										aria-label={t("common.maximize")}
										onClick={() => { if (cloud) pinned.refresh(); setFullscreen(true); }}
										size="icon-sm"
										type="button"
										variant="quiet"
									>
										<Maximize2 aria-hidden="true" className="size-icon-sm" />
									</Button>
								</TooltipTrigger>
								<TooltipContent side="bottom">{t("common.maximize")}</TooltipContent>
							</Tooltip>
						)}
					</div>
				</div>
				<div className="relative min-h-0 flex-1" ref={setContent}>
					{/* Only the body: the floating Find bar then sits below the header's actions. */}
					<ArtifactFindScope identity={`${session.id}:${selected.path}:${previewVersion ?? "live"}:${showingHtmlSource}`} enabled={!cloud && !hostId} className="relative h-full min-h-0 min-w-0">
					{commentsCover ? null : cloud && !selected.rawUrl ? (
						cloudAccess.isError ? (
							<PanelMessage action={<RetryButton onClick={() => void cloudAccess.refetch()} />}>{t("artifacts.accessError")}</PanelMessage>
						) : (
							<PanelMessage>{t("files.loading")}</PanelMessage>
						)
					) : cloud && selected.kind === "html" && !showingHtmlSource && previewVersion === null ? (
						<ArtifactZoomContext.Provider value={zoomController}>
							<CloudHtmlArtifactView
								active={active}
								artifact={selected}
								noFeedback={archived}
								feedbackRequestKey={request?.feedback && request.path === selected.path ? request.key : undefined}
								menuActions={fileMenuActions}
								onAccessRefused={accessRefused}
								onFeedbackRequestConsumed={onRequestConsumed}
								onNavigate={followFrame}
								published={commentsSlug !== null}
								sendMessage={sendCloudFeedback}
								sessionId={session.id}
								url={selected.rawUrl!}
							/>
						</ArtifactZoomContext.Provider>
					) : showingHtmlSource && hasHtmlPreview && previewVersion === null && selectedFile.data?.contentTruncated ? (
						// Too large to read as text, so neither shown nor edited
						// here; its page still renders.
						<PanelMessage
							action={(
								<Button onClick={() => { setEditingPath(null); setHtmlSourcePath(null); }} size="sm" type="button" variant="secondary">
									{t("files.rendered")}
								</Button>
							)}
						>
							{/* The read stops at the cap, so its byte count is not the file's size: the listing's is. */}
							{selected.size ? t("artifacts.sourceTooLarge", { size: formatBytes(selected.size) }) : t("artifacts.sourceTooLargeUnsized")}
						</PanelMessage>
					) : (
						<ArtifactScrollMemoryContext.Provider value={showingPage && !remote ? scrollMemory : null}>
						<ArtifactViewerBody
							active={active}
							artifact={selected}
							htmlSource={showingHtmlSource}
							initialEditing={editingPath === selected.path && Boolean(selectedFile.data?.editable && selectedFile.data?.fileFingerprint) && !selectedFile.data?.binary && !selectedFile.data?.contentTruncated}
							artifactRoot={cloud ? pinned.root : undefined}
							cloud={cloud}
							cloudVersions={cloud ? cloudVersions : undefined}
							commentButton={localCommentButton}
							onAccessRefused={cloud ? accessRefused : undefined}
							feedbackRequestKey={request?.feedback && request.path === selected.path ? request.key : undefined}
							hostId={hostId}
							onFeedbackRequestConsumed={onRequestConsumed}
							onPreviewVersion={setPreviewVersion}
							previewVersion={previewVersion}
							readOnly={!owner || archived}
							noFeedback={archived}
							published={commentsSlug !== null}
							save={cloud && owner && !archived ? saveCloudArtifact : undefined}
							sendMessage={cloud ? sendCloudFeedback : undefined}
							sessionId={session.id}
							toolbarHost={toolbarHost}
							onEditingChange={setEditingFile}
							zoomController={zoomController}
							menuActions={fileMenuActions}
						/>
						</ArtifactScrollMemoryContext.Provider>
					)}
					{showingComments && commentsSlug && commentsKind ? (
						<div className={cn("absolute inset-0 bg-background", !commentsCover && "invisible")} data-artifact-comment-ui="" data-testid="artifact-comments-layer">
							<ArtifactCommentsWorkspace
								kind={commentsKind}
								mediaKey={mediaPlaybackKey(session.id, selected.path, hostId)}
								onClose={() => { setCommentsOpen(false); setCommentsShownFor(null); }}
								onShown={() => setCommentsShownFor(commentsSlug)}
								outdated={publishedOutdated}
								sendTarget={{ session, hostId, path: selected.path, name: selected.name }}
								slug={commentsSlug}
								title={selected.name}
							/>
						</div>
					) : null}
					<ArtifactZoomControls controller={zoomController} />
					</ArtifactFindScope>
				</div>
			</ArtifactViewerFrame>
		);
	}

	return (
		<div className="flex h-full min-h-0 min-w-0 flex-col" ref={setListPanel} role="tabpanel">
			<div className="flex h-8 shrink-0 items-center gap-0.5 pl-3 pr-1 text-sm text-muted-foreground">
				<span className="min-w-0 flex-1 truncate">{t("artifacts.title")}</span>
				{/* The artifact directory is on this machine only for a local session. */}
				{!hostId && !session.cloud && artifacts.length > 0 ? <OpenArtifactsFolderButtons sessionId={session.id} /> : null}
				{session.cloud && owner && artifacts.length > 0 ? <OpenCloudArtifactsFolderButton orgId={session.cloud.orgId} sessionId={session.id} /> : null}
			</div>
			{/* A file opened by its path (a chat link to one the agent just wrote)
			    shows once the session lists it; until then, say so rather than
			    leave the gallery as if nothing was asked. */}
			{selectedPath !== null && selectedPath === awaitedPath ? (
				<PanelMessage action={<Button onClick={() => setSelectedPath(null)} size="sm" type="button" variant="secondary">{t("artifacts.back")}</Button>}>
					{t("artifacts.notListedYet", { name: selectedPath })}
				</PanelMessage>
			) : artifacts.length === 0 ? (
				<PanelMessage>{t("artifacts.sessionEmpty")}</PanelMessage>
			) : (
				<ul ref={grid.listRef} data-artifact-scroll="" className="board-scrollbar grid min-h-0 flex-1 grid-cols-2 content-start gap-3 overflow-y-auto px-3 pb-3 pt-1">
					<GridSpacer height={grid.before} />
					{listedArtifacts.slice(grid.start, grid.end).map((artifact) => {
						const row = artifactRow(artifact);
						return (
							<ArtifactGalleryCard
								key={artifact.path}
								panelVisible={active}
								row={row}
								previewLive={active && livePreviewPaths.has(artifact.path)}
								// Every card here belongs to this session, so only its time shows.
								context=""
								onPreview={() => openArtifact(artifact)}
								// File actions would reach only the one file a bundle's row opens.
								actions={artifact.bundle ? null : <ArtifactActionsMenu
									artifact={artifact}
									hostId={hostId}
									session={session}
									iconOnly
									variant="sidebar"
									onEdit={() => { setEditingPath(artifact.path); setHtmlSourcePath(artifact.path); setSelectedPath(artifact.path); }}
									className="bg-[var(--solid-bg-secondary,var(--color-bg-secondary))] hover:bg-[var(--solid-accent,var(--accent))] dark:hover:bg-[var(--solid-accent,var(--accent))] transition-none duration-0 [@media(hover:hover)]:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 data-[state=open]:opacity-100"
								/>}
							/>
						);
					})}
					<GridSpacer height={grid.after} />
				</ul>
			)}
		</div>
	);
}
