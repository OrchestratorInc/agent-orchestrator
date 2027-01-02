import { nextArtifactRequestKey } from "../lib/artifact-requests";
import { trackOpenArtifact } from "../lib/open-artifact";
import { recordArtifactOpened } from "../lib/opened-artifacts";
import { createContext, Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ChevronLeft, ChevronRight, Code2, Eye, FolderOpen, Maximize2, Minimize2, SquareTerminal, ZoomIn, ZoomOut } from "@/components/app-icons";
import { isInlineArtifactUrl } from "../../shared/agent-page-url";
import type { OpenArtifactsTargetId } from "../../shared/editor-handoff";
import { useOpenSessionArtifacts } from "../hooks/useEditorHandoff";
import { cloudArtifactFileUrl, useCloudArtifactAccess, usePinnedArtifactUrl } from "../hooks/useCloudArtifacts";
import { useHostServesMediaVersions, useRestoreArtifactVersion, type CloudArtifactVersions } from "../hooks/useArtifactVersions";
import { useArtifactFileChanges } from "../hooks/useArtifactFileChanges";
import { useArtifactName, useMoreArtifacts } from "../hooks/useMoreArtifacts";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudMeUserId } from "../hooks/useCloudMeUserId";
import { CloudArtifactAccessError, sessionArtifactFileQueryOptions, type ArtifactSave } from "../hooks/useSessionWorkspaceFiles";
import { cloudSessionsQueryKey, retryCloudArtifactFiles } from "../hooks/useWorkspaceQuery";
import { isMarkdownFilePath } from "../lib/markdown-frontmatter";
import { isSheetPath } from "../lib/sheet-file";
import { isSlideDeckPath } from "../lib/slide-deck";
import type { ArtifactMenuAction, ArtifactMenuActions } from "../lib/artifact-menu";
import { commitArtifactFramesInside, moveElement, parkArtifactFramesInside } from "../lib/artifact-frame-cache";
import { ArtifactScrollMemory, ArtifactScrollMemoryContext, useArtifactScrollRestore } from "../lib/artifact-scroll-memory";
import { ArtifactZoomContext, ArtifactZoomController, MAX_ARTIFACT_ZOOM, MIN_ARTIFACT_ZOOM, ZOOM_CONTROLS_REVEAL_PX, applyZoomShortcut, useArtifactZoomState, useArtifactZoomTarget, wheelZoomFactor, zoomShortcut } from "../lib/artifact-zoom";
import { useArtifactFrameEscape } from "../lib/artifact-escape";
import { aoBridge } from "../lib/bridge";
import { fileMediaKind } from "../lib/file-media";
import { officeKind } from "../lib/office-files";
import { MainViewVisibleContext, useMainViewVisible } from "../lib/main-view-visibility";
import { isMacPlatform, isWindowsPlatform } from "../lib/platform";
import { artifactChangeError, artifactTitle, savedArtifactKey, canChangeSessionArtifacts, findHostShareLink, isSlidesOrSheet, MAX_ARTIFACT_SOURCE_BYTES, MAX_ARTIFACT_TEXT_BYTES, type ArtifactRow } from "../lib/artifacts";
import { isArchivedSession } from "../lib/standalone-archive";
import { LOCAL_HOST, sessionUiKey } from "../lib/hosts";
import { useHasChatSurface } from "../lib/chat-context-bus";
import type { PublishedFile } from "../lib/published-revision";
import { cn } from "../lib/utils";
import { quotesComment } from "../lib/worker-message";
import { useUiStore, type RememberedArtifactsView, type ScrollPosition } from "../stores/ui-store";
import type { SessionArtifact, WorkspaceSession } from "../types/workspace";
import { AppBrowserLinkContext } from "./AppLink";
import { ArtifactActionsMenu, openCloudArtifactsFolder } from "./ArtifactActionsMenu";
import { artifactAtPath, deliverableArtifacts } from "../../../../packages/shared/artifacts/deliverables";
import { ShareArtifactButton, useHostShareLinks, useReconciledShareLinks, useShareAvailable } from "./ShareArtifactPopover";
import { artifactCommentsKind, localCommentsPickable } from "./artifact-comments/ArtifactComments";
import { LocalArtifactCommentsButton } from "./artifact-comments/LocalArtifactComments";
import { ArtifactChatDock, DAEMON_SEND_MAX_BYTES, daemonSessionSender } from "./artifact-comments/ArtifactChatDock";
import { closeOneNoteLayer } from "./artifact-comments/ArtifactNoteBox";
import { ArtifactOverlayContext, overlayInside } from "./artifact-comments/artifact-overlay";
import { ArtifactBarContext, useArtifactBar } from "./artifact-comments/artifact-bar";
import type { ArtifactIdentity } from "../hooks/useArtifactCommentQueue";
import { ArtifactPageFeedback } from "./ArtifactPageFeedback";
import { artifactCommentsKey, useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { artifactDraft, artifactDraftKeys } from "../stores/artifact-drafts-store";
import { sharedArtifactLinkId } from "../../../../packages/shared/artifacts/shared-artifact-link";
import { ArtifactGalleryCard } from "./ArtifactGalleryCard";
import { ArtifactFindScope } from "./ArtifactFindScope";
import { ArtifactFileView } from "./ArtifactFileView";
import { CloudArtifactFrame } from "./CloudArtifactFrame";
import { ArtifactHistoryMenu, ArtifactVersionPreview } from "./ArtifactHistory";
import { ArtifactPageFrame } from "./ArtifactPageFrame";
import { ArtifactPageTextEditor } from "./ArtifactPageTextEditor";
import { SheetFileView } from "./SheetFileView";
import { SlideDeckView } from "./SlideDeckView";
import { Button } from "./ui/button";
import { DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator } from "./ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { BrowserIcon } from "./icons";
import { PanelMessage, RetryButton } from "./WorkspaceDiffView";
import { GridSpacer, useVirtualGridRows } from "../hooks/useVirtualGridRows";
import { artifactRenameContext, listArtifactPaths, type ListedArtifactPaths } from "../lib/artifact-note-paths";

export type ArtifactOpenRequest = { feedback?: boolean; key: number; path: string };

// How long a failed open or copy stays in the header.
const ERROR_CLEAR_MS = 5_000;

/** The session's artifacts, newest first. */
function sortedArtifacts(artifacts: SessionArtifact[]): SessionArtifact[] {
	return [...artifacts].sort(
		(a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || a.path.localeCompare(b.path),
	);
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
		htmlSource: Boolean(memory.htmlSource),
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
 * keyboard focus keeps it up. With a file's comment `threads`, or `pinned` (a
 * slide deck's tools are in it), it always shows.
 */
function ArtifactZoomControls({ controller, endRef, pinned = false, startRef, threads = false }: { controller: ArtifactZoomController; endRef?: (node: HTMLElement | null) => void; pinned?: boolean; startRef?: (node: HTMLElement | null) => void; threads?: boolean }) {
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
	if (!available && !threads && !pinned) return <span hidden ref={startRef} />;
	const visible = shown || held || threads || pinned;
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
				<Button aria-label={label} disabled={disabled} onClick={onClick} size="icon-sm" type="button" variant={pinned ? "ghost" : "quiet"}>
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
				"absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center border shadow-(--shadow-popover)",
				// A slide deck's bar holds its editing tools: the editor's darker surface, its tools at full strength, its corners its buttons' plus its padding.
				pinned ? "editor-surface gap-0.5 rounded-(--radius-overlay) p-1" : "gap-px rounded-lg border-(--color-border-overlay) bg-overlay p-0.5 text-popover-foreground",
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
			<span className="contents" ref={startRef} />
			{/* A slide deck keeps pinch and keyboard zoom but shows no zoom buttons. */}
			{available && !pinned ? (
				<>
					{threads ? <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border" /> : null}
					{button(controls[0])}
					<Tooltip>
						<TooltipTrigger asChild>
							<Button aria-label={t("artifacts.resetZoom")} className="min-w-10 px-1 tabular-nums" onClick={() => controller.reset()} size="sm" type="button" variant={pinned ? "ghost" : "quiet"}>
								{Math.round(zoom * 100)}%
							</Button>
						</TooltipTrigger>
						<TooltipContent side="top">{t("artifacts.resetZoom")}</TooltipContent>
					</Tooltip>
					{button(controls[1])}
				</>
			) : null}
			<span className="contents" ref={endRef} />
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

const FULLSCREEN_FRAME_CLASS = "fixed inset-0 z-overlay flex flex-col bg-background outline-none";
const INLINE_FRAME_CLASS = "flex h-full min-h-0 flex-col outline-none";
/** Editors that take Escape themselves. */
const FULLSCREEN_ESCAPE_OWNERS = "[data-artifact-comment-ui] :is(form, textarea), [data-artifact-note-box], .cm-search, .cm-tooltip-autocomplete";
const ARROW_KEY_OWNERS = "input, textarea, select, video, audio, iframe, webview, [contenteditable], .cm-editor, [data-artifact-comment-ui], [data-artifact-note-box], [data-radix-popper-content-wrapper], [role='menu'], [role='menubar'], [role='listbox'], [role='dialog'], [role='alertdialog'], [role='slider'], [role='tablist'], [role='radiogroup'], [role='grid'], [role='tree']";
const FULLSCREEN_PORTAL_TARGETS = "[data-artifact-comment-ui], [data-radix-popper-content-wrapper], [role='menu'], [role='dialog'], [role='alertdialog'], [data-slot='dialog-overlay']";

function ArtifactViewerFrame({
	children,
	fullscreen,
	label,
	notesKey,
	onEngagedChange,
	onExitFullscreen,
	onKeyDown,
}: {
	children: ReactNode;
	fullscreen: boolean;
	label: string;
	/** The open file's notes: Escape closes their box, shown note and comment mode before full screen. */
	notesKey?: string;
	onEngagedChange?: (engaged: boolean) => void;
	onExitFullscreen: () => void;
	onKeyDown?: (event: KeyboardEvent) => void;
}) {
	const [frame] = useState(() => {
		const element = document.createElement("div");
		element.tabIndex = -1;
		return element;
	});
	const slotRef = useRef<HTMLDivElement>(null);
	const switchedRef = useRef(false);
	const shownFullscreen = useRef(fullscreen);
	// Boxes go inside full screen, so they show over it and move with it.
	const overlay = useMemo(() => (fullscreen ? overlayInside(frame, frame) : null), [frame, fullscreen]);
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
		frame.className = fullscreen ? FULLSCREEN_FRAME_CLASS : INLINE_FRAME_CLASS;
		if (fullscreen) {
			frame.setAttribute("role", "dialog");
			frame.setAttribute("aria-modal", "true");
			frame.setAttribute("aria-label", label);
			frame.dataset.state = "open";
			frame.dataset.artifactFullscreen = "";
			moveElement(document.body, frame);
		} else {
			for (const name of ["role", "aria-modal", "aria-label", "data-state", "data-artifact-fullscreen"]) frame.removeAttribute(name);
			if (slotRef.current) moveElement(slotRef.current, frame);
		}
		commitArtifactFramesInside(frame);
		const toggled = shownFullscreen.current !== fullscreen;
		shownFullscreen.current = fullscreen;
		const keepsFocus = !toggled && frame.contains(document.activeElement) && document.activeElement !== frame;
		if ((switchedRef.current || fullscreen) && !keepsFocus) frame.focus({ preventScroll: true });
		switchedRef.current = true;
	}, [frame, fullscreen, label]);
	useEffect(() => {
		if (!fullscreen) return;
		const onEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || !frame.contains(event.target as Node)) return;
			const target = event.target instanceof Element ? event.target : null;
			if (target?.closest(FULLSCREEN_ESCAPE_OWNERS)) return;
			const closed = closeOneNoteLayer(frame, notesKey);
			if (!closed && target?.closest("[data-artifact-comment-ui]")) return;
			event.preventDefault();
			if (!closed) onExitFullscreen();
		};
		const onFocusIn = (event: FocusEvent) => {
			const target = event.target;
			if (!(target instanceof Node) || frame.contains(target)) return;
			if (target instanceof Element && target.closest(FULLSCREEN_PORTAL_TARGETS)) return;
			frame.focus({ preventScroll: true });
		};
		document.addEventListener("keydown", onEscape);
		document.addEventListener("focusin", onFocusIn);
		return () => {
			document.removeEventListener("keydown", onEscape);
			document.removeEventListener("focusin", onFocusIn);
		};
	}, [frame, fullscreen, notesKey, onExitFullscreen]);
	useArtifactFrameEscape(fullscreen, () => frame, onExitFullscreen);
	return (
		<div className="h-full min-h-0" ref={slotRef} role="tabpanel">
			{createPortal(<ArtifactOverlayContext.Provider value={overlay}>{children}</ArtifactOverlayContext.Provider>, frame)}
		</div>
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
	onAccessRefused,
	feedbackRequestKey,
	initialEditing,
	htmlSource,
	hostId,
	onFeedbackRequestConsumed,
	onPreviewVersion,
	previewVersion,
	readOnly,
	canSend = true,
	noFeedback = false,
	publishedFile,
	publishedSlug = null,
	publishedWithoutComments = false,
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
	/** The session takes messages: unset for an archived one, whose files' comments cannot be sent. */
	canSend?: boolean;
	/** Takes no new comments, as a file not registered as an artifact; the ones it has still show, to reply to, resolve or delete. */
	noFeedback?: boolean;
	/** The file's published link, whose threads its comments are. */
	publishedSlug?: string | null;
	/** The file is published on a link that takes no comments. */
	publishedWithoutComments?: boolean;
	/** The file as the Publish button names it. */
	publishedFile: PublishedFile;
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
	const nameOf = useArtifactName();
	const restore = useRestoreArtifactVersion({ cloud: cloudVersions, hostId, path: artifact.path, rawUrl: artifact.rawUrl, sessionId });
	const identity = useArtifactIdentity(artifact, publishedFile);
	const previewing = previewVersion !== null;
	const media = fileMediaKind(artifact.path);
	// Another host's page has no inline origin here; it is framed from its proxy's artifact origin, sandboxed.
	const remotePage = artifact.kind === "html" && hostId && hostId !== LOCAL_HOST ? artifact.rawUrl : undefined;
	const page = remotePage ?? (artifact.kind === "html" && artifact.inlineUrl && isInlineArtifactUrl(artifact.inlineUrl) ? artifact.inlineUrl : undefined);
	const showingPage = Boolean(page) && !htmlSource && !previewing;
	// The bar's threads are the live file's: hidden under an older version or the page, it keeps them to itself.
	const bar = useArtifactBar();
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
					<ArtifactBarContext.Provider value={previewing || showingPage ? null : bar}>
					<ArtifactZoomContext.Provider value={previewing || showingPage ? null : zoomController}>
					<ArtifactFileView
						active={active}
						artifact={identity}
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
						canSend={canSend}
						noFeedback={noFeedback}
						publishedSlug={publishedSlug}
						publishedWithoutComments={publishedWithoutComments}
						commentsElsewhere={showingPage}
						save={save}
						sendMessage={sendMessage}
						sessionId={sessionId}
						toolbarHost={previewing || showingPage ? null : toolbarHost}
						menuActions={previewing || showingPage ? undefined : menuActions}
						onEditingChange={onEditingChange}
					/>
					</ArtifactZoomContext.Provider>
					</ArtifactBarContext.Provider>
				</div>}
				{showingPage && page ? (
					<ArtifactZoomContext.Provider value={zoomController}>
						<ArtifactPageFeedback
							artifact={identity}
							canSend={canSend}
							feedbackRequestKey={feedbackRequestKey}
							hostId={hostId}
							menuActions={menuActions}
							name={artifact.name}
							noFeedback={noFeedback}
							onFeedbackRequestConsumed={onFeedbackRequestConsumed}
							path={artifact.path}
							publishedSlug={publishedSlug}
							sendMessage={sendMessage}
							sessionId={sessionId}
						>
							{remotePage ? (
								<HostArtifactPageFrame cacheGroup={`host:${hostId}:${sessionId}:${artifact.path}`} cacheKey={`host:${hostId}:${sessionId}:${artifact.path}:${artifact.updatedAt}`} hostId={hostId} key={`${page}:${artifact.updatedAt}`} path={artifact.path} sessionId={sessionId} title={nameOf(artifact.name)} url={page} />
							) : (
								<LocalArtifactPage artifact={artifact} key={page} page={page} readOnly={readOnly} sessionId={sessionId} toolbarHost={toolbarHost} />
							)}
						</ArtifactPageFeedback>
					</ArtifactZoomContext.Provider>
				) : null}
				{previewing ? (
					<ArtifactZoomContext.Provider value={zoomController}>
					<ArtifactVersionPreview
						active={active}
						artifactOrigin={artifactOrigin}
						cloud={cloudVersions}
						hostId={hostId}
						onBack={() => onPreviewVersion(null)}
						pageUrl={remotePage ? undefined : page}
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
					</ArtifactZoomContext.Provider>
				) : null}
			</div>
		</div>
	);
}

