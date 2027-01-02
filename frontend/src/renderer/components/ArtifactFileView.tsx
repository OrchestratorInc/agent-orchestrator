import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useFileAnnotation } from "../hooks/useFileAnnotation";
import { useArtifactCommentQueue, useQueuedArtifactAnnotation, type ArtifactIdentity } from "../hooks/useArtifactCommentQueue";
import { artifactCommentsKey, useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { artifactDraftKeys, promoteArtifactDraft } from "../stores/artifact-drafts-store";
import { LocalArtifactCommentMarks, LocalUnplacedNote } from "./artifact-comments/LocalArtifactComments";
import { LocalArtifactThreadsFooter } from "./artifact-comments/LocalArtifactThreadsFooter";
import { LocalMediaBoxLayerContext, LocalMediaCommentsContext, LocalMediaDrawnContext } from "./artifact-comments/LocalArtifactMediaComments";
import type { VideoAddress } from "../hooks/useCloudVideoAddress";
import { useMoreArtifacts } from "../hooks/useMoreArtifacts";
import type { ArtifactSave } from "../hooks/useSessionWorkspaceFiles";
import { ArtifactSelectionAsk } from "./ArtifactSelectionAsk";
import { SharedDocumentSelections } from "./SharedArtifactSelection";
import { FileContentPane, type DocumentView, type FileViewMode } from "./FileContentPane";
import { LocalDoc } from "./LocalDoc";
import { LocalArtifactFileContext } from "./MediaContextMenu";
import { isDelimitedTextPath } from "../lib/delimited-text";
import { officeKind } from "../lib/office-files";
import { isMermaidPath, isSvgPath } from "../lib/image-files";
import { isMarkdownFilePath, isMarkdownPreviewPath } from "../lib/markdown-frontmatter";
import type { ArtifactMenuActions } from "../lib/artifact-menu";
import { useArtifactZoomRegistration } from "../lib/artifact-zoom";
import { fileMediaKind } from "../lib/file-media";
import { LOCAL_HOST } from "../lib/hosts";
import { cn } from "../lib/utils";

// Mirrors FileContentPane's own canRender* extension checks: a markdown, SVG,
// CSV/TSV or Mermaid artifact opens already rendered, the same way GitHub
// opens a README, rather than making the reader click over to "Rendered".
function initialModeFor(path: string): FileViewMode {
	return isMarkdownPreviewPath(path) || isSvgPath(path) || isDelimitedTextPath(path) || isMermaidPath(path) ? "rendered" : "file";
}

/**
 * Content view for one file in a session's artifact directory, reusing the
 * same `FileContentPane` the workspace/PR Files flow uses (source-agnostic:
 * dispatches on `source.kind`). Local artifacts fetch raw content through the
 * daemon API with the artifact root selected; remote and cloud artifacts keep
 * their provided content URL. Neither uses the workspace-diff machinery, since artifacts
 * live outside the git workspace and have no diff/status.
 *
 * One view, no display mode switch: a markdown artifact renders, any other
 * text file shows as code, a CSV/TSV file as a table, a Mermaid file as its
 * diagram, media streams through native image/player elements, and a PDF
 * renders its pages. A complete text file can be edited (saved through the
 * artifact write endpoint) unless `readOnly`. Text selected in the rendered
 * markdown, a table, or a PDF page can be sent to the worker.
 */
export function ArtifactFileView({
	active = true,
	artifact,
	artifactName,
	feedbackRequestKey,
	initialEditing = false,
	hostId,
	onFeedbackRequestConsumed,
	path,
	rawUrl,
	readOnly = false,
	noFeedback = false,
	canSend = true,
	onSent,
	publishedSlug = null,
	publishedWithoutComments = false,
	commentsElsewhere = false,
	cloud = false,
	videoAddress,
	artifactRoot,
	onAccessRefused,
	save,
	sendMessage,
	sessionId,
	toolbarHost,
	menuActions,
	onEditingChange,
}: {
	/** False while the view is mounted but hidden, such as a closed inspector: a video pauses then. */
	active?: boolean;
	/** Who the file is beyond its path, so its comments follow a rename. */
	artifact?: ArtifactIdentity;
	artifactName: string;
	feedbackRequestKey?: number;
	initialEditing?: boolean;
	hostId?: string;
	onFeedbackRequestConsumed?: (key: number) => void;
	path: string;
	rawUrl?: string;
	/** Hides the edit action, as for a cloud session's artifacts. */
	readOnly?: boolean;
	/** Takes no new comments, as a file not registered as an artifact; the ones it has still show, to reply to, resolve or delete. */
	noFeedback?: boolean;
	/** The session takes messages: unset for an archived or deleted one, whose comments stay but cannot be sent. */
	canSend?: boolean;
	/** Runs once comments were sent from here, as the Artifacts page opens the session. */
	onSent?: () => void;
	/** The file's published link, whose threads its comments are. */
	publishedSlug?: string | null;
	/** The file is published on a link that takes no comments. */
	publishedWithoutComments?: boolean;
	/** Another view of the file takes its comments (its HTML page, over this hidden view): none here, or both lists would open and close each other. */
	commentsElsewhere?: boolean;
	/** Told whenever the file enters or leaves edit mode. */
	onEditingChange?: (editing: boolean) => void;
	/** Fetches rawUrl through the cloud control-plane bridge. */
	cloud?: boolean;
	/** Where a cloud video plays from, when not rawUrl. */
	videoAddress?: VideoAddress;
	/** The URL the file's relative links resolve against. */
	artifactRoot?: string;
	/** Called when a cloud media file fails to load, to take a fresh link. */
	onAccessRefused?: () => void;
	/** Saves an edit somewhere other than the local daemon, as for a cloud session's artifacts. */
	save?: ArtifactSave;
	/** Sends feedback to the worker; without it feedback goes through the daemon. */
	sendMessage?: (message: string) => Promise<void>;
	sessionId: string;
	/** The header the pane renders its mode and action buttons into. */
	toolbarHost?: HTMLElement | null;
	/** The host's file menu, which takes the mode and action buttons instead of the header. */
	menuActions?: ArtifactMenuActions;
}) {
	const boxes = useFileAnnotation(sessionId, { draftsKey: commentsElsewhere ? undefined : artifactCommentsKey(sessionId, path, hostId), hostId, source: artifactName, sendMessage });
	// The file's comments are threads on it (on its link once published), sent to the agent from here.
	const local = !commentsElsewhere;
	const queue = useArtifactCommentQueue({ artifact, canSend, hostId, name: artifactName, noFeedback, onSent, path, publishedSlug: local ? publishedSlug : null, publishedWithoutComments, sendMessage, sessionId });
	const annotation = useQueuedArtifactAnnotation(boxes, queue, local);
	const hasThreads = local && queue.threads.length > 0;
	// Comment mode, from the header's Comments button: a click picks a block of the page.
	const picking = useArtifactCommentsStore((state) => state.pickingFor === queue.key) && local;
	const stopPicking = useCallback(() => useArtifactCommentsStore.getState().setPicking(null), []);
	// Comment mode ends with the file.
	const queueKey = queue.key;
	useEffect(() => () => {
		if (useArtifactCommentsStore.getState().pickingFor === queueKey) useArtifactCommentsStore.getState().setPicking(null);
	}, [queueKey]);
	// Compared by value: each rewrite of the file brings a new identity object, which must not reach an open editor.
	const draftKeyList = readOnly ? "null" : JSON.stringify(artifactDraftKeys(sessionId, path, hostId, artifact));
	const draftKeys = useMemo(() => (JSON.parse(draftKeyList) as string[] | null) ?? undefined, [draftKeyList]);
	useEffect(() => {
		if (draftKeys) promoteArtifactDraft(draftKeys);
	}, [draftKeys]);
	// Another file at the same path is not the one being edited. A file only getting its identity still is.
	const shown = useRef({ id: artifact?.id, replaced: 0 });
	if (shown.current.id !== artifact?.id) shown.current = { id: artifact?.id, replaced: shown.current.replaced + (shown.current.id ? 1 : 0) };
	const source = useMemo(
		() => ({ kind: "artifact" as const, rawUrl, readOnly, noFeedback, cloud, videoAddress, artifactRoot, onAccessRefused, save }),
		[rawUrl, readOnly, noFeedback, cloud, videoAddress, artifactRoot, onAccessRefused, save],
	);
	const onThisComputer = !cloud && (!hostId || hostId === LOCAL_HOST);
	const localFile = useMemo(() => (onThisComputer ? { sessionId, path } : null), [onThisComputer, sessionId, path]);
	const moreArtifacts = useMoreArtifacts();
	const settleDoc = useRef<(() => Promise<boolean>) | null>(null);
	const [writingDoc, setWritingDoc] = useState(false);
	const unsavedDoc = useRef(false);
	const setUnsavedDoc = useCallback((unsaved: boolean) => { unsavedDoc.current = unsaved; }, []);
	const revision = artifact?.version ?? "";
	const documentView = useMemo<DocumentView | undefined>(() => (moreArtifacts && onThisComputer && !readOnly && !save && isMarkdownFilePath(path) ? {
		show: (rendered, draw) => <LocalDoc draw={draw} key={`${sessionId}:${path}`} onUnsaved={setUnsavedDoc} onWriting={setWritingDoc} path={path} rawUrl={rawUrl} revision={revision} sessionId={sessionId} settle={settleDoc}>{rendered}</LocalDoc>,
		settle: async () => (await settleDoc.current?.()) ?? true,
		unsaved: () => unsavedDoc.current,
	} : undefined), [moreArtifacts, onThisComputer, path, rawUrl, readOnly, revision, save, sessionId, setUnsavedDoc]);
	const scrollRef = useRef<HTMLDivElement>(null);
	const [mediaDrawn, setMediaDrawn] = useState(false);
	const [mediaBoxLayer, setMediaBoxLayer] = useState<HTMLElement | null>(null);
	// The Send bar sits under the scrolling content, so the zoom never scales or moves it.
	const [footerHost, setFooterHost] = useState<HTMLElement | null>(null);
	const [editing, setEditing] = useState(initialEditing && !readOnly);
	const editingChanged = useCallback((next: boolean) => {
		setEditing(next);
		onEditingChange?.(next);
	}, [onEditingChange]);
	// Media and Office files fill the view and scroll in their own viewers.
	const scrollsItself = Boolean(fileMediaKind(path) || officeKind(path));
	// A document scales with a transform and pans by the pane's scroll; media
	// zoom in their own viewers, and an open editor keeps its own size.
	// Applied straight to the DOM, so a pinch does not re-render the document.
	// Long code is drawn from measured line heights, which a scale would throw off.
	const [longCode, setLongCode] = useState(false);
	const zoomController = useArtifactZoomRegistration(!scrollsItself && !editing && !longCode);
	const contentRef = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const element = scrollRef.current;
		const content = contentRef.current;
		if (!element || !content || !zoomController) return;
		let zoom = 1;
		const apply = () => {
			const next = zoomController.getZoom();
			const anchor = zoomController.takeAnchor();
			if (next === zoom) return;
			const ratio = next / zoom;
			zoom = next;
			// Below fit the document stays centered; zoomed in, it pans sideways too.
			content.style.transform = next === 1 ? "" : `translateX(${next < 1 ? `${(1 - next) * 50}%` : "0"}) scale(${next})`;
			element.style.overflowX = next > 1 ? "auto" : "";
			// Keeps the point under the pinch (or the pane's center) in place.
			const rect = element.getBoundingClientRect();
			const ax = anchor ? anchor.clientX - rect.left : element.clientWidth / 2;
			const ay = anchor ? anchor.clientY - rect.top : element.clientHeight / 2;
			element.scrollLeft = (element.scrollLeft + ax) * ratio - ax;
			element.scrollTop = (element.scrollTop + ay) * ratio - ay;
		};
		apply();
		const unsubscribe = zoomController.subscribe(apply);
		return () => {
			unsubscribe();
			content.style.transform = "";
			element.style.overflowX = "";
		};
	}, [zoomController]);

	useEffect(() => {
		if (feedbackRequestKey === undefined) return;
		if (!noFeedback) annotation.begin({ path, side: "file", surface: "focused" });
		onFeedbackRequestConsumed?.(feedbackRequestKey);
		// This effect is intentionally keyed to the external one-shot request,
		// not the annotation model object, which changes when the composer opens.
		// The SessionView owner clears the feedback bit after this callback.
	}, [feedbackRequestKey, onFeedbackRequestConsumed, path]);

	return (
		<div className={cn("relative flex h-full min-h-0 flex-col", !fileMediaKind(path) && !isSvgPath(path) ? "ao-document-surface" : "bg-background")}>
			<div className="relative flex min-h-0 flex-1 flex-col" ref={setMediaBoxLayer}>
				{/* The app shell is unselectable; an artifact's text is meant to be selected. */}
				{/* Its scroll is remembered for a return to the file; media and Office files scroll in their own viewers (a PDF or an Office file marks its own). */}
				<div className={cn("board-scrollbar relative min-h-0 flex-1 select-text overflow-x-hidden overflow-y-auto overscroll-contain", picking && "cursor-crosshair")} data-artifact-scroll={scrollsItself ? undefined : ""} data-artifact-selection-scope="" ref={scrollRef}>
					{/* Room under the last lines for the threads bar, which floats over the file: the box grows with a document, or its padding would add nothing. */}
					<div className={cn("origin-top-left", hasThreads && !scrollsItself ? "min-h-full" : "h-full", hasThreads && "pb-16")} ref={contentRef}>
						<LocalMediaBoxLayerContext.Provider value={mediaBoxLayer}>
						<LocalMediaCommentsContext.Provider value={local ? queue : null}>
						<LocalMediaDrawnContext.Provider value={setMediaDrawn}>
						<LocalArtifactFileContext.Provider value={localFile}>
						<FileContentPane key={shown.current.replaced} active={active} annotation={annotation} initialEditing={initialEditing && !readOnly} initialMode={initialEditing && !readOnly ? "file" : initialModeFor(path)} hostId={hostId} path={path} sessionId={sessionId} source={source} split={false} toolbarHost={toolbarHost} menuActions={menuActions} footerHost={footerHost} onEditingChange={editingChanged} onLongCodeChange={setLongCode} draftKeys={draftKeys} documentView={documentView} />
						</LocalArtifactFileContext.Provider>
						</LocalMediaDrawnContext.Provider>
						</LocalMediaCommentsContext.Provider>
						</LocalMediaBoxLayerContext.Provider>
					</div>
				</div>
			</div>
			{local ? <LocalArtifactThreadsFooter key={queue.key} queue={queue} /> : null}
			<div className="shrink-0" ref={setFooterHost} />
			{noFeedback ? null : <ArtifactSelectionAsk annotation={annotation} containerRef={scrollRef} onStopPicking={stopPicking} path={path} picking={picking} writing={writingDoc} />}
			{cloud ? <SharedDocumentSelections containerRef={scrollRef} path={path} /> : null}
			{local ? <LocalArtifactCommentMarks containerRef={scrollRef} queue={queue} /> : null}
			{local ? <LocalUnplacedNote mediaDrawn={mediaDrawn} queue={queue} /> : null}
		</div>
	);
}