type LocalArtifactPageProps = { artifact: SessionArtifact; page: string; readOnly: boolean; sessionId: string; toolbarHost: HTMLElement | null };

/** A local HTML artifact on its page, or as slides when it is a deck. */
function LocalArtifactPage(props: LocalArtifactPageProps) {
	const { artifact } = props;
	if (isSheetPath(artifact.path) && artifact.size <= MAX_ARTIFACT_SOURCE_BYTES) return <LocalSheet {...props} />;
	return isSlideDeckPath(artifact.path) && artifact.size <= MAX_ARTIFACT_SOURCE_BYTES ? <LocalSlideDeck {...props} /> : <LocalHtmlPage {...props} />;
}

function LocalHtmlPage({ artifact, page, readOnly, sessionId, toolbarHost }: LocalArtifactPageProps) {
	const nameOf = useArtifactName();
	return (
		<ArtifactPageTextEditor enabled={!readOnly && artifact.size <= MAX_ARTIFACT_SOURCE_BYTES} path={artifact.path} rawUrl={artifact.rawUrl} revision={artifact.updatedAt} sessionId={sessionId} toolbarHost={toolbarHost}>
			{(revision) => <ArtifactPageFrame owner={{ sessionId, path: artifact.path }} revision={revision} src={page} title={nameOf(artifact.name)} />}
		</ArtifactPageTextEditor>
	);
}

/** Slides are part of the More Artifacts preview: without it a deck is the page it is. */
function LocalSlideDeck(props: LocalArtifactPageProps) {
	const { artifact, page, readOnly, sessionId, toolbarHost } = props;
	if (!useMoreArtifacts()) return <LocalHtmlPage {...props} />;
	return <SlideDeckView name={artifactTitle(artifact.name)} owner={{ sessionId, path: artifact.path }} page={page} path={artifact.path} rawUrl={artifact.rawUrl} readOnly={readOnly} revision={artifact.updatedAt} sessionId={sessionId} toolbarHost={toolbarHost} />;
}

/** Spreadsheets are part of the More Artifacts preview too. */
function LocalSheet(props: LocalArtifactPageProps) {
	const { artifact, page, readOnly, sessionId, toolbarHost } = props;
	const onPage = useArtifactBar()?.setSheetPage;
	if (!useMoreArtifacts()) return <LocalHtmlPage {...props} />;
	return <SheetFileView name={artifactTitle(artifact.name)} onPage={onPage} owner={{ sessionId, path: artifact.path }} page={page} path={artifact.path} rawUrl={artifact.rawUrl} readOnly={readOnly} revision={artifact.updatedAt} sessionId={sessionId} toolbarHost={toolbarHost} />;
}

/** Paths each tracked file was renamed from, so a path one file left is not taken for another's. */
const ListedArtifactPathsContext = createContext<ListedArtifactPaths>({ paths: new Set(), renamedFrom: new Map() });

/** Kept the same object while the artifact's identity and version are unchanged. */
function useArtifactIdentity(artifact: SessionArtifact, publishedFile: PublishedFile): ArtifactIdentity {
	const listed = useContext(ListedArtifactPathsContext);
	const context = artifactRenameContext(artifact, listed);
	const previousPaths = context.previousPaths.join("\u0000");
	const pathShared = context.pathShared;
	const published = JSON.stringify(publishedFile);
	return useMemo(() => ({
		publishedFile: JSON.parse(published) as PublishedFile,
		id: artifact.id,
		previousPaths: previousPaths ? previousPaths.split("\u0000") : [],
		version: artifact.updatedAt,
		...(pathShared ? { pathShared } : {}),
	}), [artifact.id, artifact.updatedAt, pathShared, previousPaths, published]);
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
	artifact,
	feedbackRequestKey,
	menuActions,
	onAccessRefused,
	onFeedbackRequestConsumed,
	onNavigate,
	publishedFile,
	publishedSlug = null,
	canSend = true,
	noFeedback = false,
	sendMessage,
	sessionId,
	url,
}: {
	artifact: SessionArtifact;
	feedbackRequestKey?: number;
	/** The header's file menu, which takes the feedback action. */
	menuActions: ArtifactMenuActions;
	onAccessRefused: () => void;
	onFeedbackRequestConsumed?: (key: number) => void;
	/** Called with the path of another file the page opened. */
	onNavigate: (path: string) => void;
	/** The page's published link, whose threads its comments are. */
	publishedSlug?: string | null;
	/** The file as the Publish button names it. */
	publishedFile: PublishedFile;
	/** The session takes messages: unset for an archived one, whose files' comments cannot be sent. */
	canSend?: boolean;
	/** Takes no new comments, as a file not registered as an artifact; the ones it has still show, to reply to, resolve or delete. */
	noFeedback?: boolean;
	sendMessage: (message: string) => Promise<void>;
	sessionId: string;
	url: string;
}) {
	const nameOf = useArtifactName();
	// The page is in the control plane's opaque origin, so the frame itself
	// zooms: from the viewer's buttons and shortcuts, not a pinch inside it.
	const { zoom } = useArtifactZoomTarget();
	const identity = useArtifactIdentity(artifact, publishedFile);
	return (
		<ArtifactPageFeedback
			artifact={identity}
			canSend={canSend}
			feedbackRequestKey={feedbackRequestKey}
			menuActions={menuActions}
			noFeedback={noFeedback}
			name={artifact.name}
			onFeedbackRequestConsumed={onFeedbackRequestConsumed}
			path={artifact.path}
			publishedSlug={publishedSlug}
			sendMessage={sendMessage}
			sessionId={sessionId}
		>
			<CloudArtifactFrame cacheGroup={`cloud:${sessionId}:${artifact.path}`} cacheKey={`cloud:${sessionId}:${artifact.path}:${artifact.updatedAt}`} onAccessRefused={onAccessRefused} onNavigate={onNavigate} owner={{ sessionId, path: artifact.path, cloud: true }} title={nameOf(artifact.name)} url={url} zoom={zoom} />
		</ArtifactPageFeedback>
	);
}

// The panel's viewer and a full screen one can be mounted together, and main keeps one claim for both.
const engagedZoomViewers = new Set<ArtifactZoomController>();

/**
 * The inspector's Artifacts view (its own inspector tab): every file in
 * the session's artifact directory. Files open in place of the gallery,
 * with isolated inline HTML previews and an optional full-screen view.
 */
export function SessionArtifactsView({
	active = true,
	hostId,
	onClose,
	onRequestConsumed,
	request,
	session,
}: {
	/** False while the inspector is closed or on another tab: a video pauses then. */
	active?: boolean;
	hostId?: string;
	/** Set outside the panel: the view is full screen only, and leaving full screen closes it. */
	onClose?: () => void;
	onRequestConsumed?: (key: number) => void;
	request?: ArtifactOpenRequest | null;
	session: WorkspaceSession;
}) {
	const nameOf = useArtifactName();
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
	// A session with no chat box beside its artifacts (one in a terminal) gets the dock inline too.
	const hasChatSurface = useHasChatSurface(uiKey);
	// The view is keyed per session and mounts again with each return to the
	// tab or the session, so it starts as it was left, from the first frame.
	const [initial] = useState(() => initialArtifactsView(
		useUiStore.getState().inspectorSessions[uiKey]?.artifactsView,
		request,
		session.artifactFiles,
		Boolean(session.artifactFilesPending || session.artifactFilesError),
	));
	const [selectedPath, setSelectedPath] = useState<string | null>(initial.path);
	// A file a request opened before the session listed it, until the list has
	// it. Only that file gets the not-listed-yet note: one that leaves the list
	// later (deleted here or by the agent) is gone, not on its way.
	const [awaitedPath, setAwaitedPath] = useState<string | null>(initial.awaited ? initial.path : null);
	const [editingPath, setEditingPath] = useState<string | null>(null);
	// Share hides while the open file is being edited.
	const [editingFile, setEditingFile] = useState(false);
	// The zoom bar's slots on either side, where the open file's comment threads put their controls.
	const [barStart, setBarStart] = useState<HTMLElement | null>(null);
	const [barEnd, setBarEnd] = useState<HTMLElement | null>(null);
	const [barBelow, setBarBelow] = useState<HTMLElement | null>(null);
	const [barThreads, setBarThreads] = useState(false);
	const [barSlides, setBarSlides] = useState(false);
	const [barSheetPage, setBarSheetPage] = useState(false);
	const bar = useMemo(() => ({ start: barStart, end: barEnd, below: barBelow, setThreads: setBarThreads, setSlides: setBarSlides, setSheetPage: setBarSheetPage }), [barBelow, barEnd, barStart]);
	const [htmlSourcePath, setHtmlSourcePath] = useState<string | null>(initial.htmlSource ? initial.path : null);
	const [toolbarHost, setToolbarHost] = useState<HTMLElement | null>(null);
	const [fullscreen, setFullscreen] = useState(Boolean(onClose));
	const [previewVersion, setPreviewVersion] = useState<number | null>(initial.previewVersion);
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
	const { client: cloudClient, baseUrl: cloudBaseUrl, userId: cloudCpUserId } = useCloudCp(cloud);
	// Only the person who started a cloud session shares its files.
	const cloudUserId = useCloudMeUserId(cloud);
	const cloudOwner = Boolean(cloudUserId) && session.cloud?.createdByUserId === cloudUserId;
	const cloudOrgId = session.cloud?.orgId;
	// Another member's cloud session files open view only: no edit, restore,
	// delete or copy of them (the control plane refuses the changes too).
	const owner = canChangeSessionArtifacts(session.cloud, cloudUserId);
	// An archived session's files are view only too: they can still be
	// previewed, shared, downloaded or deleted, but not edited or restored to an
	// older version. They still take comments, which cannot be sent to a worker
	// that is no longer running.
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
		await cloudClient.sendSessionMessage(cloudOrgId, session.id, { text: message }, { quotesOthers: quotesComment(message) });
	}, [cloudClient, cloudOrgId, session.id, t]);
	const dockSend = useMemo(() => (cloud ? sendCloudFeedback : daemonSessionSender(session.id, hostId, t("remote.sendFailed"))), [cloud, hostId, sendCloudFeedback, session.id, t]);

	// History and comments are per file: opening another one starts on its live
	// content, comments closed. The
	// view never changes session (it is keyed per session), so these reset only
	// when the reader moves on, never as it mounts with the view it was left at.
	const shownFile = useRef(selectedPath);
	useEffect(() => {
		if (shownFile.current === selectedPath) return;
		shownFile.current = selectedPath;
		setPreviewVersion(null);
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
		if (onClose) return;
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
	}, [onClose, scrollMemory, uiKey, zoomController]);
	const listedIndex = listedArtifacts.findIndex((artifact) => artifact.path === selectedPath);
	const canStepArtifacts = fullscreen && listedIndex >= 0 && listedArtifacts.length > 1;
	const stepArtifact = useCallback((delta: 1 | -1) => {
		const count = listedArtifacts.length;
		const next = listedArtifacts[(listedIndex + delta + count) % count];
		setEditingPath(null);
		setHtmlSourcePath(null);
		setSelectedPath(next.path);
	}, [listedArtifacts, listedIndex]);
	const stepFullscreenArtifact = useCallback((event: KeyboardEvent) => {
		if (!canStepArtifacts || editingFile || event.defaultPrevented) return;
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
		const target = event.target instanceof HTMLElement ? event.target : null;
		if (target?.isContentEditable) return;
		const owner = target?.closest(ARROW_KEY_OWNERS);
		if (owner && owner !== event.currentTarget) return;
		const forward = event.key === "ArrowRight";
		for (let element = target; element && element !== event.currentTarget; element = element.parentElement) {
			const room = forward ? element.scrollLeft + element.clientWidth < element.scrollWidth : element.scrollLeft > 0;
			if (room && /auto|scroll/.test(getComputedStyle(element).overflowX)) return;
		}
		event.preventDefault();
		stepArtifact(forward ? 1 : -1);
	}, [canStepArtifacts, editingFile, stepArtifact]);
	const onViewerKeyDown = useCallback((event: KeyboardEvent) => {
		stepFullscreenArtifact(event);
		const action = zoomShortcut(event, isMacPlatform());
		if (!action || event.defaultPrevented || !zoomController.hasTarget()) return;
		// Ahead of the app menu's own zoom, which would scale the whole window.
		// In the desktop app main claims the chord first while the viewer is
		// engaged (below); this covers the same keys anywhere else.
		event.preventDefault();
		applyZoomShortcut(zoomController, action);
	}, [stepFullscreenArtifact, zoomController]);
	// While a viewer that can zoom is under the pointer or holds focus (also
	// inside a framed page, whose keys never reach this view), main claims
	// Cmd+=/-/0 ahead of the app menu and sends them here.
	const viewerEngaged = useRef(false);
	const reportEngaged = useCallback(() => {
		if (viewerEngaged.current && zoomController.hasTarget()) engagedZoomViewers.add(zoomController);
		else engagedZoomViewers.delete(zoomController);
		aoBridge.artifactZoom.setEngaged(engagedZoomViewers.size > 0);
	}, [zoomController]);
	const onViewerEngagedChange = useCallback((engaged: boolean) => {
		viewerEngaged.current = engaged;
		reportEngaged();
	}, [reportEngaged]);
	useEffect(() => {
		const unsubscribe = zoomController.subscribe(reportEngaged);
		const stopShortcuts = aoBridge.artifactZoom.onShortcut((action) => {
			if (viewerEngaged.current && zoomController.hasTarget()) applyZoomShortcut(zoomController, action);
		});
		return () => {
			unsubscribe();
			stopShortcuts();
			engagedZoomViewers.delete(zoomController);
			aoBridge.artifactZoom.setEngaged(engagedZoomViewers.size > 0);
		};
	}, [reportEngaged, zoomController]);
	// Closing unmounts the editor, so an unsaved edit is saved or cancelled first.
	const closeBlocked = Boolean(onClose) && editingFile;
	const exitFullscreen = useCallback(() => {
		if (closeBlocked) return;
		setFullscreen(false);
		onClose?.();
	}, [closeBlocked, onClose]);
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
		setPreviewVersion(null);
		setSelectedPath(request.path);
		setAwaitedPath(request.path);
	}, [request]);

	// A file renamed while it is open, or opened by a link from before its
	// rename, is found by the path it had.
	const listed = selectedPath === null ? undefined : artifactAtPath(artifacts, selectedPath);
	const listedPaths = useMemo(() => listArtifactPaths(artifacts), [artifacts]);
	// Notes on a file renamed while it was not open take the name it has now.
	const notesHost = cloud ? undefined : hostId;
	useEffect(() => useArtifactCommentsStore.getState().follow(session.id, notesHost, artifacts), [artifacts, notesHost, session.id]);
	// The awaited file is listed once the lookup finds it, under its own path
	// or, renamed since the link was written, under a new one.
	if (awaitedPath !== null && listed) setAwaitedPath(null);
	useEffect(() => {
		if (listed && listed.path !== selectedPath) setSelectedPath(listed.path);
	}, [listed, selectedPath]);
	// A file left open whose session's list was still loading on return: once
	// the list is in without it, it was deleted meanwhile, and the list stays,
	// even if a file by that name comes back later.
	const listPending = Boolean(session.artifactFilesPending);
	const listFailed = Boolean(session.artifactFilesError);
	const retryArtifactList = useCallback(() => {
		if (!cloud || !cloudOrgId) return;
		void retryCloudArtifactFiles(queryClient, cloudBaseUrl, cloudOrgId, session.id, session.cloud?.shared, cloudCpUserId);
	}, [cloud, cloudBaseUrl, cloudCpUserId, cloudOrgId, queryClient, session.id, session.cloud?.shared]);
	useEffect(() => {
		if (!untilListed.current || (!listed && (listPending || listFailed))) return;
		untilListed.current = false;
		if (!listed && selectedPath !== null && selectedPath !== awaitedPath) setSelectedPath(null);
	}, [awaitedPath, listFailed, listPending, listed, selectedPath]);
	const inPanel = active && !onClose;
	const shownPath = listed?.path ?? (selectedPath === awaitedPath ? selectedPath : null);
	useEffect(() => {
		if (!inPanel) return;
		if (shownPath === null) {
			useUiStore.getState().setArtifactsUnseen(uiKey, false);
			return;
		}
		return trackOpenArtifact(uiKey, shownPath);
	}, [inPanel, shownPath, uiKey]);
	// An open cloud file keeps the URL it opened with while the access prefix
	// is refreshed, so the refresh does not reload it.
	const pinned = usePinnedArtifactUrl(cloud ? cloudRoot : undefined, cloud ? listed?.path : undefined, listed?.updatedAt);
	const selected = listed && cloud ? { ...listed, rawUrl: pinned.url } : listed;
	const moreArtifacts = useMoreArtifacts();
	// Only while the deck is on screen as slides: its source, an earlier version, a deck too large to edit, or one whose slides can't be
	// found shows as a plain page, with the usual zoom bar.
	const showsSlides = moreArtifacts && !cloud && !remote && barSlides && Boolean(selected && isSlideDeckPath(selected.path));
	const showsSheet = moreArtifacts && !cloud && !remote && !barSheetPage && Boolean(selected && isSheetPath(selected.path) && selected.size <= MAX_ARTIFACT_SOURCE_BYTES);
	const publishOff = moreArtifacts && Boolean(selected && isSlidesOrSheet(selected.path));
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
	const openedKey = selected ? savedArtifactKey({ id: selected.id, sessionId: session.id, path: selected.path, hostId: hostId && hostId !== LOCAL_HOST ? hostId : undefined }) : undefined;
	// One that drops out of a failed list and comes back was not opened again.
	const recordedOpen = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (selectedPath === null) recordedOpen.current = undefined;
		else if (openedKey && openedKey !== recordedOpen.current) {
			recordedOpen.current = openedKey;
			recordArtifactOpened(openedKey);
		}
	}, [openedKey, selectedPath]);
	// Follow a requested file before it appears in the list too: the stream's
	// ready event rereads files written before the view opened, and later file
	// changes refresh the list so the pending path can resolve.
	useArtifactFileChanges({ id: session.id, cloud: session.cloud, hostId }, Boolean(selected || (awaitedPath !== null && selectedPath === awaitedPath)));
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
		if (selected) return;
		setFullscreen(false);
		onClose?.();
	}, [onClose, selected]);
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
	// A page opened with an unsaved edit kept for it opens on its source, where the edit is.
	const hasKeptEdit = selected !== undefined && owner && !archived
		&& Boolean(artifactDraft(artifactDraftKeys(session.id, selected.path, hostId, { id: selected.id, ...artifactRenameContext(selected, listedPaths) })));
	const keptEditPath = hasHtmlPreview && hasKeptEdit ? selected.path : null;
	const requestKey = request?.key;
	useEffect(() => {
		if (keptEditPath !== null) setHtmlSourcePath(keptEditPath);
	}, [keptEditPath, requestKey]);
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
		// A published file's comments are its link's, for whoever sees its Publish button (its owner).
		// Editing keeps them: the comments button hides, but the threads are still the link's.
		const shareOwner = !session.cloud?.shared && (!session.cloud || cloudOwner);
		const publishedUrl = cloud || !hostId ? selected.shareUrl : findHostShareLink(hostShareLinks, hostId, session.id, selected)?.url;
		const commentsKind = artifactCommentsKind(selected.path);
		const commentsSlug = shareOwner && shareAvailable && commentsKind && publishedUrl ? sharedArtifactLinkId(publishedUrl) : null;
		const artifactId = selected.id ? { artifactId: selected.id } : {};
		// Another host's file is downloaded through its proxy, then uploaded from here.
		const publishedFile: PublishedFile = session.cloud
			? { source: "cloud", orgId: session.cloud.orgId, sessionId: session.id, path: selected.path, projectId: "", ...artifactId, ...(selected.sha256 ? { fingerprint: selected.sha256 } : {}) }
			: { ...(hostId ? { source: "host", hostId } : {}), sessionId: session.id, path: selected.path, projectId: session.workspaceId, ...artifactId };
		// Only a registered artifact takes new comments, not every file a chat link opens.
		const noFeedback = !selected.registered;
		// Comment mode is only for files where it picks something; selecting text or lines needs no mode.
		const fullscreenLabel = t(onClose ? "common.close" : fullscreen ? "common.returnToPanel" : "common.maximize");
		// A sheet's cells are drawn by the app: there is no page to pick from.
		const localCommentButton = !showsSheet && commentsKind !== null && localCommentsPickable(selected.path) && !noFeedback && !editingFile && previewVersion === null && !showingHtmlSource;
		// Its tools are in the bar, which stays for them.
		const writesDocument = moreArtifacts && !cloud && !remote && isMarkdownFilePath(selected.path) && selected.size <= MAX_ARTIFACT_TEXT_BYTES && owner && !archived && !editingFile && previewVersion === null;
		return (
			<ArtifactBarContext.Provider value={bar}>
			<ArtifactViewerFrame fullscreen={fullscreen} label={nameOf(selected.name)} notesKey={artifactCommentsKey(session.id, selected.path, hostId, selected.id)} onEngagedChange={onViewerEngagedChange} onExitFullscreen={exitFullscreen} onKeyDown={onViewerKeyDown}>
				{/* One header row: back, the file's name menu (its view and file actions), an edit's Save, Share, and full screen. */}
				<div
					className="flex min-h-9 shrink-0 items-center gap-1 border-b border-border bg-background px-1"
					data-artifact-fullscreen-header={fullscreen ? "" : undefined}
				>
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
					<ArtifactActionsMenu artifact={selected} viewingHistoricalVersion={previewVersion !== null} previewVersion={previewVersion} downloadUrl={listed?.rawUrl} className="w-fit min-w-0 max-w-full shrink justify-start" hostId={hostId} key={selected.path} notesPathShared={artifactRenameContext(selected, listedPaths).pathShared} session={session}>
						<ArtifactViewMenuItems
							fileActions={fileMenuActions}
							history={(fileMediaKind(selected.path) ? session.cloud || (hostId && !hostServesMediaVersions) : selectedFile.data?.binary) ? null : (
								<ArtifactHistoryMenu cloud={cloudVersions} fallbackHarness={session.provider} hostId={hostId} onSelect={setPreviewVersion} path={selected.path} selectedVersion={previewVersion} sessionId={session.id} />
							)}
							onOpenInAOBrowser={browserUrl && !closeBlocked ? () => { exitFullscreen(); openInBrowser?.(browserUrl); } : undefined}
							page={hasHtmlPreview && previewVersion === null ? { showingSource: showingHtmlSource, onShowSource: (source) => setHtmlSourcePath(source ? selected.path : null) } : undefined}
						/>
					</ArtifactActionsMenu>
					{/* The name sizes to its text; the rest of the row stays empty. */}
					<div aria-hidden="true" className="min-w-0 flex-1" />
					<div className={cn("flex shrink-0 items-center gap-0.5", fullscreen && "gap-1")}>
						<div className="flex shrink-0 items-center" ref={setToolbarHost} />
						{/* The artifact's public link. Only the person who started a cloud
						    session publishes its files. */}
						{editingFile || publishOff || session.cloud?.shared ? null : session.cloud ? (!cloudOwner ? null : (
							<ShareArtifactButton
								file={publishedFile}
								name={selected.name}
								published={Boolean(selected.shareUrl)}
								revision={listed?.updatedAt}
							/>
						)) : !hostId ? (
							<ShareArtifactButton
								file={publishedFile}
								name={selected.name}
								published={Boolean(selected.shareUrl)}
								revision={listed?.updatedAt}
							/>
						) : (
							<ShareArtifactButton
								file={publishedFile}
								name={selected.name}
								published={Boolean(findHostShareLink(hostShareLinks, hostId, session.id, selected))}
								revision={listed?.updatedAt}
							/>
						)}
						{localCommentButton ? (
							// Comments wait on the file, or on its link once published, until sent to this session's agent.
							<LocalArtifactCommentsButton queueKey={artifactCommentsKey(session.id, selected.path, hostId, selected.id)} slug={commentsSlug} />
						) : null}
						<Tooltip>
							<TooltipTrigger asChild>
								<Button
									aria-label={fullscreenLabel}
									aria-pressed={onClose ? undefined : fullscreen}
									disabled={closeBlocked}
									onClick={() => {
										if (fullscreen) return exitFullscreen();
										if (cloud) pinned.refresh();
										setFullscreen(true);
									}}
									size="icon-sm"
									type="button"
									variant="quiet"
								>
									{fullscreen ? <Minimize2 aria-hidden="true" className="size-icon-sm" /> : <Maximize2 aria-hidden="true" className="size-icon-sm" />}
								</Button>
							</TooltipTrigger>
							<TooltipContent side="bottom">{fullscreenLabel}</TooltipContent>
						</Tooltip>
					</div>
				</div>
				<div className="group/viewer relative min-h-0 flex-1" ref={setContent}>
					{/* Only the body: the floating Find bar then sits below the header's actions. */}
					<ArtifactFindScope identity={`${session.id}:${selected.path}:${previewVersion ?? "live"}:${showingHtmlSource}`} enabled={!cloud && !hostId} className="relative h-full min-h-0 min-w-0">
					{cloud && !selected.rawUrl ? (
						cloudAccess.isError ? (
							<PanelMessage action={<RetryButton onClick={() => void cloudAccess.refetch()} />}>{t("artifacts.accessError")}</PanelMessage>
						) : (
							<PanelMessage>{t("files.loading")}</PanelMessage>
						)
					) : cloud && selected.kind === "html" && !showingHtmlSource && previewVersion === null ? (
						<ArtifactZoomContext.Provider value={zoomController}>
							<ListedArtifactPathsContext.Provider value={listedPaths}>
							<CloudHtmlArtifactView
								artifact={selected}
								canSend={!archived}
								noFeedback={noFeedback}
								feedbackRequestKey={request?.feedback && request.path === selected.path ? request.key : undefined}
								menuActions={fileMenuActions}
								onAccessRefused={accessRefused}
								onFeedbackRequestConsumed={onRequestConsumed}
								onNavigate={followFrame}
								publishedFile={publishedFile}
								publishedSlug={commentsSlug}
								sendMessage={sendCloudFeedback}
								sessionId={session.id}
								url={selected.rawUrl!}
							/>
							</ListedArtifactPathsContext.Provider>
						</ArtifactZoomContext.Provider>
					) : (
						<ArtifactScrollMemoryContext.Provider value={showingPage && !remote ? scrollMemory : null}>
						<ListedArtifactPathsContext.Provider value={listedPaths}>
						<ArtifactViewerBody
							active={active}
							artifact={selected}
							htmlSource={showingHtmlSource}
							initialEditing={editingPath === selected.path && Boolean(selectedFile.data?.editable && selectedFile.data?.fileFingerprint) && !selectedFile.data?.binary && !selectedFile.data?.contentTruncated}
							artifactRoot={cloud ? pinned.root : undefined}
							cloud={cloud}
							cloudVersions={cloud ? cloudVersions : undefined}
							onAccessRefused={cloud ? accessRefused : undefined}
							feedbackRequestKey={request?.feedback && request.path === selected.path ? request.key : undefined}
							hostId={hostId}
							onFeedbackRequestConsumed={onRequestConsumed}
							onPreviewVersion={setPreviewVersion}
							previewVersion={previewVersion}
							readOnly={!owner || archived}
							canSend={!archived}
							noFeedback={noFeedback}
							publishedFile={publishedFile}
							publishedSlug={commentsSlug}
							publishedWithoutComments={shareOwner && !commentsKind && Boolean(publishedUrl)}
							save={cloud && owner && !archived ? saveCloudArtifact : undefined}
							sendMessage={cloud ? sendCloudFeedback : undefined}
							sessionId={session.id}
							toolbarHost={toolbarHost}
							onEditingChange={setEditingFile}
							zoomController={zoomController}
							menuActions={fileMenuActions}
						/>
						</ListedArtifactPathsContext.Provider>
						</ArtifactScrollMemoryContext.Provider>
					)}
					<ArtifactZoomControls controller={zoomController} endRef={setBarEnd} pinned={showsSlides || writesDocument} startRef={setBarStart} threads={barThreads} />
					</ArtifactFindScope>
					{/* A sheet has cells under them; its title menu still goes to the other artifacts. */}
					{canStepArtifacts && !editingFile && !showsSheet ? ([[-1, "artifacts.previous", showsSlides ? "start-47" : "start-3", ChevronLeft], [1, "artifacts.next", "end-3", ChevronRight]] as const).map(([delta, label, edge, Icon]) => (
						<div className={cn("pointer-events-none absolute inset-y-0 z-10 flex items-center opacity-0 transition-opacity duration-fast group-hover/viewer:opacity-100 focus-within:opacity-100 motion-reduce:transition-none", edge)} key={label}>
							<Button aria-keyshortcuts={delta === 1 ? "ArrowRight" : "ArrowLeft"} aria-label={t(label)} className="pointer-events-auto" onClick={() => stepArtifact(delta)} size="icon" type="button" variant="media">
								<Icon aria-hidden="true" className="size-icon-md" />
							</Button>
						</div>
					)) : null}
				</div>
				<div className="shrink-0" ref={setBarBelow} />
				{/* Full screen hides the session's chat, and a session in a terminal has none: its notes
				    and a line to the agent come along. */}
				{(fullscreen || !hasChatSurface) && owner && !archived ? (
					<ArtifactChatDock hostId={hostId} maxBytes={cloud ? undefined : DAEMON_SEND_MAX_BYTES} onOpenSession={fullscreen ? exitFullscreen : undefined} send={dockSend} sessionId={session.id} />
				) : null}
			</ArtifactViewerFrame>
			</ArtifactBarContext.Provider>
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
				listFailed ? (
					<PanelMessage
						action={
							<div className="flex items-center gap-2">
								<RetryButton onClick={retryArtifactList} />
								<Button onClick={() => setSelectedPath(null)} size="sm" type="button" variant="secondary">{t("artifacts.back")}</Button>
							</div>
						}
					>
						{t("artifacts.accessError")}
					</PanelMessage>
				) : (
					<PanelMessage action={<Button onClick={() => setSelectedPath(null)} size="sm" type="button" variant="secondary">{t("artifacts.back")}</Button>}>
						{t("artifacts.notListedYet", { name: selectedPath })}
					</PanelMessage>
				)
			) : artifacts.length === 0 ? (
				listFailed ? (
					<PanelMessage action={<RetryButton onClick={retryArtifactList} />}>{t("artifacts.accessError")}</PanelMessage>
				) : listPending ? (
					<PanelMessage>{t("files.loading")}</PanelMessage>
				) : (
					<PanelMessage>{t("artifacts.sessionEmpty")}</PanelMessage>
				)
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
								details=""
								onPreview={() => openArtifact(artifact)}
								// File actions would reach only the one file a bundle's row opens.
								actions={artifact.bundle ? null : <ArtifactActionsMenu
									artifact={artifact}
									hostId={hostId}
									notesPathShared={artifactRenameContext(artifact, listedPaths).pathShared}
									session={session}
									iconOnly
									variant="sidebar"
									onEdit={archived || officeKind(artifact.path) || artifact.size > MAX_ARTIFACT_TEXT_BYTES ? undefined : () => { setEditingPath(artifact.path); setHtmlSourcePath(artifact.path); setSelectedPath(artifact.path); }}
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

/** Opens a session's artifact straight in full screen, leaving the side panel as it is. */
export function useFullscreenArtifact(session: WorkspaceSession | undefined, hostId?: string) {
	const uiKey = session ? sessionUiKey(session.id, hostId) : undefined;
	const mainViewVisible = useMainViewVisible();
	const [request, setRequest] = useState<ArtifactOpenRequest | null>(null);
	const opener = useRef<Element | null>(null);
	const openFullscreenArtifact = useCallback((path: string) => {
		opener.current = document.activeElement;
		setRequest({ key: nextArtifactRequestKey(), path });
	}, []);
	const close = useCallback(() => setRequest(null), []);
	useEffect(() => close, [close, uiKey]);
	useEffect(() => {
		if (request) return;
		if (opener.current instanceof HTMLElement) opener.current.focus({ preventScroll: true });
		opener.current = null;
	}, [request]);
	return {
		openFullscreenArtifact,
		fullscreenArtifact: session && request ? (
			<MainViewVisibleContext.Provider value={mainViewVisible}>
				<div hidden>
					<SessionArtifactsView hostId={hostId} key={`${uiKey}:${request.key}`} onClose={close} request={request} session={session} />
				</div>
			</MainViewVisibleContext.Provider>
		) : null,
	};
}
